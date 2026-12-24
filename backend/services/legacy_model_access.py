"""Project pre-migration secrets as process-local references until explicit cutover."""

import hmac
import json
import secrets
from urllib.parse import parse_qsl, urlencode, urlsplit
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler

_PREFIX = 'cf-local-ref-'
_SESSION = secrets.token_bytes(32)


def _reference(row):
    data = json.dumps([row.get(k) for k in ('id', 'endpoint', 'apikey')], ensure_ascii=True)
    return _PREFIX + hmac.digest(_SESSION, data.encode(), 'sha256').hex()


def _origin(url):
    if not isinstance(url, str) or '\\' in url or any(ord(c) <= 32 for c in url):
        raise ValueError('Invalid provider address')
    parsed = urlsplit(url if '://' in url else 'https://' + url)
    if parsed.scheme not in ('http', 'https') or not parsed.hostname or parsed.username is not None or parsed.port == 0:
        raise ValueError('Invalid provider address')
    return parsed.scheme, parsed.hostname, parsed.port or (443 if parsed.scheme == 'https' else 80)


def public_provider(row):
    if not isinstance(row, dict) or 'apikey' not in row:
        return row
    public = {k: v for k, v in row.items() if k != 'apikey'}
    if 'modelAccess' not in row:
        public['apikey'] = _reference(row) if row.get('apikey') else ''
    return public


def _providers(session):
    rows = session.get('providers') if isinstance(session, dict) else None
    return rows if isinstance(rows, list) else []


def public_session(session):
    if not isinstance(session, dict) or not isinstance(session.get('providers'), list):
        return session
    return {**session, 'providers': [public_provider(p) for p in _providers(session)]}


def _lookup(ref, session=None):
    if session is None:
        from backend.services.storage_service import storage_service
        session = storage_service.get_document('session')['value']
    for row in _providers(session):
        if isinstance(row, dict) and row.get('apikey') and 'modelAccess' not in row and _reference(row) == ref:
            return row
    raise ValueError('Stale credential reference')


def is_reference(value):
    return isinstance(value, str) and value.startswith(_PREFIX)


def restore_session(session, previous):
    # Called in the storage write transaction. Never overwrite a newer key with a stale reference.
    stored = {row.get('id'): row for row in _providers(previous) if isinstance(row, dict)}
    for provider in _providers(session):
        if not isinstance(provider, dict) or not is_reference(provider.get('apikey')):
            continue
        try:
            row = _lookup(provider['apikey'], previous)
        except ValueError:
            current = stored.get(provider.get('id'))
            if current and current.get('apikey') and not is_reference(current.get('apikey')):
                raise
            provider['apikey'] = ''
            continue
        if row.get('id') != provider.get('id') or row.get('endpoint') != provider.get('endpoint'):
            raise ValueError('Replace the credential before changing the provider address')
        provider['apikey'] = row['apikey']


def migration_secret(data):
    ref = data.get('secret', '')
    if not is_reference(ref):
        return ref
    row = _lookup(ref)
    if row['id'] != data['providerId'] or any(_origin(t['url']) != _origin(row['endpoint']) for t in data['targets']):
        raise ValueError('Reauthorization required')
    return row['apikey']


def resolve_media_access(url, headers, session=None):
    """Only old media and catalog calls use this path. Never substitute arbitrary URL or body text."""
    if _PREFIX not in url and not any(is_reference(v) or str(v).startswith('Bearer ' + _PREFIX) for v in headers.values()):
        return url, headers, False
    def resolve(ref):
        row = _lookup(ref, session)
        if _origin(row['endpoint']) != _origin(url):
            raise ValueError('Reauthorization required')
        return row['apikey']

    outbound = headers.copy()
    used = False
    for name, value in headers.items():
        if name.lower() == 'authorization' and value.startswith('Bearer ' + _PREFIX):
            outbound[name] = 'Bearer ' + resolve(value[7:])
            used = True
        elif name.lower() in ('x-goog-api-key', 'tt-api-key', 'x-api-key') and is_reference(value):
            outbound[name] = resolve(value)
            used = True
    if _PREFIX in url:
        parsed = urlsplit(url)
        items = parse_qsl(parsed.query, keep_blank_values=True)
        if not any(key == 'key' and is_reference(value) for key, value in items):
            raise ValueError('Invalid credential location')
        query = urlencode([(key, resolve(value) if key == 'key' and is_reference(value) else value) for key, value in items])
        url = parsed._replace(query=query).geturl()
        used = True
    return url, outbound, used


class BlockCredentialRedirect(HTTPRedirectHandler):
    handler_order = 100

    def redirect_request(self, request, response, code, message, headers, url):
        response.close()
        raise HTTPError(request.full_url, code, 'Credential redirect blocked', {}, None)
