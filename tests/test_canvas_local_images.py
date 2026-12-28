from contextlib import closing
from importlib.util import find_spec
from pathlib import Path
import unittest
from unittest.mock import Mock, patch

from backend import config
from backend.services import canvas_mcp_storage, workflow_occupancy, workflow_service
from backend.services.canvas_local_images import DesktopImagePicker, LocalImageSelections
from backend.services.canvas_mcp_bridge import CanvasMcpError
from backend.services.canvas_mcp_storage import read_saved_workflow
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

    @unittest.skipUnless(find_spec('mcp'), 'Install requirements-mcp.txt for stdio')
    async def test_ordered_batch_one_revision_and_rollback_over_stdio(self):
        selections = LocalImageSelections()
        selections.picker = self.picker
        with patch('backend.services.canvas_local_images.LocalImageSelections', return_value=selections), \
                bridge.running_server() as port:
            originals = [Path(config.DATA_DIR) / f'original-{i}.png' for i in reversed(range(20))]
            image = self.image.read_bytes()
            for path in originals:
                path.write_bytes(image)
            registry = file_imports()
            prior = registry.register('existing', 'untouched', originals[0])

            def registrations():
                with closing(registry._connect()) as db:
                    return {row[0] for row in db.execute('SELECT id FROM file_imports')}

            async with bridge.CanvasMcpToolMetadataTests.stdio_client(self, port) as client:
                async def call(method, args, error=None):
                    reply = await client.call_tool(method, args)
                    self.assertEqual(bool(reply.is_error), error is not None, reply.content)
                    if error:
                        self.assertIn(error, reply.content[0].text)
                    return reply.structured_content

                created = await call('create_workflow', {'name': '批量原图'})
                scope = {k: created[k] for k in ('workflowId', 'revision')}
                workflow = scope['workflowId']
                before = read_saved_workflow(workflow)
                paths = list(map(str, originals))
                picker = self.window.create_file_dialog
                picker.return_value = []
                await call('select_local_images', scope, '取消')
                picker.return_value = paths + paths[:1]
                await call('select_local_images', scope, '1 至 20')
                self.window.create_confirmation_dialog.assert_not_called()
                picker.return_value = paths[:3]
                outcomes = iter([True, False])
                self.window.evaluate_js.side_effect = lambda script, callback: callback(next(outcomes))
                await call('select_local_images', scope, '第 2 张')
                self.window.evaluate_js.side_effect = lambda script, callback: callback(True)

                async def choose():
                    grant = await call('select_local_images', scope)
                    self.assertEqual(grant['count'], len(picker.return_value))
                    self.assertTrue(picker.call_args.kwargs['allow_multiple'])
                    return {**scope, 'selectionId': grant['selectionId']}

                def unchanged():
                    self.assertEqual(registrations(), {prior['id']})
                    self.assertEqual(read_saved_workflow(workflow)['revision'], before['revision'])

                args = await choose()
                originals[1].write_bytes(self.image.with_name('reference-blue.png').read_bytes())
                await call('import_local_images', args, '第 2 张')
                unchanged()
                originals[1].write_bytes(image)

                # Race the last identity check after every file has already been staged.
                args = await choose()
                original_info = type(registry).info

                def replace_last(instance, *params):
                    originals[2].write_bytes(b'changed')
                    return original_info(instance, *params)

                with patch.object(type(registry), 'info', replace_last):
                    await call('import_local_images', args, '第 3 张')
                unchanged()
                originals[2].write_bytes(image)

                args = await choose()
                save_workflow = canvas_mcp_storage.save_saved_workflow
                window = {'windowId': 'local-image-editor', 'sequence': 1, 'tabs': [{'workflowId': workflow, 'dirty': True}]}

                def open_editor(*params, **kwargs):
                    workflow_occupancy.register(window)
                    return save_workflow(*params, **kwargs)

                with patch.object(canvas_mcp_storage, 'save_saved_workflow', open_editor):
                    await call('import_local_images', args, 'workflow_dirty')
                workflow_occupancy.register({**window, 'sequence': 2, 'tabs': []})
                unchanged()
                args = await choose()
                with patch.object(workflow_service, '_atomic_write_workflow', side_effect=OSError()):
                    await call('import_local_images', args, '保存失败')
                unchanged()

                picker.return_value = paths
                args = await choose()
                prompt = self.window.create_confirmation_dialog.call_args.args[1]
                self.assertIn('\n'.join(f'{i}. {p.name}' for i, p in enumerate(originals, 1)), prompt)
                with patch.object(workflow_service, '_atomic_write_workflow',
                                  wraps=workflow_service._atomic_write_workflow) as save:
                    result = await call('import_local_images', args)
                    save.assert_called_once()
                self.assertNotEqual(result['revision'], before['revision'])
                items = result['imported']
                self.assertEqual(len(items), 20)
                self.assertEqual(len({item['nodeId'] for item in items}), 20)
                self.assertEqual(len(registrations()), 21)
                self.assertEqual([registry.info(workflow, item['nodeId'], item['referenceId'])['name']
                                  for item in items], [p.name for p in originals])
                saved = read_saved_workflow(workflow)
                self.assertEqual(saved['revision'], result['revision'])
                self.assertEqual([node['id'] for node in saved['document']['nodes']], [item['nodeId'] for item in items])
                await call('undo_canvas', {**scope, 'revision': result['revision']})
                self.assertEqual(read_saved_workflow(workflow)['document']['nodes'], [])
                self.assertTrue(all(p.read_bytes() == image for p in originals))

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
