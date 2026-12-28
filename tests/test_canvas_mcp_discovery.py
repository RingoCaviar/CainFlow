import http.client
import json
import os
import threading
import unittest
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from tests.test_canvas_mcp_bridge import TOKEN, running_server, settings


@unittest.skipUnless(find_spec('mcp'), 'Install requirements-mcp.txt to test discovery.')
class CanvasDiscoveryTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.home = self.enterContext(TemporaryDirectory())
        self.profile = {'HOME': self.home, 'USERPROFILE': self.home}
        self.enterContext(patch.dict(os.environ, self.profile))
        self.root = Path(self.home) / 'data'

    def configuration(self, port):
        return settings(port, 'connection_config')[2]['config']['mcpServers']['cainflow-canvas']

    async def test_live_stdio_uses_new_boot_and_port_after_restart(self):
        from mcp import Client, StdioServerParameters

        with ExitStack() as first:
            port = first.enter_context(running_server(TOKEN, self.root))
            config = self.configuration(port)
            self.assertEqual(config['args'][-2], '--instance')
            directory = Path(self.home) / '.canvas-mcp' / config['args'][-1]
            record, = directory.glob('*.json')
            self.assertNotIn(TOKEN, record.read_text())
            config['env'].update(self.profile)
            async with Client(StdioServerParameters(**config), mode='legacy', read_timeout_seconds=10) as client:
                result = await client.call_tool('create_workflow', {'name': 'Only once'})
                self.assertFalse(result.is_error, result.content)
                first.close()
                self.assertFalse(record.exists())
                self.assertTrue((await client.call_tool('list_workflows', {})).is_error)
                with running_server(TOKEN, self.root) as new_port:
                    self.assertNotEqual(port, new_port)
                    self.assertEqual(self.configuration(new_port)['args'], config['args'])
                    self.assertFalse(record.exists())
                    result = await client.call_tool('list_workflows', {})
                    self.assertFalse(result.is_error, result.content)
                    self.assertEqual(json.dumps(result.structured_content).count('Only once'), 1)

    def test_duplicate_servers_fail_closed_and_explicit_port_takes_precedence(self):
        from canvas_mcp import LocalTarget, ToolError, call_canvas

        with running_server(TOKEN, self.root) as port:
            instance = self.configuration(port)['args'][-1]
            directory = Path(self.home) / '.canvas-mcp' / instance
            auto = LocalTarget(instance, None)
            with running_server(TOKEN, self.root):
                with self.assertRaisesRegex(ToolError, 'ambiguous'):
                    call_canvas(auto, TOKEN, 'list_workflows', {})
                self.assertIn('items', call_canvas(LocalTarget(instance, port), TOKEN, 'list_workflows', {}))
            record, = directory.glob('*.json')
            self.assertEqual(auto.resolve()[0], port)
            record.write_text(json.dumps({**json.loads(record.read_text()), 'pid': os.getpid() + 1}))
            with self.assertRaisesRegex(ToolError, 'identity|stale'):
                call_canvas(auto, TOKEN, 'create_workflow', {'name': 'wrong boot'})
            self.assertEqual(call_canvas(port, TOKEN, 'list_workflows', {})['items'], [])

    def test_restart_reclaims_orphan_record_and_refuses_another_instance_with_same_token(self):
        from canvas_mcp import LocalTarget, ToolError, call_canvas

        with running_server(TOKEN, self.root) as port:
            instance = self.configuration(port)['args'][-1]
            directory = Path(self.home) / '.canvas-mcp' / instance
            orphan = directory / ('0' * 32 + '.json')
            orphan.write_text('{}')
        self.assertTrue(orphan.exists())
        with running_server(TOKEN, self.root) as port:
            self.assertFalse(orphan.exists())
            with running_server(TOKEN, self.root.parent / 'other') as other:
                with self.assertRaisesRegex(ToolError, 'identity'):
                    call_canvas(LocalTarget(instance, other), TOKEN, 'create_workflow', {'name': 'wrong data'})
                self.assertEqual(call_canvas(other, TOKEN, 'list_workflows', {})['items'], [])

    def test_forwarder_never_receives_credentials_or_tool_arguments(self):
        from canvas_mcp import ToolError, call_canvas

        captured = []

        class Forwarder(BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'

            def do_POST(self):
                body = self.rfile.read(int(self.headers['Content-Length']))
                captured.append((self.path, str(self.headers), body))
                upstream = http.client.HTTPConnection('127.0.0.1', port)
                try:
                    upstream.request('POST', self.path, body, {'Content-Type': 'application/json'})
                    response = upstream.getresponse()
                    data = response.read()
                    self.send_response(response.status)
                    self.send_header('Content-Length', str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                finally:
                    upstream.close()

        with running_server(TOKEN, self.root) as port, ThreadingHTTPServer(('127.0.0.1', 0), Forwarder) as fake:
            threading.Thread(target=fake.serve_forever, daemon=True).start()
            try:
                with self.assertRaisesRegex(ToolError, 'identity'):
                    call_canvas(fake.server_port, TOKEN, 'create_workflow', {'name': 'private text'})
                self.assertEqual([path for path, _, _ in captured], ['/api/canvas-mcp/proof'])
                self.assertNotIn(TOKEN, str(captured))
                self.assertNotIn('private text', str(captured))
            finally:
                fake.shutdown()
