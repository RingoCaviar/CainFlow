import os
import tempfile
import unittest

from backend.config import clear_server_port, publish_server_port
from backend.services.canvas_mcp_app_data import _history_pin, load_local_image
from backend.services.canvas_mcp_bridge import CanvasMcpError


LONG_VERSION = '12345678901234567890:-12345678901234567890:' + ('ab' * 32)


class HistoryVersionTests(unittest.TestCase):
    def test_accepts_the_size_mtime_digest_form(self):
        self.assertLessEqual(len(LONG_VERSION), 128)
        self.assertGreater(len(LONG_VERSION), 41)
        self.assertEqual(_history_pin({'id': 7, 'fileVersion': LONG_VERSION})[1], LONG_VERSION)

    def test_rejects_a_truncated_digest(self):
        with self.assertRaises(CanvasMcpError):
            _history_pin({'id': 7, 'fileVersion': LONG_VERSION[:-1]})


class LocalImageTests(unittest.TestCase):
    def test_reads_a_png_and_rejects_other_bytes(self):
        with tempfile.TemporaryDirectory() as directory:
            image = os.path.join(directory, 'page.png')
            with open(image, 'wb') as handle:
                handle.write(b'\x89PNG\r\n\x1a\nrest')
            mime, body, name = load_local_image(image)
            self.assertEqual((mime, name), ('image/png', 'page'))
            self.assertTrue(body.startswith(b'\x89PNG'))
            text = os.path.join(directory, 'notes.txt')
            with open(text, 'wb') as handle:
                handle.write(b'not an image')
            with self.assertRaises(CanvasMcpError):
                load_local_image(text)


class ServerPortTests(unittest.TestCase):
    def test_publishes_and_clears_the_bound_port(self):
        with tempfile.TemporaryDirectory() as directory:
            publish_server_port(8767, directory)
            path = os.path.join(directory, 'server-port.txt')
            with open(path, encoding='ascii') as handle:
                self.assertEqual(handle.read(), '8767')
            clear_server_port(directory)
            self.assertFalse(os.path.exists(path))


if __name__ == '__main__':
    unittest.main()
