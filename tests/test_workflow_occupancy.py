import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from backend.services import canvas_mcp_storage, workflow_occupancy
from backend.services.canvas_mcp_bridge import CanvasMcpService
from tests.test_canvas_mcp_bridge import external, request, running_server


class WorkflowOccupancyTests(unittest.TestCase):
    def test_restart_renews_each_window_and_expires_crashed_windows(self):
        with TemporaryDirectory() as root, patch.object(workflow_occupancy, 'time', return_value=1000) as clock:
            def heartbeat(window, sequence, dirty):
                status, _, response = request(port, '/api/workflow-occupancy', {
                    'windowId': window * 24, 'sequence': sequence, 'tabs': [
                        {'workflowId': key, 'dirty': dirty}
                    ]
                })
                self.assertEqual(status, 200, response)
                return response

            def edit():
                return external(port, 'edit_canvas', {**scope, 'plan': {
                    'version': 1, 'steps': [{'id': 'note', 'type': 'Text', 'parameters': {'text': 'after'}}]
                }})

            with running_server(data_dir=root) as port:
                created = external(port, 'create_workflow', {'name': 'recovery'})[1]['result']
                key = created['workflowId']
                scope = {'workflowId': key, 'revision': created['revision']}
                heartbeat('a', 1, True)
                heartbeat('b', 1, False)

            with running_server(data_dir=root) as port:
                self.assertEqual(edit()[1]['errorCode'], 'workflow_dirty')
                clock.return_value += workflow_occupancy.LEASE_SECONDS - 1
                self.assertFalse(heartbeat('b', 2, False)['resumed'])
                clock.return_value += 2
                self.assertEqual(edit()[1]['errorCode'], 'workflow_open')
                # A delayed old heartbeat must not refresh the newer lease.
                self.assertEqual(heartbeat('b', 1, True)['sequence'], 2)
                clock.return_value += workflow_occupancy.LEASE_SECONDS - 2
                status, result = edit()
                self.assertEqual(status, 200, result)
                self.assertTrue(heartbeat('a', 2, True)['resumed'])
                view = external(port, 'read_canvas', {'workflowId': key})[1]['result']
                self.assertEqual(view['editorStatus'], 'dirty')
                self.assertEqual(view['revision'], result['result']['revision'])

    def test_multiple_windows_and_final_commit_guard(self):
        with running_server() as port:
            def call(method, **args):
                status, body = external(port, method, args)
                self.assertEqual(status, 200, body)
                return body['result']

            created = call('create_workflow', name='shared')
            key = created['workflowId']
            scope = {'workflowId': key, 'revision': created['revision']}
            plan = {'version': 1, 'steps': [{'id': 'note', 'type': 'Text', 'parameters': {'text': 'disk'}}]}
            saved = call('edit_canvas', **scope, plan=plan)
            scope['revision'] = saved['revision']
            tab = {'workflowId': key, 'dirty': False}
            other = {'workflowId': 'background', 'dirty': False}

            def update(window, sequence, *tabs, expected=200):
                result, _, body = request(port, '/api/workflow-occupancy', {
                    'windowId': window * 24, 'sequence': sequence, 'tabs': list(tabs)
                })
                self.assertEqual(result, expected, body)

            def blocked(method, code, **args):
                status, error = external(port, method, {**scope, **args})
                self.assertEqual(status, 409, error)
                self.assertEqual(error['errorCode'], code)

            update('a', 1, tab, other)
            update('b', 1, {**tab, 'dirty': True})
            update('b', 2, {**tab, 'draft': 'private'}, expected=400)
            self.assertEqual(call('list_workflows')['items'][0], {**scope, 'name': 'shared', 'editorStatus': 'dirty'})
            with patch.object(CanvasMcpService, '_start_run') as start:
                blocked('generate_image_batch', 'workflow_dirty', sourceNodeIds=['note'], run=True)
                blocked('import_history', 'workflow_dirty', items=[{'id': 1, 'fileVersion': '1:1'}])
                blocked('clear_canvas_undo', 'workflow_dirty')
                start.assert_not_called()
            update('b', 3)
            update('b', 2, {**tab, 'dirty': True})
            blocked('edit_canvas', 'workflow_open', plan=plan)
            blocked('undo_canvas', 'workflow_open')
            update('a', 2, other)

            # Interleave registration after preflight and undo protection, before publication.
            save = canvas_mcp_storage.save_saved_workflow

            sequence = iter((3, 5))

            def register_then_publish(*args, **kwargs):
                update('a', next(sequence), tab)
                return save(*args, **kwargs)

            directory = Path(canvas_mcp_storage.storage_service.get_export_directory())
            directory.mkdir(parents=True, exist_ok=True)
            original = (Path(__file__).parent / 'fixtures' / 'reference-red.png').read_bytes()
            path = directory / 'original.png'
            path.write_bytes(original)
            item, = call('list_history')['items']
            before = call('get_cache_usage', workflowId=key)
            with patch.object(canvas_mcp_storage, 'save_saved_workflow', register_then_publish):
                blocked('import_history', 'workflow_open', items=[{k: item[k] for k in ('id', 'fileVersion')}])
                self.assertEqual(path.read_bytes(), original)
                self.assertEqual(call('get_cache_usage', workflowId=key), before)
                update('a', 4)
                blocked('undo_canvas', 'workflow_open')
            self.assertEqual(call('get_cache_usage', workflowId=key)['undoRecords'], 1)
            self.assertEqual(call('read_canvas', **scope)['nodes'][0]['parameters']['text'], 'disk')
            update('a', 6)
            self.assertTrue(call('undo_canvas', **scope)['changed'])
            self.assertEqual(call('read_canvas', workflowId=key)['totalNodes'], 0)
