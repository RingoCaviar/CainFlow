import json
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from backend.routes import update_routes
from backend.services.media_recovery_service import recover_image_from_response_text
from backend.state import is_noise_request


class ImageRecoveryTests(unittest.TestCase):
    def test_nested_and_truncated_responses_preserve_image_data(self):
        for prefix, mime in [('iVBORw0KGgo', 'image/png'), ('/9j/', 'image/jpeg'), ('UklGR', 'image/webp')]:
            data = prefix + 'A' * (160 - len(prefix))
            raw = json.dumps({'results': [{'b64_json': data}]})
            for text in (raw, raw[:-3], f'data:{mime};base64,{data}'):
                with self.subTest(mime=mime, length=len(text)):
                    result = recover_image_from_response_text(text, 'application/json')
                    self.assertTrue(result['success'])
                    self.assertEqual(result['image']['dataUrl'], f'data:{mime};base64,{data}')

    def test_empty_and_invalid_responses_have_no_image(self):
        for text, reason in [('', 'empty_response'), ('{"b64_json":"invalid"}', 'no_image_data_found')]:
            result = recover_image_from_response_text(text)
            self.assertFalse(result['success'])
            self.assertEqual(result['error'], reason)
            self.assertNotIn('image', result)


class RouteTests(unittest.TestCase):
    def test_only_path_affects_noise_filter(self):
        self.assertTrue(is_noise_request('/favicon.ico?v=1'))
        self.assertFalse(is_noise_request('/api/media/download?url=theme/default'))

    def test_cancel_status_tracks_job_existence(self):
        handler = SimpleNamespace(path='/api/update/cancel')
        for success, status in [(True, 200), (False, 404)]:
            result = {'success': success}
            with patch.object(update_routes, 'read_json_body', return_value={'jobId': ' job '}), \
                    patch.object(update_routes, 'cancel_update_download', return_value=result) as cancel, \
                    patch.object(update_routes, 'write_json') as respond:
                self.assertTrue(update_routes.handle_post(handler))
                cancel.assert_called_once_with('job')
                respond.assert_called_once_with(handler, result, status=status)
