import tempfile
import unittest
from pathlib import Path

from backend.services.storage_service import StorageService
from backend.services.workflow_snapshot_service import WorkflowSnapshots


class WorkflowSnapshotTests(unittest.TestCase):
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
            self.assertEqual(snapshots.get('workflow', entry['id'])['document']['nodes'][0]['executionMode'], 'freeze')
            storage.release_workflow_media_references('workflow')
            self.assertEqual(snapshots.list('workflow')['snapshots'], [])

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
