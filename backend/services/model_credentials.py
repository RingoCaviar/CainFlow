"""Local endpoint grants. Secrets never leave the trusted backend."""
import ctypes
import json
import os
import re
import sqlite3
import sys
import threading
from contextlib import closing
from urllib.parse import urlsplit

from backend.services.security_service import is_safe_url


class GatewayError(Exception):
    def __init__(self, code, delivery='not_sent', headers=False, partial=False):
        super().__init__(code)
        self.code = code
        self.facts = dict(code=code, delivery=delivery, headers=headers, partial=partial)


def require(condition, code='invalid_request'):
    if not condition:
        raise GatewayError(code)


def text(value):
    return isinstance(value, str) and 0 < len(value) <= 4096 and value.isprintable() and bool(value.strip())


class _Blob(ctypes.Structure):
    _fields_ = [('size', ctypes.c_uint32), ('data', ctypes.c_void_p)]


def _protect(data, decrypt=False):
    if sys.platform == 'darwin':
        try:
            from .mac_credentials import protect
            return protect(data, decrypt)
        except (ImportError, OSError):
            raise GatewayError('protection_unavailable') from None
        except ValueError:
            raise GatewayError('protection_failed') from None
    # Current-user DPAPI, no UI. Never silently downgrade to plaintext.
    require(os.name == 'nt', 'protection_unavailable')
    buf = ctypes.create_string_buffer(data)
    source = _Blob(len(data), ctypes.addressof(buf))
    result = _Blob()
    crypt = ctypes.windll.crypt32
    operation = crypt.CryptUnprotectData if decrypt else crypt.CryptProtectData
    require(operation(ctypes.byref(source), None, None, None, None, 1, ctypes.byref(result)), 'protection_failed')
    try:
        return ctypes.string_at(result.data, result.size)
    finally:
        ctypes.windll.kernel32.LocalFree(ctypes.c_void_p(result.data))


def _header(name):
    return (text(name) and re.fullmatch(r'[A-Za-z0-9_-]+', name) and
            name.lower() not in {'host', 'content-length', 'content-type', 'connection', 'cookie',
                                 'authorization', 'transfer-encoding', 'upgrade', 'accept-encoding',
                                 'expect', 'te', 'trailer'} and not name.lower().startswith('proxy-'))


OPERATIONS = {'chat': 'POST', 'models': 'GET', 'protocol-test': 'OPTIONS', 'create': 'POST', 'upload': 'POST',
              'poll': 'GET', 'download': 'GET'}


def validate_grant(grant):
    required = {'deploymentId', 'providerId', 'endpointId', 'protocolId', 'url'}
    require(isinstance(grant, dict) and required <= grant.keys() <= required | {'auth', 'headers', 'idempotency', 'operation'})
    operation = grant.get('operation', 'chat')
    require(text(operation) and operation in OPERATIONS)
    require(type(grant.get('idempotency', False)) is bool)
    require(all(text(grant[k]) for k in required))
    url = grant['url']
    require(is_safe_url(url) and not any(c in url for c in '?#\\ ') and url.isascii(), 'invalid_target')
    parsed = urlsplit(url)
    if '{' in url or '}' in url:
        require(operation in ('poll', 'download') and url.count('{') == url.count('}') == 1
                and '{taskId}' in parsed.path.split('/'), 'invalid_target')
    require(parsed.username is None and parsed.password is None and parsed.port != 0, 'invalid_target')
    auth = grant.get('auth', {'type': 'none'})
    require(isinstance(auth, dict))
    kind = auth.get('type')
    require(kind in ('none', 'bearer', 'header', 'query'))
    expected = {'type'} if kind == 'none' else {'type', 'value'}
    if kind in ('header', 'query'):
        expected.add('name')
        require(_header(auth.get('name')))
    require(auth.keys() == expected)
    if kind != 'none':
        require(text(auth['value']) and auth['value'].isascii())
    headers = grant.get('headers', {})
    require(isinstance(headers, dict) and len(headers) <= 16)
    seen = {'idempotency-key'}
    if kind == 'header':
        require(auth['name'].lower() not in seen)
        seen.add(auth['name'].lower())
    for key, value in headers.items():
        require(_header(key) and key.lower() not in seen and text(value) and value.isascii())
        seen.add(key.lower())
    if kind != 'none' or headers:
        require(parsed.scheme == 'https' or parsed.hostname in ('localhost', '127.0.0.1', '::1'), 'insecure_target')


def apply_session_grants(db, path, previous, current):
    """Activate the exact prepared revisions inside the session write transaction."""
    def revisions(document):
        return {p['id']: (p.get('modelAccess') or {}).get('revision') for p in document.get('providers', [])
                if isinstance(p, dict) and p.get('id')}

    prior = revisions(previous)
    changed = [(pid, revision) for pid, revision in revisions(current).items()
               if revision and revision != prior.get(pid)]
    removed = set((current.get('modelMigration') or {}).get('removed', [])) - set(
        (previous.get('modelMigration') or {}).get('removed', []))
    if not changed and not removed:
        return
    db.execute('ATTACH DATABASE ? AS credentials', (os.fspath(path),))
    for provider, revision in changed:
        staged = db.execute('SELECT backup FROM credentials.pending_session WHERE provider=? AND revision=?',
                            (provider, revision)).fetchone()
        require(staged, 'stale_authorization')
        rows = db.execute('SELECT deployment,endpoint,expected,version,payload FROM credentials.pending_grants '
                          'WHERE provider=?', (provider,)).fetchall()
        for deployment, endpoint, expected, version, payload in rows:
            key = (deployment, endpoint)
            old = db.execute('SELECT version FROM credentials.grants WHERE deployment=? AND endpoint=?', key).fetchone()
            require((old[0] if old else 0) == expected, 'stale_authorization')
            db.execute('INSERT OR REPLACE INTO credentials.grants VALUES (?,?,?,?)', (*key, version, payload))
        db.execute('INSERT OR REPLACE INTO credentials.migration_backup VALUES (?,?)', (provider, staged[0]))
        db.execute('DELETE FROM credentials.pending_grants WHERE provider=?', (provider,))
        db.execute('DELETE FROM credentials.pending_session WHERE provider=?', (provider,))
    if removed:
        revoke_removed_config(db, previous, current, removed)


def revoke_removed_config(db, previous, current, removed):
    """Revoke grants in the same SQLite transaction that removes the configuration."""
    retained = {p['id'] for p in current.get('providers', [])}
    sites = {p['id'] for p in previous.get('providers', []) if p.get('modelAccess')} - retained
    sites.intersection_update(removed)
    deployments = set()
    active = {(pid, binding['deploymentId']) for model in current.get('models', [])
              for pid, binding in (model.get('modelApi') or {}).get('bindings', {}).items()}
    for model in previous.get('models', []):
        group = model.get('providerModelId') or model.get('id')
        for pid, binding in (model.get('modelApi') or {}).get('bindings', {}).items():
            scoped = json.dumps([pid, group], ensure_ascii=False, separators=(',', ':'))
            if group not in removed and scoped not in removed:
                continue
            if pid in retained and (pid, binding['deploymentId']) not in active:
                deployments.add((pid, binding['deploymentId']))
    if not sites and not deployments:
        return
    for provider in sites | {pid for pid, _ in deployments}:
        if db.execute("SELECT 1 FROM credentials.sqlite_master WHERE name='pending_session'").fetchone():
            db.execute('DELETE FROM credentials.pending_grants WHERE provider=?', (provider,))
            db.execute('DELETE FROM credentials.pending_session WHERE provider=?', (provider,))
        backup = db.execute('SELECT payload FROM credentials.migration_backup WHERE provider=?', (provider,)).fetchone()
        if not backup:
            continue
        saved = json.loads(_protect(backup[0], True))
        require(saved[0] == provider, 'storage_failed')
        keep = []
        for target in saved[1]:
            if provider not in sites and (provider, target['deploymentId']) not in deployments:
                keep.append(target)
                continue
            key = target['deploymentId'], target['endpointId']
            db.execute('UPDATE credentials.grants SET payload=NULL, '
                       'version=(SELECT MAX(version)+1 FROM credentials.grants) WHERE deployment=? AND endpoint=?', key)
        if provider in sites:
            db.execute('DELETE FROM credentials.migration_backup WHERE provider=?', (provider,))
        else:
            saved[1] = keep
            db.execute('UPDATE credentials.migration_backup SET payload=? WHERE provider=?',
                       (_protect(json.dumps(saved).encode()), provider))


class CredentialStore:
    """Versions survive revocation. Database transactions protect replacement and readback."""
    def __init__(self, path):
        self.path = path
        self.lock = threading.RLock()
        with closing(sqlite3.connect(path)) as db:
            db.execute('CREATE TABLE IF NOT EXISTS grants (deployment TEXT, endpoint TEXT, '
                       'version INTEGER, payload BLOB, PRIMARY KEY(deployment, endpoint))')

    def _row(self, db, key):
        return db.execute('SELECT version,payload FROM grants WHERE deployment=? AND endpoint=?', key).fetchone()

    def _change(self, key, grant, expected):
        require(all(text(k) for k in key) and type(expected) is int)
        with self.lock, closing(sqlite3.connect(self.path)) as db, db:
            db.execute('BEGIN IMMEDIATE')
            old = self._row(db, key)
            require((old[0] if old else 0) == expected, 'stale_authorization')
            version = db.execute('SELECT COALESCE(MAX(version),0)+1 FROM grants').fetchone()[0]
            payload = None if grant is None else _protect(json.dumps([version, grant]).encode())
            db.execute('INSERT OR REPLACE INTO grants VALUES (?,?,?,?)', (*key, version, payload))
            saved = self._row(db, key)
            require(saved == (version, payload) and (not payload or
                    json.loads(_protect(saved[1], True)) == [version, grant]), 'storage_failed')
            return version

    def prepare(self, grant, expected=0):
        """Explicitly stage a supplied grant. The legacy source is never modified."""
        validate_grant(grant)
        key = grant['deploymentId'], grant['endpointId']
        return self._change(key, grant, expected)

    def _confirmed_catalog_secret(self, db, provider, targets, version):
        """Use only a current desktop catalog grant, never a backup or revoked key."""
        require(type(version) is int and version > 0, 'reauthorization_required')
        catalogs = [t for t in targets if t.get('operation') == 'models']
        require(catalogs, 'reauthorization_required')
        catalog = catalogs[0]
        row = self._row(db, (catalog['deploymentId'], catalog['endpointId']))
        require(row and row[0] == version and row[1], 'reauthorization_required')
        saved_version, grant = json.loads(_protect(row[1], True))
        require(saved_version == version and grant['providerId'] == provider and
                all(grant.get(k) == catalog[k] for k in ('operation', 'url', 'protocolId')),
                'reauthorization_required')
        origin = urlsplit(grant['url'])[:2]
        require(all(urlsplit(t['url'])[:2] == origin for t in targets), 'reauthorization_required')
        return grant['auth'].get('value', '')

    def catalog_secret(self, provider, catalog, version):
        with self.lock, closing(sqlite3.connect(self.path)) as db:
            return self._confirmed_catalog_secret(db, provider, [catalog], version)

    @staticmethod
    def _migration_source(db, provider, replace):
        row = db.execute('SELECT payload FROM migration_backup WHERE provider=?', (provider,)).fetchone()
        if not row:
            return None
        try:
            return json.loads(_protect(row[0], True))
        except GatewayError as error:
            if not replace or error.code != 'protection_failed':
                raise
        # Only an explicit new key can replace an unreadable backup. Recover the
        # ownership list for retiring old grants, never a secret for reuse.
        targets = []
        for deployment, endpoint, payload in db.execute(
                'SELECT deployment,endpoint,payload FROM grants WHERE payload IS NOT NULL'):
            try:
                _, grant = json.loads(_protect(payload, True))
            except GatewayError as error:
                if error.code != 'protection_failed':
                    raise
                continue
            if grant['providerId'] == provider:
                targets.append({'deploymentId': deployment, 'endpointId': endpoint})
        return [provider, targets, None]

    def stage_migration(self, provider, targets, secret, replace=False, *, confirmed_catalog_version=None,
                        strict=False, session_id=None):
        """Stage one provider atomically. Interrupted session writes can replay identical grants."""
        require(text(provider) and isinstance(targets, list) and len(targets) <= 2048)
        require(isinstance(secret, str) and type(replace) is bool and (not replace or text(secret)))
        require(type(strict) is bool and all(isinstance(t, dict) for t in targets))
        with self.lock, closing(sqlite3.connect(self.path)) as db, db:
            db.execute('BEGIN IMMEDIATE')
            db.execute('CREATE TABLE IF NOT EXISTS migration_backup (provider TEXT PRIMARY KEY, payload BLOB)')
            original = self._migration_source(db, provider, replace)
            if session_id is not None:
                require(strict and text(session_id) and len(session_id) <= 128)
                db.execute('SAVEPOINT prepare_session')
            if confirmed_catalog_version is not None:
                require(not secret and not replace)
                secret = self._confirmed_catalog_secret(db, provider, targets, confirmed_catalog_version)
            elif original and not secret:
                require(original[:2] == [provider, targets], 'reauthorization_required')
                secret = original[2]
            if not original or replace or confirmed_catalog_version is not None:
                backup = [provider, targets, secret]
                db.execute('INSERT OR REPLACE INTO migration_backup VALUES (?,?)',
                           (provider, _protect(json.dumps(backup).encode())))
                saved = db.execute('SELECT payload FROM migration_backup WHERE provider=?', (provider,)).fetchone()
                require(json.loads(_protect(saved[0], True)) == backup, 'storage_failed')
            results = []
            seen = set()
            configured = {(t['deploymentId'], t['endpointId']) for t in original[1]} if original else set()
            for target in targets:
                require(isinstance(target, dict) and target.keys() == {
                    'deploymentId', 'endpointId', 'url', 'protocolId', 'operation', 'authMethod'})
                grant = dict(target, providerId=provider)
                kind = grant.pop('authMethod')
                require(kind in ('bearer', 'google', 'ttapi', 'none', 'header', 'query'))
                auth = {'type': kind}
                if kind != 'none':
                    auth['value'] = secret
                if kind == 'google':
                    auth.update(type='header', name='x-goog-api-key')
                if kind == 'ttapi':
                    auth.update(type='header', name='TT-API-KEY')
                if kind == 'header':
                    auth.update(name='X-API-Key')
                if kind == 'query':
                    auth.update(name='key')
                grant['auth'] = auth
                key = grant['deploymentId'], grant['endpointId']
                require(key not in seen)
                seen.add(key)
                try:
                    validate_grant(grant)
                except (GatewayError, ValueError):
                    results.append({'error': 'invalid_target' if secret else 'credential_required'})
                    continue
                old = self._row(db, key)
                # A user-entered replacement gets a fresh version, even if the old grant
                # can no longer be decrypted. Automatic reuse still requires readback.
                if not replace and old and old[1] and json.loads(_protect(old[1], True)) == [old[0], grant]:
                    results.append({'version': old[0]})
                    continue
                # Switching back to a removed capability may create a NEW version. A grant
                # explicitly revoked while still configured must never be reactivated.
                reselected = (confirmed_catalog_version is not None and strict and original and
                              old and old[1] is None and key not in configured)
                if old and not replace and not reselected:
                    results.append({'error': 'reauthorization_required'})
                    continue
                version = db.execute('SELECT COALESCE(MAX(version),0)+1 FROM grants').fetchone()[0]
                payload = _protect(json.dumps([version, grant]).encode())
                db.execute('INSERT OR REPLACE INTO grants VALUES (?,?,?,?)', (*key, version, payload))
                saved = self._row(db, key)
                require(saved[0] == version and json.loads(_protect(saved[1], True)) == [version, grant],
                        'storage_failed')
                results.append({'version': version})
            if strict or confirmed_catalog_version is not None:
                for result in results:
                    if 'error' in result:
                        raise GatewayError(result['error'])
                if original and (replace or confirmed_catalog_version is not None):
                    for target in original[1]:
                        key = target['deploymentId'], target['endpointId']
                        if key in seen:
                            continue
                        old = self._row(db, key)
                        if old and old[1] and json.loads(_protect(old[1], True))[1]['providerId'] == provider:
                            db.execute('UPDATE grants SET payload=NULL, version=(SELECT MAX(version)+1 FROM grants) '
                                       'WHERE deployment=? AND endpoint=?', key)
            if session_id is not None:
                backup = db.execute('SELECT payload FROM migration_backup WHERE provider=?', (provider,)).fetchone()[0]
                keys = seen | configured
                prepared = {key: self._row(db, key) for key in keys}
                db.execute('ROLLBACK TO prepare_session')
                db.execute('RELEASE prepare_session')
                db.execute('CREATE TABLE IF NOT EXISTS pending_session (provider TEXT PRIMARY KEY, revision TEXT, backup BLOB)')
                db.execute('CREATE TABLE IF NOT EXISTS pending_grants (provider TEXT, deployment TEXT, endpoint TEXT, '
                           'expected INTEGER, version INTEGER, payload BLOB, PRIMARY KEY(provider,deployment,endpoint))')
                db.execute('INSERT OR REPLACE INTO pending_session VALUES (?,?,?)', (provider, session_id, backup))
                db.execute('DELETE FROM pending_grants WHERE provider=?', (provider,))
                for key, row in prepared.items():
                    if row is None:
                        continue
                    old = self._row(db, key)
                    db.execute('INSERT INTO pending_grants VALUES (?,?,?,?,?,?)',
                               (provider, *key, old[0] if old else 0, *row))
            return results

    def revoke(self, deployment, endpoint, expected):
        return self._change((deployment, endpoint), None, expected)

    def status(self, deployment, endpoint):
        with self.lock, closing(sqlite3.connect(self.path)) as db:
            row = self._row(db, (deployment, endpoint))
            return {'version': row[0] if row else 0, 'authorized': bool(row and row[1])}

    def authorize(self, packet):
        key = packet['deploymentId'], packet['endpointId']
        with self.lock, closing(sqlite3.connect(self.path)) as db:
            row = self._row(db, key)
            require(row and row[1] and row[0] == packet['authorizationVersion'], 'revoked')
            version, grant = json.loads(_protect(row[1], True))
            require(version == row[0] and all(grant[k] == packet[k] for k in
                    ('deploymentId', 'providerId', 'endpointId', 'protocolId')), 'revoked')
            validate_grant(grant)
            return grant
