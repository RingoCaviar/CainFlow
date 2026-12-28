from importlib.util import find_spec
from pathlib import Path
import unittest
from unittest.mock import Mock, patch

from backend import config
from backend.services.canvas_local_images import DesktopImagePicker, LocalImageSelections
from backend.services.canvas_mcp_bridge import CanvasMcpError
from backend.services.desktop_bridge import DesktopBridge
from backend.services.file_import import file_imports
from tests import test_canvas_mcp_bridge as bridge


class LocalImagesTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.window = Mock()
        self.window.evaluate_js.side_effect = lambda script, callback: callback(True)
        self.webview = Mock(OPEN_DIALOG=1)
        self.picker = DesktopImagePicker(self.window, self.webview)
        self.image = Path(__file__).parent / 'fixtures' / 'reference-red.png'
        self.window.create_file_dialog.return_value = [str(self.image)]
        self.window.create_confirmation_dialog.return_value = True

    @unittest.skipUnless(find_spec('mcp'), 'Install requirements-mcp.txt for stdio')
    async def test_original_reference_selection_import_and_undo_over_stdio(self):
        selections = LocalImageSelections()
        with patch('backend.services.canvas_local_images.LocalImageSelections', return_value=selections), \
                bridge.running_server() as port:
            original = Path(config.DATA_DIR) / self.image.name
            original.write_bytes(self.image.read_bytes())
            self.window.create_file_dialog.return_value = [str(original)]
            async with bridge.CanvasMcpToolMetadataTests.stdio_client(self, port) as client:
                async def call(method, scope, failed=False):
                    response = await client.call_tool(method, scope)
                    self.assertEqual(bool(response.is_error), failed, response.content)
                    return response.structured_content

                created = await call('create_workflow', {'name': '原图导入'})
                scope = {k: created[k] for k in ('workflowId', 'revision')}
                await call('select_local_images', scope, True)
                selections.picker = self.picker
                for key in ('path', 'url', 'command'):
                    status, _ = bridge.external(port, 'import_local_images', {**scope, key: 'x'})
                    self.assertEqual(status, 400)
                choice = await call('select_local_images', scope)
                self.assertIn('原图导入', self.window.create_confirmation_dialog.call_args.args[1])
                self.assertNotIn(str(original), str(choice))
                args = {**scope, 'selectionId': choice['selectionId']}
                imported = await call('import_local_images', args)
                item, = imported['imported']
                info = file_imports().info(scope['workflowId'], item['nodeId'], item['referenceId'])
                self.assertEqual(info['name'], self.image.name)
                scope['revision'] = imported['revision']
                canvas = await call('read_canvas', scope)
                node, = canvas['nodes']
                self.assertEqual(node['type'], 'ImageImport')
                self.assertEqual(node['fileImport']['name'], self.image.name)
                self.assertNotIn(str(original.parent), str(canvas))
                registration = (scope['workflowId'], item['nodeId'], item['referenceId'])
                replacement = self.image.with_name('reference-blue.png').read_bytes()
                original.write_bytes(replacement)
                self.assertNotEqual(file_imports().info(*registration)['version'], info['version'])
                moved = original.rename(original.with_name('moved.png'))
                with self.assertRaises(ValueError):
                    file_imports().info(*registration)
                moved.rename(original)
                await call('import_local_images', {**args, **scope}, True)
                await call('undo_canvas', scope)
                self.assertEqual((await call('read_canvas', {'workflowId': scope['workflowId']}))['nodes'], [])
                self.assertEqual(original.read_bytes(), replacement)

    def test_cancel_failed_decode_expiry_scope_and_changed_original(self):
        selections = LocalImageSelections()
        selections.picker = self.picker
        self.window.create_confirmation_dialog.return_value = False
        with self.assertRaisesRegex(CanvasMcpError, '取消'):
            selections.choose('wf', 'rev', 'target')
        self.window.create_confirmation_dialog.return_value = True
        self.window.evaluate_js.side_effect = lambda script, callback: callback(False)
        with self.assertRaisesRegex(CanvasMcpError, '解码'):
            selections.choose('wf', 'rev', 'target')
        self.window.evaluate_js.side_effect = lambda script, callback: callback(True)
        with bridge.running_server():
            path = Path(config.DATA_DIR) / 'change.png'
            path.write_bytes(self.image.read_bytes())
            self.window.create_file_dialog.return_value = [str(path)]
            token = selections.choose('wf', 'rev', 'target')['selectionId']
            for source, workflow, rev in [(LocalImageSelections(), 'wf', 'rev'), (selections, 'other', 'rev'),
                                          (selections, 'wf', 'different')]:
                with self.assertRaisesRegex(CanvasMcpError, '失效'):
                    source.claim(workflow, rev, token)
            with patch('backend.services.canvas_local_images.time.monotonic', return_value=1e15):
                with self.assertRaisesRegex(CanvasMcpError, '失效'):
                    selections.claim('wf', 'rev', token)
            token = selections.choose('wf', 'rev', 'target')['selectionId']
            path.write_bytes(b'changed')
            with self.assertRaisesRegex(CanvasMcpError, '变化'):
                selections.claim('wf', 'rev', token)

    def test_agent_uses_separate_approval_and_verifies_before_save(self):
        with bridge.running_server():
            desktop = DesktopBridge('test', self.webview, taskbar_service=Mock())
            desktop.attach_window(self.window)
            token = desktop.choose_agent_images('wf')['selectionId']
            with self.assertRaises(CanvasMcpError):
                LocalImageSelections().claim('wf', None, token)
            item, = desktop.stage_agent_images('wf', token)
            self.assertTrue(desktop.verify_agent_images(token))
            desktop.finish_agent_images(token, False)
            with self.assertRaises(ValueError):
                file_imports().info('wf', item['nodeId'], item['fileImport']['id'])
