import http.client
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from backend.services.proxy_service import handle_proxy_request


class ProxyEventStreamTests(unittest.TestCase):
    def start_server(self, handler):
        server = self.enterContext(ThreadingHTTPServer(('127.0.0.1', 0), handler))
        thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.01}, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 2)
        self.addCleanup(server.shutdown)
        return server.server_port

    def test_client_cancellation_closes_an_idle_upstream_after_its_first_event(self):
        disconnected = threading.Event()
        proxy_finished = threading.Event()
        requests = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

        class Ark(Handler):
            def do_GET(self):
                requests.append(self.path)
                self.send_response(200)
                self.send_header('Content-Type', 'text/event-stream')
                self.end_headers()
                self.wfile.write(b'data: first\n\n')
                self.wfile.flush()
                self.connection.settimeout(5)
                try:
                    if not self.connection.recv(1):
                        disconnected.set()
                except ConnectionResetError:
                    disconnected.set()
                except TimeoutError:
                    pass

        class Proxy(Handler):
            def do_POST(self):
                try:
                    handle_proxy_request(self)
                finally:
                    proxy_finished.set()

        upstream = self.start_server(Ark)
        proxy = self.start_server(Proxy)
        browser = http.client.HTTPConnection('127.0.0.1', proxy, timeout=4)
        self.addCleanup(browser.close)
        browser.request('POST', '/proxy', headers={'X-Target-Method': 'GET', 'X-Proxy-Enabled': 'false',
            'X-Target-Url': f'http://127.0.0.1:{upstream}/stream'})
        response = browser.getresponse()
        self.assertEqual(200, response.status)
        self.assertEqual(b'data: first\n', response.readline())
        self.assertEqual(b'\n', response.readline())
        response.close()
        browser.close()
        self.assertTrue(disconnected.wait(2), 'upstream must see EOF without sending a heartbeat')
        self.assertTrue(proxy_finished.wait(1), 'proxy handler must release the streaming request')
        self.assertEqual(['/stream'], requests)
