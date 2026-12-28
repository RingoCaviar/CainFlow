import http.client
import unittest
from unittest.mock import patch

from tests.test_canvas_mcp_bridge import external, running_server


class RequestRecoveryTests(unittest.TestCase):
    def call(self, port, method, args=None, **kwargs):
        status, payload = external(port, method, args, **kwargs)
        self.assertEqual(status, 200, payload)
        return payload['result']

    def lose_response(self, port, method, args):
        committed = []

        def drop(handler, status, payload=None, *extra):
            handler.close_connection = True
            committed.append((status, payload))

        with patch('backend.routes.canvas_mcp_routes._write_response', drop):
            with self.assertRaises(http.client.RemoteDisconnected):
                external(port, method, args)
        self.assertEqual(committed[0][0], 200, committed)
        return committed[0][1]['result']

    def test_legacy_retry_duplicates_workflow_and_snapshot_despite_revision(self):
        with running_server() as port:
            args = {'name': 'lost'}
            first = self.lose_response(port, 'create_workflow', {})
            second = self.call(port, 'create_workflow', {})
            self.assertNotEqual(first['workflowId'], second['workflowId'])
            self.assertEqual(len(self.call(port, 'list_workflows')['items']), 2)
            self.lose_response(port, 'create_workflow', args)
            self.assertEqual(external(port, 'create_workflow', args)[1]['errorCode'], 'workflow_name_conflict')
            scope = {key: first[key] for key in ('workflowId', 'revision')}
            checkpoint = self.lose_response(port, 'create_snapshot', {**scope, **args})
            duplicate = self.call(port, 'create_snapshot', {**scope, **args})
            self.assertNotEqual(checkpoint['id'], duplicate['id'])
            self.assertEqual(len(self.call(port, 'list_snapshots', scope)['snapshots']), 2)

    def test_loss_replay_restart_expiry_and_authorization(self):
        import time
        from tempfile import TemporaryDirectory
        from tests.test_canvas_mcp_bridge import TOKEN

        args = {'requestId': 'lost-1'}
        query = {**args, 'operation': 'create_workflow'}
        with TemporaryDirectory() as root:
            with running_server(data_dir=root) as port:
                started = time.time()
                workflow = self.lose_response(port, 'create_workflow', args)
                self.assertGreaterEqual(workflow['expiresAt'], started + 86400)
                scope = {key: workflow[key] for key in ('workflowId', 'revision')}
                checkpoint_args = {**args, **scope, 'name': 'snapshot'}
                checkpoint = self.lose_response(port, 'create_snapshot', checkpoint_args)
                derived_args = {**args, **scope, 'snapshotId': checkpoint['id'], 'name': 'copy'}
                derived = self.lose_response(port, 'derive_snapshot', derived_args)
                self.assertNotEqual(external(port, 'get_request_result', query, token='x'*40)[0], 200)
            with running_server(token='x'*40, data_dir=root) as port:
                self.assertNotEqual(external(port, 'get_request_result', query, token=TOKEN)[0], 200)
                self.assertEqual(external(port, 'get_request_result', query, token='x'*40)[1]['errorCode'], 'request_unknown')
            with running_server() as port:
                self.assertEqual(external(port, 'get_request_result', query)[1]['errorCode'], 'request_unknown')
            with running_server(data_dir=root) as port:
                for op, params, result in [('create_workflow', args, workflow), ('create_snapshot', checkpoint_args, checkpoint),
                                           ('derive_snapshot', derived_args, derived)]:
                    self.assertEqual(result['requestStatus'], 'completed')
                    self.assertEqual(self.call(port, 'get_request_result', {**args, 'operation': op}), result)
                    with patch('backend.services.canvas_mcp_bridge.CanvasMcpService._dispatch',
                               side_effect=AssertionError('must not recheck revision or execute again')):
                        self.assertEqual(self.call(port, op, params), result)
                    self.assertEqual(external(port, op, {**params, 'name': 'changed'})[1]['errorCode'], 'request_conflict')
                self.assertEqual(len(self.call(port, 'list_snapshots', scope)['snapshots']), 1)
                self.assertEqual(len(self.call(port, 'list_workflows')['items']), 2)
                with patch('backend.services.canvas_mcp_requests.time.time', return_value=workflow['expiresAt']):
                    self.assertEqual(external(port, 'get_request_result', query)[1]['errorCode'], 'request_expired')
                self.assertEqual(external(port, 'create_workflow', args)[1]['errorCode'], 'request_expired')
                self.assertEqual(len(self.call(port, 'list_workflows')['items']), 2)

    def test_concurrent_requests_and_unknown_outcome(self):
        import threading
        from concurrent.futures import ThreadPoolExecutor
        from tempfile import TemporaryDirectory
        from backend.services import canvas_mcp_storage as storage

        original = storage.create_saved_workflow
        started, release = threading.Event(), threading.Event()
        args = {'requestId': 'once'}

        def wait(name):
            started.set()
            if not release.wait(5):
                raise TimeoutError
            return original(name)

        with TemporaryDirectory() as root:
            with running_server(data_dir=root) as port, ThreadPoolExecutor() as pool:
                with patch.object(storage, 'create_saved_workflow', side_effect=wait) as create:
                    first = pool.submit(self.call, port, 'create_workflow', args)
                    try:
                        self.assertTrue(started.wait(5))
                        self.assertEqual(self.call(port, 'create_workflow', args)['requestStatus'], 'pending')
                        query = {**args, 'operation': 'create_workflow'}
                        self.assertEqual(self.call(port, 'get_request_result', query)['requestStatus'], 'pending')
                    finally:
                        release.set()
                    self.assertEqual(first.result(), self.call(port, 'create_workflow', args))
                    create.assert_called_once()

                def interrupted(name):
                    original(name)
                    raise ValueError('interrupted after commit')

                with patch.object(storage, 'create_saved_workflow', side_effect=interrupted):
                    self.assertNotEqual(external(port, 'create_workflow', {'requestId': 'interrupted'})[0], 200)
            with running_server(data_dir=root) as port:
                self.assertEqual(external(port, 'create_workflow', {'requestId': 'interrupted'})[1]['errorCode'], 'request_unknown')
                self.assertEqual(len(self.call(port, 'list_workflows')['items']), 2)
                for invalid in [True, 1, '', ' ', 'a/b', 'x'*129, None]:
                    self.assertEqual(external(port, 'create_workflow', {'requestId': invalid})[0], 400)
                self.assertEqual(external(port, 'get_request_result', {**args, 'operation': 'list_history'})[0], 400)

    def test_process_restart_after_lost_response(self):
        import subprocess
        import sys
        from tempfile import TemporaryDirectory

        with TemporaryDirectory() as root:
            subprocess.run([sys.executable, '-c', """
import sys
from tests.test_canvas_mcp_requests import RequestRecoveryTests, running_server
with running_server(data_dir=sys.argv[1]) as port:
    RequestRecoveryTests().lose_response(port, 'create_workflow', {'requestId': 'restart'})
""", root], check=True, timeout=30)
            with running_server(data_dir=root) as port:
                recovered = self.call(port, 'create_workflow', {'requestId': 'restart'})
                items = self.call(port, 'list_workflows')['items']
                self.assertEqual([item['workflowId'] for item in items], [recovered['workflowId']])

    def test_stdio_result_query(self):
        import asyncio
        from importlib.util import find_spec
        from tests.test_canvas_mcp_bridge import CanvasMcpToolMetadataTests
        if not find_spec('mcp'):
            self.skipTest('Install requirements-mcp.txt for stdio tests.')

        async def check(port):
            async with CanvasMcpToolMetadataTests().stdio_client(port) as client:
                args = {'requestId': 'stdio-a'}
                created = (await client.call_tool('create_workflow', args)).structured_content
                queried = (await client.call_tool('get_request_result', {**args, 'operation': 'create_workflow'})).structured_content
                self.assertEqual(queried, created)
                self.assertEqual(queried['requestStatus'], 'completed')
                scope = {key: created[key] for key in ('workflowId', 'revision')}
                snapshot = {**scope, **args, 'name': 'stdio'}
                first = (await client.call_tool('create_snapshot', snapshot)).structured_content
                self.assertEqual(first['id'], (await client.call_tool('create_snapshot', snapshot)).structured_content['id'])

        with running_server() as port:
            asyncio.run(check(port))
