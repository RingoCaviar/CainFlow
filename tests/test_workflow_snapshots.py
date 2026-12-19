import tempfile
import unittest
import json
from pathlib import Path
from unittest.mock import patch

from backend.services.storage_service import StorageService
from backend.services.workflow_snapshot_service import WorkflowSnapshots, content_hash


class WorkflowSnapshotTests(unittest.TestCase):
    def test_startup_repairs_only_snapshot_restores_proven_by_the_saved_manifest(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            storage = StorageService(database_path=str(root / 'data.db'), assets_dir=str(root / 'assets'),
                                     temp_dir=str(root / 'temp'), exports_dir=str(root / 'exports'))
            snapshots = WorkflowSnapshots(storage)
            epoch = storage.get_storage_safety_status()['storageEpoch']
            key = storage.put_media_asset(b'image', 'image/png', 'transition', 'source')['asset_key']
            node = {'type': 'ImageImport', 'id': 'old', 'mediaAssetKeys': [key]}
            doc = {'workflowId': 'wf', 'nodes': [node], 'connections': []}
            snapshots.create('wf', doc)
            def manifest(keys):
                return [dict(ownerType='workflow-import', ownerId=i, assetKeys=keys) for i in ('old', 'unrelated')]
            storage.record_media_workflow_revision('wf', 1, epoch, manifest([]))
            for item in manifest([]):
                storage.replace_media_owner_references(
                    workflow_id='wf', owner_type='workflow-import', owner_id=item['ownerId'],
                    operation_id='delete', idempotency_key=item['ownerId'], expected_generation=0,
                    document_revision=1, storage_epoch=epoch, asset_keys=[], intent='delete')
            snapshots.create('wf', dict(doc, nodes=[]), kind='auto_safety')
            storage.record_media_workflow_revision('wf', 2, epoch, manifest([key]))
            disk = dict(doc, nodes=[node, dict(node, id='unrelated')], mediaOwnershipRevision=2)
            def owner(name):
                return storage.get_media_owner_reference_list('wf', 'workflow-import', name)
            storage.recover_workflow_operation_owners([dict(disk, mediaOwnershipRevision=3)])
            storage.recover_workflow_operation_owners([dict(disk, nodes=[dict(node, mediaAssetKeys=[])])])
            self.assertTrue(owner('old')['tombstoned'])
            storage.recover_workflow_operation_owners([disk])
            self.assertFalse(owner('old')['tombstoned'])
            self.assertEqual(owner('old')['assetKeys'], [key])
            self.assertTrue(owner('unrelated')['tombstoned'])
            storage.recover_workflow_operation_owners([disk])
            self.assertEqual(owner('old')['generation'], 2)
            storage.record_media_workflow_revision('wf', 3, epoch, manifest([key]))
            saved = storage.replace_media_owner_references(
                workflow_id='wf', owner_type='workflow-import', owner_id='old',
                operation_id='save', idempotency_key='save', expected_generation=2,
                document_revision=3, storage_epoch=epoch, asset_keys=[key])
            self.assertEqual(saved['status'], 'committed')

    def test_manual_soft_limit_does_not_evict(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            storage = StorageService(database_path=str(root / 'data.db'), assets_dir=str(root / 'assets'),
                                     temp_dir=str(root / 'temp'), exports_dir=str(root / 'exports'))
            snapshots = WorkflowSnapshots(storage)
            document = {'workflowId': 'w', 'nodes': [], 'connections': []}
            for index in range(51):
                snapshots.create('w', document, name=str(index))
            result = snapshots.list('w')
            self.assertTrue(result['manualLimitReached'])
            self.assertEqual(len(result['snapshots']), 51)
    def test_workflow_rename_and_deletion_follow_identity(self):
        from backend.services import workflow_service
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            storage = StorageService(database_path=str(root / 'data.db'), assets_dir=str(root / 'assets'),
                                     temp_dir=str(root / 'temp'), exports_dir=str(root / 'exports'))
            snapshots = WorkflowSnapshots(storage)
            graph = {'workflowId': 'stable-id', 'nodes': [], 'connections': []}
            with patch.object(workflow_service.config, 'WORKFLOWS_DIR', str(root / 'workflows')), \
                    patch('backend.services.workflow_snapshot_service.snapshots', snapshots):
                workflow_service.save_workflow('Original', json.dumps(graph).encode())
                snapshots.create('stable-id', graph)
                workflow_service.rename_workflow('Original', 'Renamed')
                self.assertEqual(len(snapshots.list('stable-id')['snapshots']), 1)
                workflow_service.delete_workflow('Renamed')
                self.assertEqual(snapshots.list('stable-id')['snapshots'], [])

    def test_hash_ignores_viewport_and_selection_but_tracks_content(self):
        graph = {'nodes': [{'id': 'n', 'type': 'Text', 'text': 'first'}], 'connections': []}
        same = {**graph, 'canvas': {'zoom': 3}, 'nodes': [{**graph['nodes'][0], 'selected': True}]}
        self.assertEqual(content_hash(graph), content_hash(same))
        self.assertNotEqual(content_hash(graph), content_hash({**graph, 'notes': [{'id': 'note', 'content': 'x'}]}))

    def test_safety_dedup_uses_target_and_latest(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            storage = StorageService(database_path=str(root / 'data.db'), assets_dir=str(root / 'assets'),
                                     temp_dir=str(root / 'temp'), exports_dir=str(root / 'exports'))
            snapshots = WorkflowSnapshots(storage)
            document = {'workflowId': 'w', 'nodes': [{'id': 'n', 'text': 'old'}], 'connections': []}
            old = snapshots.create('w', document)
            document['nodes'][0]['text'] = 'new'
            new = snapshots.create('w', document)
            document['nodes'][0]['text'] = 'old'
            self.assertIsNone(snapshots.create('w', document, kind='auto_safety', target_id=old['id']))
            self.assertIsNotNone(snapshots.create('w', document, kind='auto_safety', target_id=new['id']))
    def test_media_reference_survives_original_owner_removal(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            storage = StorageService(database_path=str(root / 'data.db'), assets_dir=str(root / 'assets'),
                                     temp_dir=str(root / 'temp'), exports_dir=str(root / 'exports'))
            asset = storage.put_media_asset(b'shared result', 'image/png', 'workflow-node', 'workflow:n')
            key = asset['asset_key']
            snapshots = WorkflowSnapshots(storage)
            entry = snapshots.create('workflow', {'workflowId': 'workflow', 'connections': [],
                'nodes': [{'id': 'n', 'type': 'ImageGenerate', 'mediaAssetKeys': [key], 'executionMode': 'freeze'}]})
            storage.remove_media_reference('workflow-node', 'workflow:n')
            storage.cleanup_unreferenced_media_assets()
            self.assertIsNotNone(storage.get_asset_info(key))
            self.assertIn('workflow-snapshot', storage.get_stats('workflow')['mediaReferenceDistribution'])
            self.assertNotIn('workflow-snapshot', storage.get_stats('unrelated')['mediaReferenceDistribution'])
            self.assertEqual(snapshots.get('workflow', entry['id'])['document']['nodes'][0]['executionMode'], 'freeze')
            storage.release_workflow_media_references('workflow')
            self.assertEqual(snapshots.list('workflow')['snapshots'], [])
            self.assertNotIn('workflow-snapshot', storage.get_stats()['mediaReferenceDistribution'])

    def test_named_snapshot_protects_media_and_deduplicates_safety(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            storage = StorageService(database_path=str(root / 'data.db'), assets_dir=str(root / 'assets'),
                                     temp_dir=str(root / 'temp'), exports_dir=str(root / 'exports'))
            snapshots = WorkflowSnapshots(storage)
            document = {'workflowId': 'workflow', 'nodes': [{'id': 'n', 'type': 'Text', 'text': 'hello'}],
                        'connections': [], 'promptAgent': {'messages': ['private']}}
            first = snapshots.create('workflow', document, name='First')
            document['canvas'] = {'x': 200, 'zoom': 2}
            self.assertIsNone(snapshots.create('workflow', document, kind='auto_safety'))
            document['nodes'][0]['text'] = 'changed'
            safety = snapshots.create('workflow', document, kind='auto_safety')
            self.assertNotEqual(first['id'], safety['id'])
            self.assertNotIn('promptAgent', snapshots.get('workflow', first['id'])['document'])
            self.assertEqual(snapshots.list('workflow', document)['snapshots'][1]['diff']['changed'], 1)
            snapshots.update('workflow', safety['id'], kind='manual')
            for index in range(7):
                document['nodes'][0]['text'] = str(index)
                snapshots.create('workflow', document, kind='auto_safety')
            self.assertEqual(len(snapshots.list('workflow')['snapshots']), 7)
            snapshots.delete('workflow', first['id'])
            self.assertEqual(len(snapshots.list('workflow')['snapshots']), 6)
            snapshots.clear('workflow')
            self.assertEqual(snapshots.list('workflow')['snapshots'], [])
