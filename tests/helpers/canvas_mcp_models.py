"""Local provider fixtures using the published media protocols and the normal model gateway."""
import json
import os
import tempfile
import threading
from contextlib import contextmanager
from contextvars import ContextVar
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from backend.services.model_credentials import CredentialStore

_fixture_store = ContextVar('canvas_mcp_fixture_store')


@contextmanager
def local_media_endpoint(respond):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def handle_media(self):
            body = self.rfile.read(int(self.headers.get('Content-Length', 0)))
            try:
                result = respond(self.path, body)
            except ConnectionError:
                self.close_connection = True
                return
            mime, data = result if isinstance(result, tuple) else ('application/json', json.dumps(result).encode())
            self.send_response(200)
            self.send_header('Content-Type', mime)
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            try:
                self.wfile.write(data)
            except ConnectionError:
                pass

        do_POST = do_GET = handle_media

    with ThreadingHTTPServer(('127.0.0.1', 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.01}, daemon=True)
        thread.start()
        try:
            yield f'http://127.0.0.1:{server.server_port}'
        finally:
            server.shutdown()
            thread.join(timeout=2)


@contextmanager
def isolated_model_grants():
    # Each test has its own database and mock platform key store, including on headless hosts.
    entries = {}

    def protect(data, decrypt=False):
        if decrypt:
            return entries[data]
        token = os.urandom(32)
        entries[token] = data
        return token

    with tempfile.TemporaryDirectory() as directory, patch('backend.services.model_credentials._protect', protect):
        store = CredentialStore(Path(directory) / 'grants.sqlite3')
        with patch('backend.routes.model_routes.credential_store', return_value=store), \
                patch('backend.services.model_gateway.resolve_upstream_proxy', return_value=(False, '', '')):
            token = _fixture_store.set(store)
            try:
                yield store
            finally:
                _fixture_store.reset(token)


def media_configuration(endpoint, *, video=False, model='model', provider='provider', alias='gpt-image-1'):
    folder = Path(__file__).resolve().parents[2] / 'js/features/model-api/protocols/openai'
    definition = json.loads((folder / ('video.json' if video else 'images.json')).read_text(encoding='utf-8'))
    targets = []
    for field, operation in [('path', 'create'), ('edit', 'create'), ('poll', 'poll'), ('download', 'download')]:
        if field not in definition:
            continue
        target = dict(deploymentId='local-' + provider, endpointId=field, protocolId=definition['id'],
                      url=endpoint.removesuffix('/v1') + definition[field], operation=operation)
        version = _fixture_store.get().prepare({**target, 'providerId': provider,
                                             'auth': {'type': 'bearer', 'value': 'local-test-key'}}, 0)
        targets.append({**target, 'version': version, 'authMethod': definition['auth']})
    return {'models': [dict(id=model, name='Video' if video else 'Image', modelId=alias, providerId=provider,
                            providerIds=[provider], providerModelId='local-' + model, taskType=definition['task'],
                            protocol=definition['adapter'], protocolId=definition['id'], protocolVersion=definition['version'])],
            'providers': [dict(id=provider, name='Local provider', endpoint=endpoint, modelAccess={'targets': targets})]}
