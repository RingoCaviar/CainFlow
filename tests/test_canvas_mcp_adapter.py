import sys
import unittest
from contextlib import closing
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

from backend.services import canvas_mcp_settings as settings


ROOT = Path(__file__).resolve().parents[1]
TOKEN = 'canvas-mcp-adapter-test-0123456789abcdef'


class CanvasMcpAdapterTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.data = Path(self.enterContext(TemporaryDirectory()))
        self.private = self.data / '.canvas-mcp'
        self.private.mkdir()
        self.script = self.private / 'canvas_mcp.py'
        self.pins = self.private / 'requirements-mcp.txt'
        self.current = (ROOT / self.script.name).read_bytes()
        self.dependencies = (ROOT / self.pins.name).read_bytes()
        self.script.write_bytes(self.current.replace(b'def list_workflows(', b'def legacy_list('))
        self.pins.write_bytes(self.dependencies)

    def desktop(self, token=TOKEN, bundle=ROOT):
        self.enterContext(patch.object(settings, 'sys', SimpleNamespace(frozen=True)))
        self.enterContext(patch.object(settings, 'config', SimpleNamespace(STATIC_ROOT=bundle)))
        return self.enterContext(closing(settings.CanvasMcpSettings(self.data, token)))

    @unittest.skipUnless(find_spec('mcp'), 'Install requirements-mcp.txt for stdio.')
    async def test_old_process_keeps_legacy_tools_until_client_reloads(self):
        from mcp import Client, StdioServerParameters

        server = StdioServerParameters(command=sys.executable, args=[str(self.script), '--port', '8767'],
                                       env={'CAINFLOW_MCP_TOKEN': TOKEN})
        async with Client(server, mode='legacy', read_timeout_seconds=10) as old:
            self.assertIn('legacy_list', {tool.name for tool in (await old.list_tools()).tools})
            desktop = self.desktop()
            self.assertEqual(desktop.status(8767)['adapterStatus'], 'updated')
            self.assertEqual(self.script.read_bytes(), self.current)
            self.assertIn('legacy_list', {tool.name for tool in (await old.list_tools()).tools})
        async with Client(server, mode='legacy', read_timeout_seconds=10) as new:
            tools = {tool.name for tool in (await new.list_tools()).tools}
            self.assertIn('list_workflows', tools)
            self.assertNotIn('legacy_list', tools)

    def test_enable_updates_dependency_only_once_then_restart_is_read_only(self):
        self.script.write_bytes(self.current)
        self.pins.write_bytes(b'mcp==1.0.0\n')
        desktop = self.desktop(None)
        self.assertEqual(self.pins.read_bytes(), b'mcp==1.0.0\n')
        desktop.set_enabled(True)
        self.assertEqual(self.pins.read_bytes(), self.dependencies)
        desktop.client_configuration(8767)
        self.assertEqual(desktop.status(8767)['adapterStatus'], 'dependencies_changed')
        desktop.close()
        with patch.object(settings, '_write_atomic') as write:
            restarted = self.desktop(None)
            self.assertEqual(restarted.status(8767)['adapterStatus'], 'current')
            restarted.client_configuration(8767)
            write.assert_not_called()

    def test_failed_script_replace_restores_dependencies_and_copy_can_repair(self):
        old = self.script.read_bytes()
        self.pins.write_bytes(b'mcp==1.0.0\n')
        replace = settings.os.replace

        def fail_script(source, destination):
            if destination == self.script:
                raise PermissionError('script locked')
            replace(source, destination)

        with patch.object(settings.os, 'replace', fail_script):
            desktop = self.desktop()
            self.assertTrue(desktop.status(8767)['enabled'])
            self.assertEqual(desktop.status(8767)['adapterStatus'], 'repair')
            self.assertEqual(self.script.read_bytes(), old)
            self.assertEqual(self.pins.read_bytes(), b'mcp==1.0.0\n')
            self.assertFalse(list(self.private.glob('.write-*')))
        desktop.client_configuration(8767)
        self.assertEqual(desktop.status(8767)['adapterStatus'], 'dependencies_changed')
        self.assertEqual(self.script.read_bytes(), self.current)
        self.assertEqual(self.pins.read_bytes(), self.dependencies)

    def test_malformed_bundled_requirements_leave_old_install_intact(self):
        bundle = self.data / 'bundle'
        bundle.mkdir()
        (bundle / self.script.name).write_bytes(self.current)
        (bundle / self.pins.name).write_bytes(b'mcp==\n')
        with patch.object(settings, '_write_atomic') as write:
            desktop = self.desktop(bundle=bundle)
            self.assertEqual(desktop.status(8767)['adapterStatus'], 'repair')
            write.assert_not_called()

    def test_source_install_does_not_replace_existing_files(self):
        with patch.object(settings, '_write_atomic') as write, closing(settings.CanvasMcpSettings(self.data, TOKEN)) as local:
            self.assertEqual(local.status(8767)['adapterStatus'], 'self_managed')
            client = local.client_configuration(8767)['config']['mcpServers']['cainflow-canvas']
            self.assertEqual(Path(client['args'][0]), ROOT / self.script.name)
            write.assert_not_called()
