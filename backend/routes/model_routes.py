"""Private local bridge. No general-purpose URL, header or credential forwarding."""
import json
import os
import threading
import time
from functools import lru_cache
from urllib.parse import urlsplit

from backend import config
from backend.services.model_credentials import CredentialStore, GatewayError, require, text
from backend.services.legacy_model_access import migration_secret
from backend.services.model_gateway import MAX_BODY, ModelGateway
from backend.services.model_diagnostics import diagnostics
from backend.services.object_storage_credentials import storage_action


@lru_cache(maxsize=1)
def credential_store():
    os.makedirs(config.DATA_DIR, exist_ok=True)
    return CredentialStore(os.path.join(config.DATA_DIR, 'model-grants.sqlite3'))


class ModelChannel:
    """Each worker owns its attempts. Only the desktop channel can update grants."""
    def __init__(self, providers=None, store=None):
        self.providers = providers
        self.scope = object()
        self.store = store
        self.gateway = None
        self.lock = threading.Lock()
        self.closed = False

    def close(self):
        with self.lock:
            self.closed = True
            gateway = self.gateway
        if gateway:
            with gateway.lock:
                ids = list(gateway.active)
            for key in ids:
                gateway.cancel(key)

    def __call__(self, frame):
        try:
            require(isinstance(frame, dict) and set(frame) == {'action', 'data'} and isinstance(frame['data'], dict))
            action, data = frame['action'], frame['data']
            with self.lock:
                require(not self.closed, 'closed')
                if action == 'modelReport':
                    require(self.providers is None, 'unauthorized')
                    require(not data)
                    return {'result': diagnostics.report()}
                if action == 'diagnosticStage':
                    return {'result': diagnostics.mark(self.scope, data)}
                if self.gateway is None:
                    self.gateway = ModelGateway(self.store or credential_store(), scope=self.scope,
                                                bridge='rpc' if self.providers is not None else 'http')
                gateway = self.gateway
            if action == 'open':
                require(self.providers is None or data.get('providerId') in self.providers, 'unauthorized')
                if self.providers is not None and data.get('responseMode') == 'bytes':
                    require(isinstance(data.get('body'), dict) and data['body'].get('operation') in
                            ('create', 'upload', 'poll', 'download'), 'unauthorized')
                result = gateway.open(data)
                if self.closed:
                    gateway.cancel(data['attemptId'])
                    raise GatewayError('closed', 'possibly_sent')
            elif action in ('read', 'cancel'):
                require(set(data) == {'attemptId'} and text(data['attemptId']))
                result = getattr(gateway, action)(data['attemptId'])
            else:
                require(self.providers is None, 'unauthorized')
                store = gateway.store
                if action == 'objectStorage':
                    result = storage_action(store, data)
                elif action == 'stageMigration':
                    result = store.stage_migration(
                        data['providerId'], data['targets'], migration_secret(data), data.get('replace', False),
                        confirmed_catalog_version=data.get('confirmedCatalogVersion'), strict=data.get('strict', False),
                        session_id=data.get('sessionId'))
                elif action == 'revealProviderKey':
                    result = store.catalog_secret(data['providerId'], data['catalog'], data['version'])
                elif action == 'prepare':
                    grant = data['grant']
                    version = store.prepare(grant, data['expected'])
                    result = {'version': version, 'authorized': True}
                elif action == 'revoke':
                    version = store.revoke(data['deploymentId'], data['endpointId'], data['expected'])
                    result = {'version': version, 'authorized': False}
                elif action == 'status':
                    result = store.status(data['deploymentId'], data['endpointId'])
                else:
                    raise GatewayError('invalid_request')
            return {'result': result}
        except GatewayError as exc:
            return {'error': exc.facts}
        except Exception:
            return {'error': GatewayError('bridge_failed', 'possibly_sent').facts}


desktop_channel = ModelChannel()


def _discard_rejected_body(handler):
    """Avoid resetting the connection on Windows when a small POST is already in flight."""
    lengths = handler.headers.get_all('Content-Length', [])
    if len(lengths) != 1 or 'Transfer-Encoding' in handler.headers:
        return
    size = lengths[0]
    if len(size) > 5 or not size.isascii() or not size.isdecimal():
        return
    remaining = int(size)
    if remaining > 64 * 1024:
        return
    deadline = time.monotonic() + 0.25
    try:
        while remaining:
            timeout = deadline - time.monotonic()
            if timeout <= 0:
                return
            handler.connection.settimeout(timeout)
            chunk = handler.rfile.read1(remaining)
            if not chunk:
                return
            remaining -= len(chunk)
    except OSError:
        pass  # The rejection has already been sent and this connection is closing.


def handle_model_post(handler):
    # Never pass model packets or credential edits through body-capturing helpers.
    read_started = False
    try:
        origin = urlsplit(handler.headers.get('Origin', ''))
        host = handler.headers.get('Host')
        require(origin.scheme == 'http' and origin.netloc == host and
                origin.hostname in ('localhost', '127.0.0.1', '::1'), 'forbidden')
        require(handler.headers.get_content_type() == 'application/json' and
                not handler.headers.get('Transfer-Encoding'))
        length = int(handler.headers.get('Content-Length', '0'))
        require(0 < length <= MAX_BODY + 8192, 'body_limit')
        read_started = True
        answer = desktop_channel(json.loads(handler.rfile.read(length)))
    except (ValueError, TypeError, GatewayError, RecursionError):
        answer = {'error': GatewayError('invalid_request').facts}
    body = json.dumps(answer, allow_nan=False).encode()
    handler.send_response(200)
    handler.send_header('Content-Type', 'application/json')
    handler.send_header('Cache-Control', 'no-store')
    handler.send_header('Content-Length', str(len(body)))
    handler.send_header('Connection', 'close')
    handler.end_headers()
    handler.close_connection = True
    handler.wfile.write(body)
    if not read_started:
        _discard_rejected_body(handler)
