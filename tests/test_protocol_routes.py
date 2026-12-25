import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from backend import config
from backend.handler import ProxyHTTPRequestHandler
from backend.routes import protocol_routes


class ProtocolRoutesTests(unittest.TestCase):
    def setUp(self):
        root = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.object(config, 'DATA_DIR', root))
        self.current = Path(root) / 'protocol-overrides.json'
        self.backup = Path(root) / 'protocol-overrides.json.bak'
        self.original = {
            'openai': {'baseSchemaVersion': 1, 'baseRevision': 'baseline-42', 'revision': 2,
                       'config': {'parameters': {'prompt': {'futureParameterRule': {'scope': 'provider'}}},
                                  'variants': {'model-a': {'futureVariantRule': ['keep']}},
                                  'transportAdapter': {'adapterId': 'multipart', 'version': 1},
                                  'futureCapability': {'mode': 'preserve'}}},
            'google': {'revision': 8},
        }
        self.current.write_text(json.dumps(self.original), encoding='utf-8')
        self.backup.write_text('{"openai":{"revision":1}}', encoding='utf-8')
        self.before = self.files()

    def files(self):
        return {path.name: path.read_bytes() for path in self.current.parent.iterdir()}

    def test_legacy_overrides_keep_revision_transport_and_unknown_fields_read_only(self):
        handler = Mock(path='/api/protocol/overrides')
        with patch.object(protocol_routes, 'write_json') as write:
            self.assertTrue(protocol_routes.handle_get(handler))
            write.assert_called_once_with(handler, {'success': True, 'overrides': self.original})
        self.assertEqual(self.files(), self.before)

    def test_missing_or_damaged_overrides_are_never_replaced_from_backup(self):
        for source in ['{', 'null', '[]']:
            self.current.write_text(source, encoding='utf-8')
            before = self.files()
            self.assertEqual(protocol_routes.load_protocol_overrides(), {})
            self.assertEqual(self.files(), before)
        self.current.unlink()
        self.assertEqual(protocol_routes.load_protocol_overrides(), {})
        self.assertFalse(self.current.exists())
        self.assertEqual(self.files()[self.backup.name], self.before[self.backup.name])

    def test_no_protocol_discovery_or_module_service(self):
        for path in ['/api/protocol/list', '/api/protocol/module/custom.js']:
            self.assertFalse(protocol_routes.handle_get(Mock(path=path)))
        self.assertEqual(self.files(), self.before)

    def test_retired_writes_never_parse_input_rotate_backups_or_change_other_models(self):
        for method, suffix in [('POST', 'save'), ('POST', 'override/import'), ('POST', 'override/restore'),
                               ('DELETE', 'override/openai'), ('DELETE', 'override/custom')]:
            handler = Mock(path='/api/protocol/' + suffix, command=method)
            with patch('backend.handler.write_error') as reject, patch('backend.handler.should_log_path', return_value=True):
                getattr(ProxyHTTPRequestHandler, 'do_' + method)(handler)
                reject.assert_called_once_with(handler, 404, 'Not Found')
            handler.rfile.read.assert_not_called()
            self.assertEqual(self.files(), self.before)
