"""Local S3 credentials. The renderer receives settings and single-object URLs only."""
import hashlib
import hmac
import json
import re
import sqlite3
import uuid
from contextlib import closing
from datetime import datetime, timezone
from urllib.parse import quote, urlencode, urlsplit

from . import model_credentials
from .model_credentials import require, text


def _validate(config):
    require(isinstance(config, dict) and set(config) == {
        'endpoint', 'bucket', 'region', 'prefix', 'virtual', 'files', 'ttl'})
    url = urlsplit(config['endpoint'])
    require(url.netloc and not url.username and not url.password and '@' not in url.netloc
            and re.fullmatch(r'[a-z0-9.\-:\[\]]+', url.netloc)
            and config['endpoint'] == f'{url.scheme}://{url.netloc}'
            and (url.scheme == 'https' or (url.scheme == 'http' and url.hostname in ('localhost', '127.0.0.1', '::1'))))
    require(re.fullmatch('[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]', config['bucket']) and '..' not in config['bucket'])
    require(re.fullmatch('[a-z0-9-]{1,64}', config['region']))
    prefix = config['prefix']
    require(prefix == '' or (text(prefix) and not re.search(r'[\\?#]', prefix)
                             and all(p not in ('', '.', '..') for p in prefix.split('/'))))
    require(isinstance(config['virtual'], bool) and isinstance(config['files'], bool))
    require(type(config['ttl']) is int and 5 <= config['ttl'] <= 10080)


def _presign(config, secret, method, name, now):
    url = urlsplit(config['endpoint'])
    bucket, region = config['bucket'], config['region']
    host = (bucket + '.' if config['virtual'] else '') + url.netloc
    key = '/'.join(filter(None, (config['prefix'], name)))
    path = '/' + ('' if config['virtual'] else bucket + '/') + quote(key)
    stamp = now.strftime('%Y%m%dT%H%M%SZ')
    scope = f'{stamp[:8]}/{region}/s3/aws4_request'
    algorithm = 'AWS4-HMAC-SHA256'
    params = {'X-Amz-Algorithm': algorithm, 'X-Amz-Credential': secret['accessKey'] + '/' + scope,
              'X-Amz-Date': stamp, 'X-Amz-Expires': config['ttl'] * 60, 'X-Amz-SignedHeaders': 'host'}
    if secret.get('token'):
        params['X-Amz-Security-Token'] = secret['token']
    query = urlencode(sorted(params.items()), quote_via=quote)
    canonical = '\n'.join((method, path, query, 'host:' + host + '\n', 'host', 'UNSIGNED-PAYLOAD'))
    key_bytes = ('AWS4' + secret['secretKey']).encode()
    for field in scope.split('/'):
        key_bytes = hmac.digest(key_bytes, field.encode(), 'sha256')
    message = '\n'.join((algorithm, stamp, scope, hashlib.sha256(canonical.encode()).hexdigest()))
    signature = hmac.digest(key_bytes, message.encode(), 'sha256').hex()
    return f'{url.scheme}://{host}{path}?{query}&X-Amz-Signature={signature}'


def storage_action(store, data):
    provider, site, operation = data['providerId'], data['site'], data['operation']
    require(text(provider) and text(site))
    identity = [provider, site]
    with store.lock, closing(sqlite3.connect(store.path)) as db, db:
        db.execute('CREATE TABLE IF NOT EXISTS object_storage (provider TEXT, site TEXT, payload BLOB, '
                   'PRIMARY KEY(provider, site))')
        if operation == 'remove':
            db.execute('DELETE FROM object_storage WHERE provider=? AND site=?', identity)
            return None
        row = db.execute('SELECT payload FROM object_storage WHERE provider=? AND site=?', identity).fetchone()
        record = json.loads(model_credentials._protect(row[0], True)) if row else {}
        require(not row or record['identity'] == identity, 'storage_failed')
        config, secret = record.get('config'), record.get('secret')
        if operation == 'sign':
            require(secret and record['version'] == data['version'], 'storage_changed')
            require(data['method'] in ('GET', 'PUT') and re.fullmatch(r'[0-9a-f]{64}\.(mp4|mov|webm|mp3|wav|pdf|bin)', data['name']))
            return _presign(config, secret, data['method'], data['name'], datetime.now(timezone.utc))
        if operation in ('save', 'forget'):
            if operation == 'forget':
                require(record and record['version'] == data['version'], 'storage_changed')
                secret = None
            else:
                new = data['config']
                _validate(new)
                if data.get('secret') is not None:
                    secret = data['secret']
                    require(set(secret) == {'accessKey', 'secretKey', 'token'} and text(secret['accessKey'])
                            and text(secret['secretKey']) and (not secret['token'] or text(secret['token'])))
                else:
                    require(secret and config['endpoint'] == new['endpoint'] and record['version'] == data['version'],
                            'storage_changed')
                config = new
            record = dict(identity=identity, config=config, secret=secret, version=uuid.uuid4().hex)
            payload = model_credentials._protect(json.dumps(record, ensure_ascii=False).encode())
            db.execute('INSERT OR REPLACE INTO object_storage VALUES (?,?,?)', (*identity, payload))
        else:
            require(operation == 'read')
        if not record:
            return None
        return dict(config=config, ready=bool(secret), temporary=bool(secret and secret['token']),
                    version=record['version'], remember=True)
