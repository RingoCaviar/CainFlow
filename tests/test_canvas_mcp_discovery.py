import http.client
import json
import os
import threading
import unittest
from contextlib import ExitStack, redirect_stderr, redirect_stdout
from io import StringIO
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from tests.test_canvas_mcp_bridge import TOKEN, external, running_server, settings


@unittest.skipUnless(find_spec('mcp'), 'Install requirements-mcp.txt to test discovery.')
class CanvasDiscoveryTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.home = self.enterContext(TemporaryDirectory())
        self.profile = {'HOME': self.home, 'USERPROFILE': self.home}
        self.enterContext(patch.dict(os.environ, self.profile))
        self.root = Path(self.home) / 'data'

    def configuration(self, port):
        return settings(port, 'connection_config')[2]['config']['mcpServers']['cainflow-canvas']

    async def test_stdio_diagnostics_are_actionable_and_safe_to_share(self):
        from mcp import Client, StdioServerParameters, stdio_client
        from backend.services.canvas_mcp_bridge import METHOD_ARGUMENTS
        from backend.services.version_service import get_app_version_tag

        workflow = 'private-workflow-title'
        wrong_token = 'wrong-' + TOKEN
        reports = []
        server_log = StringIO()
        log_path = Path(self.home) / 'adapter.log'

        async def diagnose(client, code=None):
            result = await client.call_tool('get_server_info', {})
            reports.append(str(result))
            self.assertEqual(result.is_error, code is not None, result.content)
            if code:
                self.assertIn(f'[{code}]', result.content[0].text)
            return result.structured_content

        with ExitStack() as stack, log_path.open('w') as log, redirect_stderr(server_log), redirect_stdout(server_log):
            port = stack.enter_context(running_server(TOKEN, self.root))
            config = self.configuration(port)
            config['env'].update(self.profile)
            instance = config['args'][-1]
            record, = (Path(self.home) / '.canvas-mcp' / instance).glob('*.json')
            original = json.loads(record.read_text())
            self.assertEqual(external(port, 'create_workflow', {'name': workflow})[0], 200)
            self.assertEqual(external(port, 'get_server_info', {'path': self.home})[0], 400)
            status, denied = external(port, 'get_server_info', token=wrong_token)
            self.assertEqual(status, 401)
            self.assertNotIn('result', denied)
            reports.append(str(denied))
            async with Client(stdio_client(StdioServerParameters(**config), log), mode='legacy') as client:
                info = await diagnose(client)
                self.assertEqual(info['instance'], instance[:12])
                self.assertEqual(info['serviceVersion'], get_app_version_tag())
                self.assertEqual(info['protocolVersion'], original['protocol'])
                self.assertEqual(info['capabilities'], sorted(METHOD_ARGUMENTS))
                self.assertRegex(info['adapterVersion'], '^[a-f0-9]{12}$')
                self.assertEqual(info['adapterVersion'], info['bundledAdapterVersion'])
                self.assertFalse(info['reloadRequired'])
                with patch('backend.config.STATIC_ROOT', self.home):
                    (Path(self.home) / 'canvas_mcp.py').write_text('# new release')
                    updated = await diagnose(client)
                    self.assertTrue(updated['reloadRequired'])
                    self.assertEqual(updated['adapterVersion'], info['adapterVersion'])
                with patch.dict(os.environ, CAINFLOW_NODE_PATH='invalid-relative-path'):
                    self.assertFalse((await diagnose(client))['runtimeAvailable'])
                settings(port, 'set_enabled', enabled=False)
                await diagnose(client, 'disabled')
                settings(port, 'set_enabled', enabled=True)
                record.write_text(json.dumps({**original, 'protocol': 99}))
                await diagnose(client, 'protocol')
                record.write_text('{')
                await diagnose(client, 'stale')
                record.write_text(json.dumps(original))
                config['env']['CAINFLOW_MCP_TOKEN'] = wrong_token
                async with Client(stdio_client(StdioServerParameters(**config), log), mode='legacy') as denied_client:
                    await diagnose(denied_client, 'authentication')
                stack.close()
                await diagnose(client, 'not_running')
                record.parent.mkdir(exist_ok=True)
                record.write_text(json.dumps(original))
                await diagnose(client, 'stale')
        diagnostics = '\n'.join([*reports, log_path.read_text(), server_log.getvalue()])
        for secret in (TOKEN, instance, workflow, Path(self.home).name, str(self.root)):
            self.assertNotIn(secret, diagnostics)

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
