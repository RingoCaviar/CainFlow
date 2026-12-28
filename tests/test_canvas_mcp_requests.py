import http.client
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from tempfile import TemporaryDirectory
from unittest.mock import patch

from tests.test_canvas_mcp_bridge import external, running_server


class RequestRecoveryTests(unittest.TestCase):
    def exercise_imports(self, protected):
        import sqlite3
        from contextlib import closing
        from backend.services import canvas_mcp_storage as storage
        from backend.services.canvas_local_images import LocalImageSelections
        from backend.services.file_import import file_imports
        from tests.test_canvas_mcp_bridge import CanvasMcpServiceTests

        selections = LocalImageSelections()
        results = []

        def verify(workflow, imported, undo):
            saved = storage.read_saved_workflow(workflow)
            self.assertEqual(saved['revision'], imported['revision'])
            self.assertEqual([node['id'] for node in saved['document']['nodes']],
                             [row['nodeId'] for row in imported['imported']])
            usage = self.call(port, 'get_cache_usage', {'workflowId': workflow})
            self.assertEqual((usage['undoRecords'], usage['redoRecords']), (undo, 0))

        with TemporaryDirectory() as root:
            with patch('backend.services.canvas_local_images.LocalImageSelections', return_value=selections), \
                    running_server(data_dir=root) as port:
                paths, _, items, keys = CanvasMcpServiceTests().prepare_history_pair(port)
                for count in (0, 1, 2):
                    created = self.call(port, 'create_workflow')
                    args = {key: created[key] for key in ('workflowId', 'revision')}
                    if count:
                        operation = 'import_local_images'
                        selections.picker = lambda target: [file_imports().inspect(path) for path in paths[:count]]
                        args['selectionId'] = self.call(port, 'select_local_images', args)['selectionId']
                    else:
                        operation = 'import_history'
                        args['items'] = items
                    if protected:
                        args['requestId'] = f'import-{count}'
                    imported = self.lose_response(port, operation, args)
                    self.assertEqual(len(imported['imported']), count or len(items))
                    if protected:
                        results.append((operation, args, imported))
                        with ThreadPoolExecutor(max_workers=2) as pool:
                            retries = [pool.submit(self.call, port, operation, args) for _ in range(2)]
                            self.assertEqual([retry.result() for retry in retries], [imported, imported])
                        changed = {**args, 'revision': imported['revision']}
                        self.assertEqual(external(port, operation, changed)[1]['errorCode'], 'request_conflict')
                        self.assertNotEqual(external(port, operation, args, token='x'*40)[0], 200)
                    else:
                        self.assertEqual(external(port, operation, args)[1]['errorCode'], 'stale_revision')
                    verify(args['workflowId'], imported, 1)
            with running_server(data_dir=root) as port:
                for operation, args, imported in results:
                    query = {'operation': operation, 'requestId': args['requestId']}
                    self.assertNotEqual(external(port, 'get_request_result', query, token='x'*40)[0], 200)
                    self.assertEqual(self.call(port, 'get_request_result', query), imported)
                    self.assertEqual(self.call(port, operation, args), imported)
                    verify(args['workflowId'], imported, 0)
                with closing(file_imports()._connect()) as db:
                    self.assertEqual(db.execute('SELECT count(*) FROM file_imports').fetchone()[0], 3)
                with closing(sqlite3.connect(storage.storage_service.database_path)) as db:
                    self.assertCountEqual([row[0] for row in db.execute('SELECT asset_key FROM assets')], keys)

    def test_legacy_import_loses_result_but_revision_prevents_duplicates(self):
        self.exercise_imports(False)

    def test_import_loss_concurrent_retry_and_restart(self):
        self.exercise_imports(True)

    def test_interruption_after_import_before_journal_completion_blocks_reexecution(self):
        from backend.services.canvas_mcp_bridge import CanvasMcpService
        from tests.test_canvas_mcp_bridge import CanvasMcpServiceTests

        dispatch = CanvasMcpService._dispatch

        def interrupt(service, operation, args):
            dispatch(service, operation, args)
            raise ValueError('interrupted after publishing the new revision')

        with TemporaryDirectory() as root:
            with running_server(data_dir=root) as port:
                created = self.call(port, 'create_workflow')
                _, _, items, _ = CanvasMcpServiceTests().prepare_history_pair(port)
                scope = {'workflowId': created['workflowId']}
                args = {**scope, 'revision': created['revision'], 'requestId': 'interrupted', 'items': items}
                with patch.object(CanvasMcpService, '_dispatch', interrupt):
                    self.assertNotEqual(external(port, 'import_history', args)[0], 200)
                saved = self.call(port, 'read_canvas', scope)
                self.assertNotEqual(saved['revision'], args['revision'])
            with running_server(data_dir=root) as port:
                query = {'operation': 'import_history', 'requestId': args['requestId']}
                self.assertEqual(external(port, 'get_request_result', query)[1]['errorCode'], 'request_unknown')
                self.assertEqual(external(port, 'import_history', args)[1]['errorCode'], 'request_unknown')
                self.assertEqual(self.call(port, 'read_canvas', scope)['revision'], saved['revision'])

    def exercise_runs(self, protected):
        from backend.services import canvas_mcp_app_data as app, canvas_mcp_storage as storage
        from tests.helpers.canvas_mcp_models import local_media_endpoint, media_configuration
        from tests.test_canvas_mcp_bridge import CanvasMcpServiceTests, PNG

        calls = []

        def respond(path, body):
            calls.append(path)
            return {'data': [{'b64_json': PNG}]}

        recovery = {'requestId': 'start'} if protected else {}
        results = []
        with TemporaryDirectory() as root, local_media_endpoint(respond) as endpoint:
            with running_server(data_dir=root) as port:
                app.storage_service.put_document('session', media_configuration(endpoint))
                created = storage.create_saved_workflow('Recover')
                workflow = {'workflowId': created['workflowId']}
                node = {'type': 'ImageGenerate', 'id': 'image', 'prompt': 'draw', 'apiConfigId': 'model', 'providerId': 'provider'}
                current = storage.save_saved_workflow(created['workflowId'], created['revision'], {**created['document'], 'nodes': [node]})
                for count, operation in enumerate(('run_workflow', 'generate_image_batch'), 1):
                    args = {**workflow, **recovery, 'revision': current['revision']}
                    if operation == 'generate_image_batch':
                        args.update(sourceNodeIds=['image'], modelId='model', providerId='provider', prompt='edit', run=True)
                    lost = self.lose_response(port, operation, args)
                    run_id = lost.get('run', lost)['runId']
                    if protected:
                        results.append((operation, args, lost))
                        with ThreadPoolExecutor(max_workers=2) as pool:
                            retries = [pool.submit(self.call, port, operation, args) for _ in range(2)]
                            self.assertEqual([retry.result() for retry in retries], [lost, lost])
                    run = CanvasMcpServiceTests().wait_for_run(port, created['workflowId'], run_id)
                    self.assertEqual(run['status'], 'completed', run)
                    current = self.call(port, 'read_canvas', workflow)
                    self.assertEqual(len(calls), count)
                    if not protected:
                        self.assertEqual(external(port, operation, args)[1]['errorCode'], 'stale_revision')
                if protected:
                    from backend.services.canvas_mcp_bridge import CanvasMcpError, CanvasMcpService

                    batch = {**args, 'revision': current['revision'], 'requestId': 'failed-start'}
                    waiting, release = threading.Event(), threading.Event()

                    def reject(*_):
                        waiting.set()
                        if not release.wait(10):
                            raise TimeoutError
                        raise CanvasMcpError(429, '后台运行数量已达上限。', 'run_busy')

                    with patch.object(CanvasMcpService, '_start_run', reject), ThreadPoolExecutor() as pool:
                        launch = pool.submit(self.call, port, 'generate_image_batch', batch)
                        try:
                            self.assertTrue(waiting.wait(10))
                            self.assertEqual(self.call(port, 'generate_image_batch', batch)['requestStatus'], 'pending')
                        finally:
                            release.set()
                        failed = launch.result()
                    self.assertEqual(failed['runErrorCode'], 'run_busy')
                    self.assertNotIn('run', failed)
                    self.assertNotEqual(current['revision'], failed['revision'])
                    current = self.call(port, 'read_canvas', workflow)
                    self.assertEqual(current['revision'], failed['revision'])
                    self.assertTrue(failed['nodeIds'])
                    self.assertTrue(set(failed['nodeIds']) <= {n['id'] for n in current['nodes']})
                    results.append(('generate_image_batch', batch, failed))
            with running_server(data_dir=root) as port:
                for operation, args, lost in results:
                    query = {'operation': operation, 'requestId': args['requestId']}
                    self.assertEqual(self.call(port, 'get_request_result', query), lost)
                    self.assertEqual(self.call(port, operation, args), lost)
                    changed = {**args, 'revision': current['revision']}
                    self.assertEqual(external(port, operation, changed)[1]['errorCode'], 'request_conflict')
                self.assertEqual(self.call(port, 'read_canvas', workflow)['revision'], current['revision'])
                self.assertEqual(len(calls), 2)

    def test_legacy_run_retry_loses_launch_identity_after_revision_change(self):
        self.exercise_runs(False)

    def test_run_loss_concurrent_retry_and_restart(self):
        self.exercise_runs(True)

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
        from backend.services.canvas_local_images import LocalImageSelections
        from backend.services.file_import import file_imports
        from tests.test_canvas_mcp_bridge import CanvasMcpServiceTests, CanvasMcpToolMetadataTests
        if not find_spec('mcp'):
            self.skipTest('Install requirements-mcp.txt for stdio tests.')

        async def check(port):
            async with CanvasMcpToolMetadataTests().stdio_client(port) as client:
                schemas = {tool.name: tool.input_schema['properties'] for tool in (await client.list_tools()).tools}
                for operation in ('run_workflow', 'generate_image_batch', 'import_history', 'import_local_images'):
                    self.assertIn('requestId', schemas[operation])
                    self.assertIn(operation, schemas['get_request_result']['operation']['enum'])
                args = {'requestId': 'stdio-a'}
                created = (await client.call_tool('create_workflow', args)).structured_content
                queried = (await client.call_tool('get_request_result', {**args, 'operation': 'create_workflow'})).structured_content
                self.assertEqual(queried, created)
                self.assertEqual(queried['requestStatus'], 'completed')
                scope = {key: created[key] for key in ('workflowId', 'revision')}
                snapshot = {**scope, **args, 'name': 'stdio'}
                first = (await client.call_tool('create_snapshot', snapshot)).structured_content
                self.assertEqual(first['id'], (await client.call_tool('create_snapshot', snapshot)).structured_content['id'])
                paths, _, items, _ = CanvasMcpServiceTests().prepare_history_pair(port)
                selections.picker = lambda target: [file_imports().inspect(path) for path in paths]
                for operation in ('import_history', 'import_local_images'):
                    if operation == 'import_history':
                        inputs = {'items': items}
                    else:
                        choice = (await client.call_tool('select_local_images', scope)).structured_content
                        inputs = {'selectionId': choice['selectionId']}
                    params = {**scope, **args, **inputs}
                    imported = (await client.call_tool(operation, params)).structured_content
                    self.assertEqual(len(imported['imported']), 2)
                    query = {**args, 'operation': operation}
                    self.assertEqual((await client.call_tool('get_request_result', query)).structured_content, imported)
                    self.assertEqual((await client.call_tool(operation, params)).structured_content, imported)
                    scope['revision'] = imported['revision']

        selections = LocalImageSelections()
        with patch('backend.services.canvas_local_images.LocalImageSelections', return_value=selections), \
                running_server() as port:
            asyncio.run(check(port))
