import tempfile
import unittest
from pathlib import Path

from backend.services.asset_kit_service import AssetKit
from backend.services.file_import import FileImports
from backend.services.storage_service import StorageService


class AssetKitTests(unittest.TestCase):
    def test_managed_asset_retained_until_collection_and_canvas_owners_release(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            storage = StorageService(database_path=str(root / 'storage.db'), assets_dir=str(root / 'assets'),
                                     temp_dir=str(root / 'temp'), exports_dir=str(root / 'exports'))
            imports = FileImports(root / 'references')
            kit = AssetKit(storage, imports)
            asset = storage.put_media_asset(b'shared result', 'image/png', 'workflow-node', 'source:n')
            key = asset['asset_key']
            entry = kit.add(asset_key=key, name='Result')['entry']
            self.assertTrue(kit.add(asset_key=key)['duplicate'])
            storage.remove_media_reference('workflow-node', 'source:n')
            storage.cleanup_unreferenced_media_assets()
            self.assertTrue(kit.list()[0]['available'])
            prepared = kit.prepare(entry['id'], 'target', 'n')
            self.assertEqual(key, prepared['assetKey'])
            storage.add_media_reference('workflow-node', 'target:n', key)
            kit.delete(entry['id'])
            self.assertIsNotNone(storage.get_asset_info(key))
            storage.remove_media_reference('workflow-node', 'target:n')
            storage.cleanup_unreferenced_media_assets()
            self.assertNotIn('asset-kit', storage.get_stats()['mediaReferenceDistribution'])

    def test_external_file_is_deduplicated_and_inserted_as_independent_reference(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            imports = FileImports(root / 'references')
            storage = StorageService(database_path=str(root / 'storage.db'), assets_dir=str(root / 'assets'),
                                     temp_dir=str(root / 'temp'), exports_dir=str(root / 'exports'))
            kit = AssetKit(storage, imports)
            original = root / 'sample.txt'
            original.write_text('first', encoding='utf-8')
            entry = kit.add(path=str(original), group='素材', tags=['参考'])['entry']
            self.assertTrue(kit.add(path=str(original), name='other')['duplicate'])
            self.assertEqual([entry['id']], [item['id'] for item in kit.list(query='参考')])
            reference = kit.prepare(entry['id'], 'workflow', 'node')['fileImport']
            original.write_text('changed', encoding='utf-8')
            self.assertEqual('changed', imports.read_text('workflow', 'node', reference['id']))
            moved = root / 'moved.txt'
            original.rename(moved)
            self.assertFalse(kit.list()[0]['available'])
            with self.assertRaises(ValueError):
                kit.prepare(entry['id'], 'workflow', 'other')
            kit.update(entry['id'], path=str(moved))
            self.assertTrue(kit.list()[0]['available'])
            kit.delete(entry['id'])
            self.assertEqual([], kit.list())
            with self.assertRaises(ValueError):
                imports.info('workflow', 'node', reference['id'])


if __name__ == '__main__':
    unittest.main()
