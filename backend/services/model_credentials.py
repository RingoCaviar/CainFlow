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

    def stage_migration(self, provider, targets, secret, replace=False):
        """Stage one provider atomically. Interrupted session writes can replay identical grants."""
        require(text(provider) and isinstance(targets, list) and len(targets) <= 2048)
        require(isinstance(secret, str) and type(replace) is bool and (not replace or text(secret)))
        with self.lock, closing(sqlite3.connect(self.path)) as db, db:
            db.execute('BEGIN IMMEDIATE')
            db.execute('CREATE TABLE IF NOT EXISTS migration_backup (provider TEXT PRIMARY KEY, payload BLOB)')
            row = db.execute('SELECT payload FROM migration_backup WHERE provider=?', (provider,)).fetchone()
            original = json.loads(_protect(row[0], True)) if row else None
            if original and not secret:
                require(original[:2] == [provider, targets], 'reauthorization_required')
                secret = original[2]
            if not original or replace:
                backup = [provider, targets, secret]
                db.execute('INSERT OR REPLACE INTO migration_backup VALUES (?,?)',
                           (provider, _protect(json.dumps(backup).encode())))
                saved = db.execute('SELECT payload FROM migration_backup WHERE provider=?', (provider,)).fetchone()
                require(json.loads(_protect(saved[0], True)) == backup, 'storage_failed')
            results = []
            seen = set()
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
                if old and old[1] and json.loads(_protect(old[1], True)) == [old[0], grant]:
                    results.append({'version': old[0]})
                    continue
                if old and not replace:
                    results.append({'error': 'reauthorization_required'})
                    continue
                version = db.execute('SELECT COALESCE(MAX(version),0)+1 FROM grants').fetchone()[0]
                payload = _protect(json.dumps([version, grant]).encode())
                db.execute('INSERT OR REPLACE INTO grants VALUES (?,?,?,?)', (*key, version, payload))
                saved = self._row(db, key)
                require(saved[0] == version and json.loads(_protect(saved[1], True)) == [version, grant],
                        'storage_failed')
                results.append({'version': version})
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
