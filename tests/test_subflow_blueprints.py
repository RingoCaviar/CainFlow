import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from backend.services.storage_service import StorageService
from backend.services import subflow_blueprint_service as svc


class SubflowBlueprintServiceTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        root = Path(self._tmp.name)
        self.storage = StorageService(
            database_path=str(root / 'cache.db'),
            assets_dir=str(root / 'assets'),
            temp_dir=str(root / 'temp'),
            exports_dir=str(root / 'exports'),
        )
        self._patcher = patch.object(svc, 'get_storage_service', return_value=self.storage)
        self._patcher.start()

    def tearDown(self):
        self._patcher.stop()
        self._tmp.cleanup()

    def _sample_graph(self):
        return {
            'nodes': [
                {
                    'id': 'n1',
                    'type': 'ImageImport',
                    'customTitle': '底图',
                    'x': 0,
                    'y': 0,
                    'importMode': 'original',
                    'fileImport': {'id': '0123456789abcdef0123456789abcdef', 'name': 'photo.png', 'kind': 'image', 'mime': 'image/png', 'size': 42, 'absolutePath': 'C:\\secret\\photo.png'},
                    'mediaAssetKeys': ['media:abc'],
                    'executionMode': 'active',
                },
                {
                    'id': 'n2',
                    'type': 'ImageGenerate',
                    'customTitle': '出图',
                    'x': 300,
                    'y': 0,
                    'prompt': '高质感产品图',
                    'apiConfigId': 'm1',
                    'providerId': 'p1',
                    'apikey': 'sk-should-strip',
                    'images': ['data:image/png;base64,AAAA'],
                    'executionMode': 'freeze',
                },
            ],
            'connections': [
                {'id': 'c1', 'from': {'nodeId': 'n1', 'port': 'image'}, 'to': {'nodeId': 'n2', 'port': 'referenceImages'}, 'type': 'image', 'order': 0},
                {'id': 'c_ext', 'from': {'nodeId': 'missing_ext', 'port': 'text'}, 'to': {'nodeId': 'n2', 'port': 'prompt'}, 'type': 'text'},
            ],
            'groups': [
                {'id': 'g1', 'title': '主流程', 'color': 'teal', 'x': -20, 'y': -40, 'width': 640, 'height': 300, 'collapsed': True, 'nodeIds': ['n1', 'n2'], 'noteIds': ['nt1']},
            ],
            'notes': [
                {'id': 'nt1', 'title': '说明', 'content': '备注内容', 'color': 'amber', 'x': 20, 'y': 200, 'width': 220, 'height': 120, 'shareWithAgent': True},
            ],
        }

    def test_long_note_round_trip(self):
        graph = self._sample_graph()
        note = graph['notes'][0]
        note.update(title='标题' * 80, content='正文' * 11000)
        created = svc.create_blueprint({'name': '长便签', 'graph': graph})
        restored = svc.get_blueprint(created['id'])['graph']['notes'][0]
        self.assertEqual(restored['title'], note['title'])
        self.assertEqual(restored['content'], note['content'])

    def test_crud_sanitization_summary_and_filtering(self):
        created = svc.create_blueprint({
            'name': '电商精修链',
            'description': '通用扩图与精修',
            'tags': ['电商', '精修', '电商'],
            'graph': self._sample_graph(),
        })
        self.assertTrue(created['id'].startswith('bp_'))
        self.assertEqual(created['tags'], ['电商', '精修'])
        self.assertEqual(created['summary']['nodeCount'], 2)
        self.assertEqual(created['summary']['connectionCount'], 1)
        self.assertTrue(created['summary']['hasGroup'])
        self.assertTrue(created['summary']['hasNotes'])
        self.assertTrue(created['summary']['hasUnboundFileImports'])

        raw_json = json.dumps(created, ensure_ascii=False)
        self.assertNotIn('sk-should-strip', raw_json)
        self.assertNotIn('data:image/', raw_json)
        self.assertNotIn('media:abc', raw_json)
        self.assertNotIn('C:\\\\secret', raw_json)
        self.assertNotIn('0123456789abcdef0123456789abcdef', raw_json)

        gen = next(n for n in created['graph']['nodes'] if n['type'] == 'ImageGenerate')
        self.assertEqual(gen['executionMode'], 'active')

        listed = svc.list_blueprints(query='精修', tag='电商')
        self.assertEqual(listed['total'], 1)
        self.assertEqual(listed['blueprints'][0]['id'], created['id'])
        self.assertNotIn('graph', listed['blueprints'][0])

        fetched = svc.get_blueprint(created['id'])
        self.assertEqual(fetched['id'], created['id'])
        self.assertEqual(len(fetched['graph']['nodes']), 2)

        updated = svc.update_blueprint(created['id'], {'name': '电商精修链 v2', 'description': '更新描述', 'tags': ['精修']})
        self.assertEqual(updated['name'], '电商精修链 v2')
        self.assertEqual(updated['description'], '更新描述')

        # kind='file' is preserved for original file-import placeholders and lastResponse is stripped
        file_bp = svc.create_blueprint({
            'name': '通用文件链',
            'graph': {
                'nodes': [
                    {'id': 'f1', 'type': 'ImageImport', 'importMode': 'original', 'fileImport': {'name': 'doc.pdf', 'kind': 'file', 'mime': 'application/pdf', 'size': 99}},
                    {'id': 'c1', 'type': 'TextChat', 'prompt': '总结', 'lastResponse': 'OLD_RUNTIME_RESPONSE'},
                ],
                'connections': [],
                'groups': [],
                'notes': [],
            },
        })
        self.assertEqual(file_bp['graph']['nodes'][0]['fileImport']['kind'], 'file')
        self.assertNotIn('lastResponse', file_bp['graph']['nodes'][1])

        deleted = svc.delete_blueprint(created['id'])
        self.assertTrue(deleted['deleted'])
        self.assertIsNone(svc.get_blueprint(created['id']))

    def test_versioned_export_and_safe_merge_import(self):
        bp = svc.create_blueprint({'name': '多视角链', 'description': '原版', 'tags': ['视角'], 'graph': self._sample_graph()})
        bundle = svc.export_blueprints([bp['id']])
        self.assertEqual(bundle['format'], 'cainflow-subflow-blueprints')
        self.assertEqual(bundle['version'], 1)
        self.assertEqual(len(bundle['blueprints']), 1)

        imported = svc.import_blueprints(bundle)
        self.assertEqual(len(imported['added']), 1)
        self.assertEqual(imported['idRemappedCount'], 1)
        self.assertEqual(imported['renamedCount'], 1)
        self.assertEqual(imported['added'][0]['name'], '多视角链 (导入)')
        self.assertNotEqual(imported['added'][0]['id'], bp['id'])

        # Original remains completely untouched
        original = svc.get_blueprint(bp['id'])
        self.assertEqual(original['name'], '多视角链')
        self.assertEqual(svc.list_blueprints()['total'], 2)

        # Reject invalid format/version
        with self.assertRaises(svc.SubflowBlueprintError):
            svc.import_blueprints({'format': 'wrong', 'version': 1, 'blueprints': []})


if __name__ == '__main__':
    unittest.main()
