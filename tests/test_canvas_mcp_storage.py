import base64
import copy
import json
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from backend import config
from backend.services import canvas_mcp_app_data, canvas_mcp_storage, workflow_service
from backend.services.canvas_mcp_bridge import CanvasMcpError, CanvasMcpService
from backend.services.canvas_mcp_worker import CanvasWorker
from backend.services.media_library import MediaLibrary
from backend.services.storage_service import StorageService


class CanvasMcpStorageTests(unittest.TestCase):
    def setUp(self):
        temporary = self.enterContext(tempfile.TemporaryDirectory())
        root = Path(temporary)
        self.workflows = root / 'workflows'
        self.storage = StorageService(
            database_path=str(root / 'db.sqlite3'), assets_dir=str(root / 'assets'),
            temp_dir=str(root / 'temp'), exports_dir=str(root / 'exports'),
        )
        self.enterContext(patch.object(config, 'WORKFLOWS_DIR', str(self.workflows)))
        self.enterContext(patch.object(canvas_mcp_storage, 'storage_service', self.storage))

    def test_seedream_directory_failure_preserves_prior_workflow_and_releases_pending_media(self):
        self.check_seedream_publish('directory_failure')

    def test_seedream_index_failure_after_writing_second_file_rolls_back_both_files(self):
        self.check_seedream_publish('index_failure')

    def test_seedream_stale_version_never_archives_files(self):
        self.check_seedream_publish('stale')

    def test_seedream_directory_file_exists_before_workflow_replacement(self):
        self.check_seedream_publish('success')

    def test_video_batch_directory_failure_preserves_old_video_and_recoverable_tasks(self):
        self.check_video_batch('archive')

    def test_video_batch_second_failure_publishes_only_first_and_retains_previous(self):
        self.check_video_batch('failed')

    def test_video_batch_cancel_publishes_only_first_and_retains_previous(self):
        self.check_video_batch('cancelled')

    def check_video_batch(self, failure):
        initial = canvas_mcp_storage.create_saved_workflow()
        identity = initial['workflowId']
        previous = canvas_mcp_storage.stage_workflow_media(identity, 'video', ['data:video/mp4;base64,b2xk'])
        node = {'id': 'video', 'type': 'VideoGenerate', 'apiConfigId': 'model', 'prompt': 'pan', 'generationCount': 2,
                'mediaAssetKeys': previous['assetKeys'], 'videos': [{'id': 'previous', 'assetKey': previous['assetKeys'][0]}],
                'data': {'mediaOwnershipTemporaryOwners': [previous]}}
        saved = canvas_mcp_storage.save_saved_workflow(identity, initial['revision'], {**initial['document'], 'nodes': [node]})
        configuration = {'providers': [{'id': 'p', 'endpoint': 'https://controlled.test', 'apikey': 'test'}],
                         'models': [{'id': 'model', 'modelId': 'seedance2.0', 'taskType': 'video',
                                     'protocol': 'api6789-seedance', 'providerIds': ['p']}]}

        submitted = []

        def provider(args, _providers):
            if args['url'].endswith('.mp4'):
                return {'status': 200, 'headers': {'Content-Type': 'video/mp4'}, 'body': 'bmV3'}
            if args['method'] == 'POST':
                submitted.append(f'task-{len(submitted)}')
                payload = {'id': submitted[-1]}
            else:
                self.assertTrue(args['url'].endswith('/' + submitted[-1]))
                payload = {'status': 'succeeded', 'file': 'https://controlled.test/result.mp4'}
                if len(submitted) == 2 and failure != 'archive':
                    if failure == 'cancelled':
                        self.assertTrue(run['worker'].stop(['video']))
                    payload = {'status': 'failed'}
            return {'status': 200, 'headers': {}, 'body': base64.b64encode(json.dumps(payload).encode()).decode()}

        archive = MediaLibrary.save
        attempts = []
        def write(library, entry, body, **options):
            attempts.append(body)
            if len(attempts) == 2:
                raise OSError('disk full')
            return archive(library, entry, body, **options)

        run = {'worker': CanvasWorker(), 'workflowId': identity, 'revision': saved['revision'], 'nodeIds': ['video']}
        with patch.object(canvas_mcp_app_data, 'storage_service', self.storage), \
                patch.object(canvas_mcp_app_data, 'get_runtime_configuration', return_value=configuration), \
                patch.object(canvas_mcp_app_data, 'request_provider', side_effect=provider), \
                patch.object(MediaLibrary, 'save', new=write):
            CanvasMcpService('t' * 40)._execute_run(run, saved, {})
        # Task checkpoints advance the revision even when the archive transaction rolls back.
        reopened = canvas_mcp_storage.read_saved_workflow(identity)
        self.assertNotEqual(saved['revision'], reopened['revision'])
        self.assertEqual(run['revision'], reopened['revision'])
        self.assertEqual(['task-0', 'task-1'], submitted)
        current = reopened['document']['nodes'][0]
        task = current['mediaTaskBinding']
        tasks = [*task['earlier'], task]
        self.assertEqual(submitted, [item['remoteTaskId'] for item in tasks])
        self.assertEqual(2, len({item['localTaskId'] for item in tasks}))
        self.assertEqual(1, len({item['executionId'] for item in tasks}))
        if failure != 'archive':
            self.assertEqual(failure, run['status'], run)
            self.assertEqual([b'new'], attempts)
            self.assertEqual(1, run['historySaved'])
            self.assertFalse(current['isSucceeded'])
            self.assertEqual(['previous', 'task-0'], [item['id'] for item in current['videos']])
            self.assertEqual('completed', tasks[0]['publication'])
            self.assertNotEqual('completed', task['publication'])
            self.assertEqual([*previous['assetKeys'], tasks[0]['assetId']], current['mediaAssetKeys'])
            self.assertEqual(['data:video/mp4;base64,b2xk', 'data:video/mp4;base64,bmV3'],
                             [canvas_mcp_storage.load_workflow_media(key) for key in current['mediaAssetKeys']])
            self.assertEqual(['pan'], [item['prompt'] for item in MediaLibrary(self.storage).list_page(20)['items']])
            return
        self.assertEqual([b'new', b'new'], attempts, run)
        self.assertEqual('node_history_save_failed', run['nodeResults'][0]['errorCode'])
        for index, item in enumerate(tasks):
            self.assertEqual(index, item['index'])
            self.assertEqual('p', item['providerId'])
            self.assertEqual('completed', item['generation'])
            self.assertEqual('failed', item['persistence'])
            self.assertEqual('pending', item['publication'])
            self.assertNotIn('assetId', item)
        expected = copy.deepcopy(saved['document'])
        for key in ('mediaOwnershipRevision', workflow_service.MCP_WRITE_REVISION):
            self.assertGreater(reopened['document'][key], expected[key])
            expected[key] = reopened['document'][key]
        for projection in (expected['nodes'][0], expected['nodes'][0]['data']):
            projection.update(videoId=submitted[-1], mediaTaskBinding=task)
        self.assertEqual(expected, reopened['document'])
        self.assertEqual('data:video/mp4;base64,b2xk', canvas_mcp_storage.load_workflow_media(previous['assetKeys'][0]))
        self.assertEqual([], list(Path(self.storage.get_export_directory()).iterdir()))
        self.assertEqual([], MediaLibrary(self.storage).list_page(20)['items'])

    def test_interrupted_image_batch_archives_first_and_keeps_previous_output(self):
        self.check_interrupted_batch(True)

    def test_interrupted_image_batch_without_previous_output(self):
        self.check_interrupted_batch(False)

    def check_interrupted_batch(self, replace):
        initial = canvas_mcp_storage.create_saved_workflow()
        identity = initial['workflowId']
        node = dict(id='draw', type='ImageGenerate', apiConfigId='model', prompt='test', generationCount=2)
        if replace:
            old = canvas_mcp_storage.stage_workflow_media(identity, 'draw', ['data:image/png;base64,b2xk'])
            node.update(mediaAssetKeys=old['assetKeys'], mediaResult={'publish': True, 'requestId': 'old'},
                        data={'mediaOwnershipTemporaryOwners': [old]})
        saved = canvas_mcp_storage.save_saved_workflow(identity, initial['revision'],
                                                      {**initial['document'], 'nodes': [node]})
        png = (Path(__file__).parent / 'fixtures' / 'reference-red.png').read_bytes()
        body = json.dumps({'data': [{'b64_json': base64.b64encode(png).decode()}]}).encode()
        configuration = {'models': [dict(id='model', modelId='gpt-image-1', protocol='openai',
                                          taskType='image', providerIds=['p'])],
                         'providers': [dict(id='p', endpoint='https://example.invalid', apikey='test')]}
        replies = [dict(status=200, headers={}, body=base64.b64encode(body).decode()), ConnectionError()]
        run = dict(worker=CanvasWorker(), workflowId=identity, revision=saved['revision'])
        with patch.object(canvas_mcp_app_data, 'storage_service', self.storage), \
                patch.object(canvas_mcp_app_data, 'get_runtime_configuration', return_value=configuration), \
                patch.object(canvas_mcp_app_data, 'request_provider', side_effect=replies) as provider:
            CanvasMcpService('t' * 40)._execute_run(run, saved, {})
        self.assertEqual(2, provider.call_count)
        self.assertEqual('node_connection_interrupted', run['nodeResults'][0]['errorCode'])
        self.assertEqual(('failed', 1, 0), (run['status'], run['historySaved'], run['historySaveFailures']))
        reopened = canvas_mcp_storage.read_saved_workflow(identity)['document']['nodes'][0]
        if replace:
            self.assertEqual(old['assetKeys'], reopened['mediaAssetKeys'])
            self.assertEqual(node['mediaResult'], reopened['mediaResult'])
        result = reopened['interruptedMediaResult' if replace else 'mediaResult']
        self.assertFalse(result['publish'])
        self.assertEqual('interrupted', result['terminal'])
        self.assertEqual([(0, 'success'), (1, 'unknown')], [(m['index'], m['status']) for m in result['items']])
        key = result['items'][0]['assetId']
        self.assertEqual(png, self.storage.get_asset(key)[1])
        owners = self.storage.list_media_owner_reference_lists(identity)
        self.assertIn(key, next(o['assetKeys'] for o in owners if o['ownerId'] == 'draw'))
        self.assertEqual([png], [f.read_bytes() for f in Path(self.storage.get_export_directory()).glob('*.png')])

    def test_archive_failure_blocks_dependent_request_and_keeps_independent_results(self):
        for batch in (False, True):
            with self.subTest(image_batch=batch):
                self.check_archive_failure_branches(batch)

    def check_archive_failure_branches(self, batch):
        identity = canvas_mcp_storage.create_saved_workflow()['workflowId']
        initial = canvas_mcp_storage.read_saved_workflow(identity)
        old = canvas_mcp_storage.stage_workflow_media(identity, 'B', ['data:image/png;base64,b2xk'])
        nodes = [{'id': name, 'type': 'ImageGenerate', 'apiConfigId': 'm', 'prompt': name}
                 for name in ('A', 'B', 'downstream', 'C')]
        nodes[1].update(mediaAssetKeys=old['assetKeys'], generationCount=2,
                        data={'mediaOwnershipTemporaryOwners': [old]})
        edge = {'id': 'wire', 'type': 'image', 'from': {'nodeId': 'B', 'port': 'image'},
                'to': {'nodeId': 'downstream', 'port': 'referenceImages'}}
        saved = canvas_mcp_storage.save_saved_workflow(identity, initial['revision'],
                                                      {**initial['document'], 'nodes': nodes, 'connections': [edge]})
        png = base64.b64encode((Path(__file__).parent / 'fixtures' / 'seedream-alpha.png').read_bytes()).decode()
        response = json.dumps({'data': [{'b64_json': png}]}).encode()
        requests = []
        endpoints = []

        def provider(args, _providers):
            endpoints.append(args['url'])
            payload = json.loads(base64.b64decode(args['body']))
            requests.append(payload['prompt'])
            return {'status': 200, 'headers': {}, 'body': base64.b64encode(response).decode()}

        attempts = []
        archive = MediaLibrary.save
        def write(library, entry, body, **options):
            attempts.append(entry['nodeId'])
            if entry['nodeId'] == 'B' and attempts.count('B') == 2:
                raise OSError('disk full')
            return archive(library, entry, body, **options)

        configuration = {'models': [{'id': 'm', 'modelId': 'gpt-image-1', 'protocol': 'openai',
                                      'taskType': 'image', 'providerIds': ['p']}],
                         'providers': [{'id': 'p', 'endpoint': 'https://provider.test', 'apikey': 'test'}]}
        run = {'worker': CanvasWorker(), 'workflowId': identity, 'revision': saved['revision']}
        with patch.object(canvas_mcp_app_data, 'storage_service', self.storage), \
                patch.object(canvas_mcp_app_data, 'get_runtime_configuration', return_value=configuration), \
                patch.object(canvas_mcp_app_data, 'request_provider', side_effect=provider), \
                patch.object(MediaLibrary, 'save', new=write):
            CanvasMcpService('t' * 40)._execute_run(run, saved, {'imageBatch': batch})
        self.assertCountEqual(requests, ['A', 'B', 'B', 'C'])
        self.assertEqual(4, len(endpoints), 'the dependent image-edit request must never reach the provider')
        self.assertEqual(('failed', 2, 1), (run['status'], run['historySaved'], run['historySaveFailures']))
        rows = {row['nodeId']: row for row in run['nodeResults']}
        self.assertTrue(rows['A']['succeeded'] and rows['C']['succeeded'])
        self.assertEqual('node_history_save_failed', rows['B']['errorCode'])
        self.assertEqual('node_input', rows['downstream']['errorCode'])
        current = canvas_mcp_storage.read_saved_workflow(identity)
        self.assertEqual(current['revision'], run['revision'])
        self.assertEqual(nodes[1], current['document']['nodes'][1])
        self.assertEqual(b'old', self.storage.get_asset(old['assetKeys'][0])[1])
        entries = MediaLibrary(self.storage).list_page(20)['items']
        self.assertNotIn('B', [entry['nodeId'] for entry in entries])

    def check_seedream_publish(self, scenario):
        self.enterContext(patch.object(canvas_mcp_app_data, 'storage_service', self.storage))
        identity = canvas_mcp_storage.create_saved_workflow('Ark')['workflowId']
        initial = canvas_mcp_storage.read_saved_workflow(identity)
        old_asset = canvas_mcp_storage.stage_workflow_media(identity, 'generate', ['data:image/png;base64,b2xk'])
        old = {'id': 'generate', 'type': 'ImageGenerate', 'prompt': '之前的成果', 'mediaAssetKeys': old_asset['assetKeys'],
               'data': {'mediaOwnershipTemporaryOwners': [old_asset]}}
        initial_document = {**initial['document'], 'nodes': [old]}
        saved = canvas_mcp_storage.save_saved_workflow(identity, initial['revision'], initial_document)
        image = 'data:image/png;base64,' + base64.b64encode((Path(__file__).parent / 'fixtures' / 'seedream-alpha.png').read_bytes()).decode('ascii')
        pending = canvas_mcp_storage.stage_workflow_media(identity, 'generate', [image, image])
        node = {**old, 'prompt': '本次生成', 'mediaAssetKeys': pending['assetKeys'], 'seedreamResults': [{'image_index': 0, 'group': {'completed': True}}],
                'data': {'mediaOwnershipTemporaryOwners': [pending]}}
        updated = copy.deepcopy(saved['document'])
        updated['nodes'] = [node]
        row = {'nodeId': 'generate', 'succeeded': True, 'images': [None], 'mediaAssetKeys': pending['assetKeys']}
        response = {'document': updated, 'result': {'outcome': 'completed', 'nodeResults': [row]}, 'publishedOwnerIds': [pending['ownerId']]}
        service = CanvasMcpService('t' * 40)
        def worker(_method, _args, _saved, *, staged, worker, commit_generation, configuration, execution_ids):
            staged.append(pending['ownerId'])
            commit_generation({'node': node, 'result': row, 'ownerIds': [pending['ownerId']]})
            return response
        self.enterContext(patch.object(service, '_worker', side_effect=worker))
        run = {'worker': object(), 'workflowId': identity, 'revision': saved['revision']}
        if scenario == 'stale':
            canvas_mcp_storage.save_saved_workflow(identity, saved['revision'], {**initial_document, 'name': '外部更新'})
        archive = MediaLibrary.save
        if scenario == 'index_failure':
            with MediaLibrary(self.storage)._db() as db:
                db.execute("""CREATE TRIGGER fail_second_index BEFORE UPDATE OF status ON files
                    WHEN NEW.status = 'ready' AND EXISTS(SELECT 1 FROM files WHERE status = 'ready')
                    BEGIN SELECT RAISE(ABORT, 'cannot index second file'); END""")
        seen = []
        def save_history(library, entry, body, **options):
            seen.append(json.loads((self.workflows / 'Ark.json').read_bytes())['nodes'][0]['prompt'])
            if scenario == 'directory_failure' and len(seen) == 2:
                raise OSError('disk full')
            return archive(library, entry, body, **options)
        with patch.object(MediaLibrary, 'save', new=save_history):
            service._execute_run(run, saved, {})
        self.assertEqual([] if scenario == 'stale' else ['之前的成果'] * 2, seen)
        current = canvas_mcp_storage.read_saved_workflow(identity)['document']['nodes'][0]
        if scenario == 'success':
            self.assertEqual('completed', run['status'])
            self.assertEqual(2, run['historySaved'])
            self.assertEqual(pending['assetKeys'], current['mediaAssetKeys'])
        else:
            self.assertEqual('failed', run['status'])
            self.assertEqual('stale_revision' if scenario == 'stale' else 'history_save_failed', run['errorCode'])
            self.assertEqual(old, current)
            self.assertEqual(b'old', self.storage.get_asset(old_asset['assetKeys'][0])[1])
            self.assertEqual([], MediaLibrary(self.storage).list_page(20)['items'])
            self.assertEqual([], list(Path(self.storage.get_export_directory()).iterdir()))

    def test_create_list_and_update_by_identity_across_folder_moves(self):
        first = canvas_mcp_storage.create_saved_workflow('Alpha')
        second = canvas_mcp_storage.create_saved_workflow('Beta')
        with self.assertRaisesRegex(CanvasMcpError, 'name already exists'):
            canvas_mcp_storage.create_saved_workflow('ALPHA')
        self.assertEqual(
            {'items': [{'workflowId': first['workflowId'], 'name': 'Alpha'}], 'nextOffset': 1},
            canvas_mcp_storage.list_saved_workflows(0, 1),
        )
        self.assertEqual(
            {'items': [{'workflowId': second['workflowId'], 'name': 'Beta'}], 'nextOffset': None},
            canvas_mcp_storage.list_saved_workflows(1, 1),
        )
        workflow_service.rename_workflow('Alpha', 'Folder/Renamed')
        workflow_id = first['workflowId']
        # The document pin survives a rename and cannot recreate the old file.
        updated = canvas_mcp_storage.save_saved_workflow(workflow_id, first['revision'], {
            **first['document'], 'nodes': [{'id': 'text', 'type': 'Text', 'text': 'saved'}],
        })
        self.assertEqual(updated, canvas_mcp_storage.read_saved_workflow(workflow_id))
        self.assertEqual(updated['name'], 'Folder/Renamed')
        self.assertFalse((self.workflows / 'Alpha.json').exists())
        self.assertNotEqual(updated['revision'], first['revision'])
        self.assertEqual(2, updated['document']['mediaOwnershipRevision'])

    def test_duplicates_are_ambiguous_and_a_deleted_workflow_cannot_be_recreated(self):
        saved = canvas_mcp_storage.create_saved_workflow('Original')
        identity = saved['workflowId']
        duplicate = self.workflows / 'Duplicate.json'
        duplicate.write_bytes((self.workflows / 'Original.json').read_bytes())
        workflow_service.save_workflow('Legacy', b'{"nodes":[],"connections":[]}')
        self.assertEqual([], canvas_mcp_storage.list_saved_workflows()['items'])
        with self.assertRaisesRegex(CanvasMcpError, 'Multiple saved files'):
            canvas_mcp_storage.read_saved_workflow(identity)
        duplicate.unlink()
        workflow_service.delete_workflow('Original')
        with self.assertRaisesRegex(CanvasMcpError, 'not found'):
            canvas_mcp_storage.save_saved_workflow(identity, saved['revision'], saved['document'])
        self.assertFalse((self.workflows / 'Original.json').exists())

    def test_compare_and_swap_and_ui_revision_conflict_preserve_committed_mcp_edit(self):
        saved = canvas_mcp_storage.create_saved_workflow('Draft')
        identity = saved['workflowId']

        def edit(text):
            try:
                return canvas_mcp_storage.save_saved_workflow(identity, saved['revision'], {
                    **saved['document'], 'nodes': [{'id': 'text', 'type': 'Text', 'text': text}],
                })
            except CanvasMcpError as error:
                self.assertEqual(error.code, 'stale_revision')
                return None

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(edit, ['alpha', 'beta']))
        self.assertEqual(1, sum(result is not None for result in results))
        committed = canvas_mcp_storage.read_saved_workflow(identity)
        stale_ui = json.dumps({**saved['document'], 'mediaOwnershipRevision': 2}).encode()
        with self.assertRaisesRegex(RuntimeError, 'changed by Canvas MCP'):
            workflow_service.save_workflow('Draft', stale_ui, 1)
        self.assertEqual(committed, canvas_mcp_storage.read_saved_workflow(identity))

        current_ui = json.dumps({**committed['document'], 'mediaOwnershipRevision': 3}).encode()
        workflow_service.save_workflow('Draft', current_ui, 2)
        with self.assertRaisesRegex(RuntimeError, 'changed by Canvas MCP'):
            workflow_service.save_workflow('Draft', stale_ui, 1)

    def test_media_results_are_staged_and_owned_by_the_saved_workflow(self):
        saved = canvas_mcp_storage.create_saved_workflow('Images')
        identity = saved['workflowId']
        image = 'data:image/png;base64,' + base64.b64encode(b'sample image').decode('ascii')
        pending = canvas_mcp_storage.stage_workflow_media(identity, 'image', [image, image])
        document = {**saved['document'], 'nodes': [{
            'id': 'image', 'type': 'ImageGenerate', 'mediaAssetKeys': pending['assetKeys'],
            'data': {'mediaOwnershipTemporaryOwners': [pending]},
        }]}
        next_workflow = canvas_mcp_storage.save_saved_workflow(identity, saved['revision'], document)
        self.assertNotIn('ownershipPending', next_workflow)
        owner = self.storage.get_media_owner_reference_list(identity, 'workflow-node', 'image')
        self.assertEqual(pending['assetKeys'], owner['assetKeys'])
        self.assertEqual(2, owner['documentRevision'])
        self.assertEqual(image, canvas_mcp_storage.load_workflow_media(owner['assetKeys'][0]))
        with self.storage._connect() as database:
            self.assertIsNone(database.execute('SELECT 1 FROM media_asset_refs WHERE owner_id=?',
                                               (pending['ownerId'],)).fetchone())

        asset = owner['assetKeys'][0]
        # Undo protects the original bytes before the saved document drops their formal owner.
        self.assertEqual(1, canvas_mcp_storage.protect_workflow_undo('mcp', 'before-delete', next_workflow['document'])['protected'])
        deleted = canvas_mcp_storage.save_saved_workflow(identity, next_workflow['revision'], {
            **next_workflow['document'], 'nodes': [],
        })
        self.assertTrue(self.storage.get_media_owner_reference_list(identity, 'workflow-node', 'image')['tombstoned'])
        self.assertTrue(canvas_mcp_storage.workflow_media_exists(asset))
        restored = canvas_mcp_storage.save_saved_workflow(identity, deleted['revision'], next_workflow['document'], restore_intent='undo')
        self.assertNotIn('ownershipPending', restored)
        canvas_mcp_storage.release_workflow_undo('mcp', 'before-delete')
        canvas_mcp_storage.end_workflow_undo('mcp')
        self.assertEqual(owner['assetKeys'], self.storage.get_media_owner_reference_list(identity, 'workflow-node', 'image')['assetKeys'])
