import base64
import copy
import json
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from backend import config
from backend.services import canvas_mcp_app_data, canvas_mcp_storage, workflow_service
from backend.services.canvas_mcp_bridge import CanvasMcpError, CanvasMcpService
from backend.services.canvas_mcp_worker import CanvasWorker
from backend.services.media_library import MediaLibrary
from backend.services.storage_service import StorageError, StorageService
from tests.helpers.canvas_mcp_models import isolated_model_grants, local_media_endpoint, media_configuration


class CanvasMcpStorageTests(unittest.TestCase):
    def setUp(self):
        temporary = self.enterContext(tempfile.TemporaryDirectory())
        root = Path(temporary)
        self.workflows = root / 'workflows'
        self.storage = StorageService(
            database_path=str(root / 'db.sqlite3'), assets_dir=str(root / 'assets'),
            temp_dir=str(root / 'temp'), exports_dir=str(root / 'exports'), workflows_dir=str(self.workflows),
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
        node = {'id': 'video', 'type': 'VideoGenerate', 'apiConfigId': 'model', 'providerId': 'p', 'prompt': 'pan', 'generationCount': 2,
                'mediaAssetKeys': previous['assetKeys'], 'videos': [{'id': 'previous', 'assetKey': previous['assetKeys'][0]}],
                'data': {'mediaOwnershipTemporaryOwners': [previous]}}
        saved = canvas_mcp_storage.save_saved_workflow(identity, initial['revision'], {**initial['document'], 'nodes': [node]})
        submitted = []
        clip = (Path(__file__).parent / 'fixtures' / 'reference-clip.mp4').read_bytes()

        def provider(path, body):
            if path.endswith('/content'):
                return 'video/mp4', clip
            if body:
                submitted.append(f'task-{len(submitted)}')
                return {'id': submitted[-1]}
            self.assertTrue(path.endswith('/' + submitted[-1]))
            if len(submitted) == 2 and failure != 'archive':
                if failure == 'cancelled':
                    self.assertTrue(run['worker'].stop(['video']))
                return {'status': 'failed'}
            return {'status': 'completed'}

        archive = MediaLibrary.save
        attempts = []
        def write(library, entry, body, **options):
            attempts.append(body)
            if len(attempts) == 2:
                raise OSError('disk full')
            return archive(library, entry, body, **options)

        run = {'worker': CanvasWorker(), 'workflowId': identity, 'revision': saved['revision'], 'nodeIds': ['video']}
        self.enterContext(isolated_model_grants())
        configuration = media_configuration(self.enterContext(local_media_endpoint(provider)), video=True, provider='p', alias='local-video')
        with patch.object(canvas_mcp_app_data, 'storage_service', self.storage), \
                patch.object(canvas_mcp_app_data, 'get_runtime_configuration', return_value=configuration), \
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
            self.assertEqual([clip], attempts)
            self.assertEqual(1, run['historySaved'])
            self.assertFalse(current['isSucceeded'])
            self.assertEqual(['previous', 'task-0'], [item['id'] for item in current['videos']])
            self.assertEqual('completed', tasks[0]['publication'])
            self.assertNotEqual('completed', task['publication'])
            self.assertEqual([*previous['assetKeys'], tasks[0]['assetId']], current['mediaAssetKeys'])
            self.assertEqual(['data:video/mp4;base64,b2xk', 'data:video/mp4;base64,' + base64.b64encode(clip).decode('ascii')],
                             [canvas_mcp_storage.load_workflow_media(key) for key in current['mediaAssetKeys']])
            self.assertEqual(['pan'], [item['prompt'] for item in MediaLibrary(self.storage).list_page(20)['items']])
            return
        self.assertEqual([clip, clip], attempts, run)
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
        node = dict(id='draw', type='ImageGenerate', apiConfigId='model', providerId='p', prompt='test', generationCount=2)
        if replace:
            old = canvas_mcp_storage.stage_workflow_media(identity, 'draw', ['data:image/png;base64,b2xk'])
            node.update(mediaAssetKeys=old['assetKeys'], mediaResult={'publish': True, 'requestId': 'old'},
                        data={'mediaOwnershipTemporaryOwners': [old]})
        saved = canvas_mcp_storage.save_saved_workflow(identity, initial['revision'],
                                                      {**initial['document'], 'nodes': [node]})
        png = (Path(__file__).parent / 'fixtures' / 'reference-red.png').read_bytes()
        calls = []
        def provider(path, _body):
            calls.append(path)
            if len(calls) > 1:
                raise ConnectionError()
            return {'data': [{'b64_json': base64.b64encode(png).decode()}]}
        self.enterContext(isolated_model_grants())
        configuration = media_configuration(self.enterContext(local_media_endpoint(provider)), provider='p')
        run = dict(worker=CanvasWorker(), workflowId=identity, revision=saved['revision'], nodeIds=['draw'])
        with patch.object(canvas_mcp_app_data, 'storage_service', self.storage), \
                patch.object(canvas_mcp_app_data, 'get_runtime_configuration', return_value=configuration):
            CanvasMcpService('t' * 40)._execute_run(run, saved, {})
        self.assertEqual(calls, ['/v1/images/generations'] * 2)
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
        nodes = [{'id': name, 'type': 'ImageGenerate', 'apiConfigId': 'm', 'providerId': 'p', 'prompt': name}
                 for name in ('A', 'B', 'downstream', 'C')]
        nodes[1].update(mediaAssetKeys=old['assetKeys'], generationCount=2,
                        data={'mediaOwnershipTemporaryOwners': [old]})
        edge = {'id': 'wire', 'type': 'image', 'from': {'nodeId': 'B', 'port': 'image'},
                'to': {'nodeId': 'downstream', 'port': 'referenceImages'}}
        saved = canvas_mcp_storage.save_saved_workflow(identity, initial['revision'],
                                                      {**initial['document'], 'nodes': nodes, 'connections': [edge]})
        png = base64.b64encode((Path(__file__).parent / 'fixtures' / 'seedream-alpha.png').read_bytes()).decode()
        requests = []
        endpoints = []

        def provider(path, body):
            endpoints.append(path)
            payload = json.loads(body)
            requests.append(payload['prompt'])
            return {'data': [{'b64_json': png}]}

        attempts = []
        archive = MediaLibrary.save
        def write(library, entry, body, **options):
            attempts.append(entry['nodeId'])
            if entry['nodeId'] == 'B' and attempts.count('B') == 2:
                raise OSError('disk full')
            return archive(library, entry, body, **options)

        self.enterContext(isolated_model_grants())
        configuration = media_configuration(self.enterContext(local_media_endpoint(provider)), model='m', provider='p')
        run = {'worker': CanvasWorker(), 'workflowId': identity, 'revision': saved['revision'], 'nodeIds': [n['id'] for n in nodes]}
        with patch.object(canvas_mcp_app_data, 'storage_service', self.storage), \
                patch.object(canvas_mcp_app_data, 'get_runtime_configuration', return_value=configuration), \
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
        restored = copy.deepcopy(current['document']['nodes'][1])
        receipt = restored.pop('concurrentRequestStatus')
        self.assertEqual(restored['data'].pop('concurrentRequestStatus'), receipt)
        self.assertEqual(receipt['requests'][0]['recovery'], 'publish')
        self.assertEqual(nodes[1], restored)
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
            {'items': [{'workflowId': first['workflowId'], 'name': 'Alpha', 'revision': first['revision'],
                        'editorStatus': 'closed'}], 'nextOffset': 1},
            canvas_mcp_storage.list_saved_workflows(0, 1),
        )
        self.assertEqual(
            {'items': [{'workflowId': second['workflowId'], 'name': 'Beta', 'revision': second['revision'],
                        'editorStatus': 'closed'}], 'nextOffset': None},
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

    def test_unreadable_database_keeps_original_files_during_cache_cleanup(self):
        Path(self.storage.database_path).write_bytes(b'corrupt database')
        cache = Path(self.storage.assets_dir)
        cache.mkdir()
        old = cache / 'old.png'
        old.write_bytes(b'original bytes')
        result = canvas_mcp_storage.clear_unused_assets()
        self.assertEqual(old.read_bytes(), b'original bytes')
        self.assertTrue(result['repairRequired'])
        self.assertFalse(result['complete'])
        self.assertEqual(self.storage.get_storage_safety_status()['reason'], 'database_unreadable')
        reopened = StorageService(database_path=self.storage.database_path, assets_dir=self.storage.assets_dir,
                                  temp_dir=self.storage.temp_dir, exports_dir=self.storage.exports_dir,
                                  workflows_dir=str(self.workflows))
        with patch.object(canvas_mcp_storage, 'storage_service', reopened):
            self.assertTrue(canvas_mcp_storage.clear_unused_assets()['repairRequired'])
        self.assertEqual(old.read_bytes(), b'original bytes')

    def test_cleanup_from_an_old_storage_instance_preserves_the_new_directory_and_epoch(self):
        self.storage.initialize()
        other = StorageService(database_path=self.storage.database_path,
                               assets_dir=self.storage.assets_dir + '-moved', temp_dir=self.storage.temp_dir,
                               exports_dir=self.storage.exports_dir, workflows_dir=str(self.workflows))
        current = other.get_storage_safety_status()
        stray = Path(self.storage.assets_dir, 'old.png')
        stray.write_bytes(b'keep')
        result = canvas_mcp_storage.clear_unused_assets()
        self.assertFalse(result['complete'])
        self.assertEqual(stray.read_bytes(), b'keep')
        self.assertEqual(json.loads(Path(other._safety_path).read_text())['storageEpoch'], current['storageEpoch'])

    def test_scan_and_switch_to_formal_storage_cannot_publish_competing_epochs(self):
        backup = self.storage.create_media_migration_backup()
        epoch = self.storage.get_storage_safety_status()['storageEpoch']
        self.storage.migrate_legacy_media_workflows_page([], epoch)
        while not self.storage.scan_saved_media_integrity_page()['complete']:
            pass
        self.storage.mark_clean_shutdown()
        other = StorageService(database_path=self.storage.database_path, assets_dir=self.storage.assets_dir,
                               temp_dir=self.storage.temp_dir, exports_dir=self.storage.exports_dir,
                               workflows_dir=str(self.workflows))
        self.assertEqual(other.get_storage_safety_status()['storageEpoch'], epoch)
        scanning, switching, proceed = threading.Event(), threading.Event(), threading.Event()
        original = self.storage.scan_media_integrity_page

        def scan(*args):
            scanning.set()
            if not proceed.wait(5):
                raise AssertionError('scan did not resume')
            return original(*args)

        def switch():
            switching.set()
            return other.activate_formal_media_authority(backup['backupId'])

        with patch.object(self.storage, 'scan_media_integrity_page', side_effect=scan), ThreadPoolExecutor(2) as pool:
            page = pool.submit(self.storage.scan_saved_media_integrity_page)
            try:
                self.assertTrue(scanning.wait(5))
                activation = pool.submit(switch)
                self.assertTrue(switching.wait(5))
                with self.assertRaises(TimeoutError):
                    activation.result(timeout=0.1)
            finally:
                proceed.set()
            page.result(timeout=5)
            try:
                activation.result(timeout=5)
            except StorageError:
                while not self.storage.scan_saved_media_integrity_page()['complete']:
                    pass
                switch()
        self.storage.mark_clean_shutdown()
        self.assertTrue(canvas_mcp_storage.clear_unused_assets()['storageChanged'])
        current = json.loads(Path(other._safety_path).read_text())['storageEpoch']
        self.assertEqual(current, other.get_storage_safety_status()['storageEpoch'])
        self.assertNotEqual(current, epoch)

    def test_unused_cleanup_reads_bom_workflows_and_counts_files_removed_during_verification(self):
        created = canvas_mcp_storage.create_saved_workflow('Draft')
        workflow = self.workflows / 'Draft.json'
        workflow.write_bytes(b'\xef\xbb\xbf' + workflow.read_bytes())
        asset = self.storage.put_asset('image-import:unused', b'unused', 'image/png', 'image-import')
        path = Path(self.storage.assets_dir, asset['relative_path'])
        stray = Path(self.storage.assets_dir, 'old.png')
        stray.write_bytes(b'stray')
        self.assertEqual(canvas_mcp_storage.read_saved_workflow(created['workflowId'])['name'], 'Draft')
        self.assertFalse(self.storage.scan_saved_media_integrity_page(batch_size=1)['complete'])
        result = canvas_mcp_storage.clear_unused_assets()
        self.assertTrue(result['complete'], result)
        self.assertEqual((result['assetsDeleted'], result['orphanFilesDeleted']), (1, 1))
        self.assertFalse(path.exists() or stray.exists())

    def test_incomplete_scan_keeps_the_number_of_files_already_removed(self):
        self.storage.initialize()
        self.workflows.mkdir(exist_ok=True)
        (self.workflows / 'damaged.json').write_bytes(b'{')
        orphan = Path(self.storage.assets_dir, 'unused.png')
        orphan.write_bytes(b'unregistered')
        result = canvas_mcp_storage.clear_unused_assets()
        self.assertFalse(result['complete'])
        self.assertTrue(result['verificationPending'])
        self.assertEqual(result['orphanFilesDeleted'], 1)
        self.assertFalse(orphan.exists())
        row = self.storage.put_asset('image-import:unverified', b'keep', 'image/png', 'image-import')
        service = CanvasMcpService('local-cache-storage-test-0123456789')
        with self.assertRaises(CanvasMcpError) as failure:
            service.call('clear_unused_assets', {})
        self.assertEqual(failure.exception.code, 'storage_unavailable')
        self.assertTrue(Path(self.storage.assets_dir, row['relative_path']).exists())

    def test_releasing_mcp_undo_waits_for_an_editor_save_before_checking_its_image(self):
        source = canvas_mcp_storage.create_saved_workflow('Source')
        while not self.storage.scan_saved_media_integrity_page()['complete']:
            pass
        row = self.storage.put_asset('image-import:shared', b'shared', 'image/png', 'image-import')
        nodes = [{'id': 'shared', 'type': 'ImageImport'}]
        canvas_mcp_storage.protect_workflow_undo('mcp', 'step', {**source['document'], 'nodes': nodes})
        writing, collecting, finish_save = threading.Event(), threading.Event(), threading.Event()
        publish = workflow_service._atomic_write_workflow
        collect = self.storage._collect_released_undo

        def save(path, body):
            writing.set()
            if not finish_save.wait(5):
                raise AssertionError('concurrent cleanup did not reach the collector')
            publish(path, body)

        def release(keys):
            collecting.set()
            return collect(keys)

        with patch.object(workflow_service, '_atomic_write_workflow', side_effect=save), \
                patch.object(self.storage, '_collect_released_undo', side_effect=release), ThreadPoolExecutor(2) as pool:
            writer = pool.submit(workflow_service.save_workflow, 'Other',
                                 json.dumps({'workflowId': 'other', 'nodes': nodes}).encode())
            try:
                self.assertTrue(writing.wait(5))
                cleanup = pool.submit(canvas_mcp_storage.release_workflow_undo_records, 'mcp', ['step'])
                self.assertTrue(collecting.wait(5))
                with self.assertRaises(TimeoutError):
                    cleanup.result(timeout=0.1)
            finally:
                finish_save.set()
            writer.result(timeout=5)
            result = cleanup.result(timeout=5)
        self.assertEqual((result['assetsDeleted'], result['filesPending']), (0, 0))
        self.assertEqual(Path(self.storage.assets_dir, row['relative_path']).read_bytes(), b'shared')

    def test_clearing_a_large_mcp_undo_record_releases_every_unshared_file(self):
        saved = canvas_mcp_storage.create_saved_workflow('Batch')
        while not self.storage.scan_saved_media_integrity_page()['complete']:
            pass
        assets = [self.storage.put_asset(f'media:bulk-{i}', str(i).encode(), 'image/png', 'media')
                  for i in range(125)]
        keys = [row['asset_key'] for row in assets]
        canvas_mcp_storage.protect_workflow_undo('mcp', 'many', {
            **saved['document'], 'nodes': [{'id': 'all', 'type': 'ImageImport', 'mediaAssetKeys': keys}]})
        result = canvas_mcp_storage.release_workflow_undo_records('mcp', ['many'])
        self.assertEqual(result['assetsDeleted'], len(assets))
        self.assertFalse(any(Path(self.storage.assets_dir, row['relative_path']).exists() for row in assets))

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

    def test_interrupted_mcp_batch_reopens_in_editor_with_all_operations_protected_until_commit(self):
        saved = canvas_mcp_storage.create_saved_workflow('Shared')
        workflow_id = saved['workflowId']
        epoch = self.storage.get_storage_safety_status()['storageEpoch']
        first, second = [canvas_mcp_storage.stage_workflow_media(workflow_id, node, ['data:image/png;base64,YQ=='])
                         for node in ('first', 'second')]
        nodes = [{'id': node, 'type': 'ImageGenerate', 'mediaAssetKeys': operation['assetKeys'],
                  'data': {'mediaOwnershipTemporaryOwners': [operation]}}
                 for node, operation in [('first', first), ('second', second)]]
        nodes.append({'id': 'empty-sweep', 'type': 'BatchSweep'})
        replace = self.storage.replace_media_owner_references

        def interrupt(**request):
            if request['owner_id'] == 'second':
                raise OSError('interrupted after the first owner')
            return replace(**request)

        with patch.object(self.storage, 'replace_media_owner_references', side_effect=interrupt):
            pending = canvas_mcp_storage.save_saved_workflow(workflow_id, saved['revision'], {**saved['document'], 'nodes': nodes})
        self.assertTrue(pending['ownershipPending'])
        with self.storage._connect() as db:
            self.assertEqual(2, db.execute("SELECT COUNT(*) FROM media_asset_refs WHERE owner_type='workflow-operation'").fetchone()[0])
        reopened = canvas_mcp_storage.read_saved_workflow(workflow_id)
        self.assertEqual(epoch, reopened['document']['mediaOwnershipStorageEpoch'])
        self.assertEqual(epoch, saved['document']['mediaOwnershipStorageEpoch'])
        self.assertEqual(0, self.storage.recover_workflow_operation_owners([reopened['document']])['unresolved'])
        self.assertTrue(self.storage.workflow_media_protected(reopened['document']))
        self.assertEqual([], self.storage.get_media_owner_reference_list(workflow_id, 'workflow-node', 'empty-sweep')['assetKeys'])
        self.assertEqual(pending['revision'], canvas_mcp_storage.read_saved_workflow(workflow_id)['revision'])

    def test_copy_keeps_missing_slots_visible_without_binding_a_different_manifest_on_restart(self):
        key = self.storage.put_media_asset_list(['data:image/png;base64,YQ=='], 'gallery', 'asset')[0]['asset_key']
        missing = 'media:' + '9' * 64
        node = {'id': 'images', 'type': 'ImageGenerate', 'executionMode': 'freeze',
                'mediaAssetKeys': [key, missing, key], 'imageCount': 3}
        source = {'nodes': [node], 'connections': []}
        with patch.object(workflow_service, '_atomic_write_workflow', wraps=workflow_service._atomic_write_workflow) as publish:
            copied = canvas_mcp_storage.create_saved_workflow_copy(source, 'Partial copy')
        self.assertEqual(1, publish.call_count)
        self.assertEqual('images', json.loads(publish.call_args.args[1])['nodes'][0]['id'])
        saved = canvas_mcp_storage.read_saved_workflow(copied['workflowId'])['document']
        self.assertEqual([key, missing, key], node['mediaAssetKeys'])
        self.assertEqual(0, self.storage.recover_workflow_operation_owners([saved])['unresolved'])
        self.assertTrue(self.storage.workflow_media_protected(saved))
        self.assertEqual([key, key], saved['nodes'][0]['mediaAssetKeys'])
        self.assertEqual([{'position': 1, 'assetKey': missing}], saved['nodes'][0]['mediaIntegrity']['missingItems'])
        owner = self.storage.get_media_owner_reference_list(copied['workflowId'], 'workflow-node', 'images')
        self.assertEqual([key, key], owner['assetKeys'])

    def test_failed_initial_manifest_rolls_back_only_the_new_file_and_allows_retry(self):
        original = canvas_mcp_storage.create_saved_workflow('Original')
        with patch.object(self.storage, 'commit_workflow_media_owners', side_effect=OSError('disk unavailable')):
            with self.assertRaises(OSError):
                canvas_mcp_storage.create_saved_workflow_copy({'nodes': [], 'connections': []}, 'Copy')
        self.assertFalse((self.workflows / 'Copy.json').exists())
        self.assertEqual(original['revision'], canvas_mcp_storage.read_saved_workflow(original['workflowId'])['revision'])
        self.assertEqual('Copy', canvas_mcp_storage.create_saved_workflow('Copy')['name'])
