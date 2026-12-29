import http.client
import json
import socket
import threading
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

from backend import config, desktop_security
from backend.main import create_server
from backend.routes import storage_routes
from backend.services import log_service
from backend.services.storage_service import StorageService


class StorageConnectionTests(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(TemporaryDirectory()))
        service = StorageService(database_path=root / 'test.db', assets_dir=root / 'assets',
                                 temp_dir=root / 'tmp', exports_dir=root / 'exports',
                                 workflows_dir=root / 'workflows')
        self.enterContext(patch.object(config, 'DATA_DIR', str(root)))
        self.enterContext(patch.object(storage_routes, 'storage_service', service))
        self.append_log = self.enterContext(patch.object(log_service, '_append_log_line'))
        server = self.enterContext(create_server(host='127.0.0.1', port=0))
        serving = threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True)
        serving.start()
        self.addCleanup(serving.join, 2)
        self.addCleanup(server.shutdown)
        self.client = http.client.HTTPConnection(*server.server_address, timeout=3)
        self.addCleanup(self.client.close)

    def request(self, method, path, body=None, headers=None, status=200):
        self.client.request(method, '/api/storage/' + path, body, headers or {})
        response = self.client.getresponse()
        data = response.read()
        self.assertEqual(response.status, status)
        self.assertEqual(int(response.getheader('Content-Length')), len(data))
        return json.loads(data)

    def test_polling_saves_and_reads_share_one_connection(self):
        self.client.connect()
        connection = self.client.sock
        for index, name in enumerate(('logs_state', 'request_statistics', 'session', 'logs_state')):
            value = {'index': index, 'text': '轮询' * 24000}
            path = 'documents/' + name
            body = json.dumps({'value': value}, ensure_ascii=False).encode()
            self.assertTrue(self.request('PUT', path, body)['success'])
            self.assertIs(self.client.sock, connection)
            self.assertEqual(self.request('GET', path)['value'], value)
            self.assertIs(self.client.sock, connection)

    def test_video_upload_and_history_reuse_connection_until_binary_download(self):
        self.request('PUT', 'assets/media:clip', b'0123456789', {'Content-Type': 'video/webm'})
        connection = self.client.sock
        self.assertIsNotNone(connection)
        self.request('POST', 'history', b'{"id":1,"mediaType":"video","videoAssetKey":"media:clip"}')
        self.assertIs(self.client.sock, connection)
        self.client.request('GET', '/api/storage/assets/media:clip', headers={'Range': 'bytes=2-5'})
        response = self.client.getresponse()
        self.assertEqual(response.status, 206)
        self.assertEqual(response.read(), b'2345')
        self.assertIsNone(self.client.sock)

    def test_reused_socket_checks_desktop_session_on_every_request(self):
        with patch.object(desktop_security, '_session_token', 'test-session'):
            self.request('GET', 'documents/logs_state', headers={'Cookie': desktop_security.COOKIE_NAME + '=test-session'})
            self.assertIsNotNone(self.client.sock)
            self.request('PUT', 'documents/logs_state', b'{"value":{}}', status=403)
            self.assertIsNone(self.client.sock)

    def test_close_requested_or_unread_body_prevents_reuse(self):
        self.request('GET', 'documents/logs_state', headers={'Connection': 'close'})
        self.assertIsNone(self.client.sock)
        self.request('GET', 'documents/logs_state', headers={'Connection': 'keep-alive, close'})
        self.assertIsNone(self.client.sock)
        self.request('PUT', 'documents/logs_state', b'{"value":{}}')
        self.assertIsNotNone(self.client.sock)
        self.request('GET', 'documents/logs_state', body=b'unread')
        self.assertIsNone(self.client.sock)
        self.request('GET', 'documents/unknown', status=404)
        self.assertIsNone(self.client.sock)

    def test_short_put_closes_without_replacing_the_saved_document(self):
        path = 'documents/logs_state'
        self.request('PUT', path, b'{"value":{"logs":[1]}}')
        # Even a parseable prefix must not be committed after an early EOF.
        self.client.request('PUT', '/api/storage/' + path, b'{"value":{}}', {'Content-Length': '100'})
        self.client.sock.shutdown(socket.SHUT_WR)
        response = self.client.getresponse()
        response.read()
        self.assertEqual(response.status, 400)
        self.assertIsNone(self.client.sock)
        self.assertEqual(self.request('GET', path)['value'], {'logs': [1]})

    def test_finalized_request_releases_its_log_before_waiting_for_the_next_request(self):
        handler = SimpleNamespace(path='/api/storage/documents/logs_state', headers={}, command='GET')
        log_service.start_request_log(handler)
        log_service.set_response_data(handler, body=b'{"value":{}}', content_type='application/json')
        log_service.finalize_request_log(handler)
        log_service.finalize_request_log(handler)
        self.append_log.assert_called_once()
        self.assertIsNone(log_service.get_request_log(handler))


class HttpServerLifecycleTests(unittest.TestCase):
    def test_public_server_closes_while_a_static_keepalive_client_is_idle(self):
        server = create_server(host='127.0.0.1', port=0)
        serving = threading.Thread(target=lambda: server.serve_forever(poll_interval=0.01), daemon=True)
        serving.start()
        client = http.client.HTTPConnection('127.0.0.1', server.server_address[1], timeout=2)
        closed = threading.Event()

        def close_server():
            server.shutdown()
            server.server_close()
            closed.set()

        closer = threading.Thread(target=close_server, daemon=True)
        try:
            client.request('GET', '/favicon.ico')
            response = client.getresponse()
            self.assertEqual(response.version, 11)
            self.assertEqual(response.status, 404)
            self.assertEqual(response.read(), b'')
            self.assertIsNotNone(client.sock, 'the client deliberately keeps the static connection open')
            closer.start()
            self.assertTrue(closed.wait(0.5), 'closing the server must not wait for idle keep-alive clients')
        finally:
            client.close()
            if not closer.ident:
                closer.start()
            closer.join(timeout=2)
            serving.join(timeout=2)


if __name__ == '__main__':
    unittest.main()
