import io
import json
import socket
import ssl
import struct
import unittest
import zlib
from unittest.mock import patch, MagicMock

from backend.services import public_media, search_image_service as service
from backend.routes import media_routes


def png(width=1, height=1):
    def chunk(kind, data):
        return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data))
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', width, height, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(b'\x00\xff\x00\x00')) + chunk(b'IEND', b'')


def upstream(data, status=200, **headers):
    response = MagicMock(status=status)
    response.getheader.side_effect = lambda key: headers.get(key)
    response.read1.side_effect = io.BytesIO(data).read1
    connection = MagicMock()
    return connection, response


class VideoResultTests(unittest.TestCase):
    def test_local_video_errors_are_distinguishable_without_exposing_the_signed_url(self):
        url = 'https://video.example.com/movie?signature=fixture'
        for failure, status, code in [
            (public_media.MediaAddressBlocked, 422, 'address_blocked'),
            (public_media.MediaDnsError, 502, 'dns_failed'),
            (ssl.SSLCertVerificationError, 502, 'certificate_failed'),
            (TimeoutError, 504, 'timeout'),
            (OSError, 502, 'read_failed'),
        ]:
            with self.subTest(code=code), patch.object(media_routes, 'write_json') as write:
                handler, _, _ = self.request(url, failure(url))
                write.assert_called_once_with(handler, {'success': False, 'code': code}, status=status)

    def test_synthetic_dns_requires_independent_confirmation_and_https_video_domain(self):
        def addresses(*ips):
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, '', (ip, 443)) for ip in ips]
        fake = addresses('198.18.0.13')
        other = addresses('198.18.0.14')
        for url, video, first, probe in [
            ('https://cdn.example.com/v', True, fake, socket.gaierror()),
            ('https://cdn.example.com/v', True, fake, fake),
            ('https://cdn.example.com/v', True, fake, addresses('93.184.216.34')),
            ('https://cdn.example.com/v', True, fake + addresses('10.1.1.1'), other),
            ('https://cdn.example.com/v', True, addresses('127.0.0.1'), other),
            ('https://198.18.0.13/v', True, fake, other),
            ('https://printer.local/v', True, fake, other),
            ('https://cdn.example.com:8443/v', True, fake, other),
            ('http://cdn.example.com/v', True, fake, other),
            ('https://cdn.example.com/v', False, fake, other),
        ]:
            with self.subTest(url=url, video=video), \
                 patch.object(public_media.socket, 'getaddrinfo', side_effect=[first, probe]), \
                 self.assertRaises(public_media.MediaAddressBlocked):
                public_media.resolve_public_url(url, video_result=video)

    def test_https_video_through_fake_ip_dns_keeps_host_and_pins_tls_connection(self):
        url = 'https://video.example.com/file?signature=fixture'
        payload = json.dumps({'url': url}).encode()
        handler = MagicMock(path='/api/media/video-result', rfile=io.BytesIO(payload), wfile=io.BytesIO(),
                            headers={'content-type': 'application/json', 'content-length': str(len(payload))})
        def dns(host, *args):
            ip = '198.18.1.10' if host == 'video.example.com' else '198.18.1.11'
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, '', (ip, 443))]
        _, response = upstream(b'video')
        with patch.dict(public_media.state.ACTIVE_PROXY, {'enabled': False}), \
             patch.object(public_media.socket, 'getaddrinfo', side_effect=dns), \
             patch.object(public_media.socket, 'create_connection') as connect, \
             patch.object(public_media.ssl, 'create_default_context') as context, \
             patch.object(public_media._TlsConnection, 'getresponse', return_value=response), \
             patch.object(media_routes, 'set_response_data'), patch.object(media_routes, 'finalize_request_log'):
            self.assertTrue(media_routes.handle_post(handler))
        handler.send_response.assert_called_once_with(200)
        self.assertEqual(connect.call_args.args[0], ('198.18.1.10', 443))
        self.assertEqual(context.return_value.wrap_socket.call_args.kwargs['server_hostname'], 'video.example.com')
        self.assertEqual(handler.wfile.getvalue(), b'5\r\nvideo\r\n0\r\n\r\n')

    def request(self, url, *replies):
        payload = json.dumps({'url': url}).encode()
        handler = MagicMock(path='/api/media/video-result', rfile=io.BytesIO(payload), wfile=io.BytesIO(),
                            headers={'content-type': 'application/json', 'content-length': str(len(payload))})
        with patch.object(media_routes, 'open_public_media', side_effect=replies) as opened, \
             patch.object(media_routes, 'read_json_body', side_effect=AssertionError('logs signed URLs')), \
             patch.object(media_routes, 'set_response_data'), patch.object(media_routes, 'finalize_request_log'), \
             patch.object(media_routes, 'write_error') as error:
            self.assertTrue(media_routes.handle_post(handler))
            return handler, opened, error

    def test_public_video_without_cors_preserves_bytes_and_checks_each_hop(self):
        video = b'\x1a\x45\xdf\xa3' + b'v' * 100
        first = upstream(b'', status=302, Location='https://files.test/movie')
        second = upstream(video, **{'Content-Length': str(len(video))})
        handler, opened, error = self.request('https://cdn.test/video', first, second)
        error.assert_not_called()
        self.assertEqual([c.args[0] for c in opened.call_args_list], ['https://cdn.test/video', 'https://files.test/movie'])
        handler.send_response.assert_called_once_with(200)
        self.assertEqual(handler.wfile.getvalue(), b'68\r\n' + video + b'\r\n0\r\n\r\n')
        for connection, response in [first, second]:
            connection.close.assert_called_once()
            response.close.assert_called_once()

    def test_expired_truncated_and_insecure_video_results(self):
        url = 'https://cdn.test/file?signature=fixture'
        _, _, error = self.request(url, upstream(b'', status=410))
        self.assertEqual(error.call_args.args[1], 410)
        self.assertNotIn('signature', str(error.call_args))
        handler, _, _ = self.request(url, upstream(b'cut', **{'Content-Length': '99'}))
        self.assertFalse(handler.wfile.getvalue().endswith(b'0\r\n\r\n'))
        _, opened, error = self.request(url, upstream(b'', status=302, Location='http://cdn.test/file'))
        self.assertEqual(opened.call_count, 1)
        self.assertEqual(error.call_args.args[1], 400)


class SearchImageTests(unittest.TestCase):
    def test_public_address_validation_and_credentials(self):
        for url in ('file:///x', 'http://u:p@example.com/x', 'http://@example.com/x', 'http://example.com/\nheader', 'https://'):
            with self.assertRaises(ValueError):
                public_media.resolve_public_url(url)
        for ips in [('127.0.0.1',), ('10.0.0.1',), ('169.254.169.254',), ('::1',), ('fc00::1',), ('ff02::1',), ('224.0.0.1',), ('::ffff:127.0.0.1',), ('93.184.216.34', '192.168.0.1')]:
            addresses = [(socket.AF_INET, socket.SOCK_STREAM, 6, '', (ip, 443)) for ip in ips]
            with patch.object(public_media.socket, 'getaddrinfo', return_value=addresses), self.assertRaisesRegex(ValueError, '不允许'):
                public_media.resolve_public_url('https://image.test/a.png')
        with patch.object(public_media.socket, 'getaddrinfo', return_value=[(2, 1, 6, '', ('93.184.216.34', 443))]):
            parsed, port, ip = public_media.resolve_public_url('https://image.test/a.png')
            self.assertEqual((parsed.hostname, port, ip), ('image.test', 443, '93.184.216.34'))

    def test_validated_ip_is_pinned_to_connection_without_ambient_credentials(self):
        with patch.object(public_media, 'resolve_public_url', return_value=(public_media.urlsplit('https://image.test/a.png'), 443, '93.184.216.34')), \
             patch.dict(public_media.state.ACTIVE_PROXY, {'enabled': False}), \
             patch.object(public_media._TlsConnection, 'request') as request, \
             patch.object(public_media._TlsConnection, 'getresponse', return_value='response'), \
             patch.object(public_media.socket, 'create_connection') as connect:
            connection, _ = service.open_public_image('https://image.test/a.png', 10)
            connection._create_connection(('image.test', 443), 10)
            self.assertEqual(connect.call_args.args[0], ('93.184.216.34', 443))
            headers = request.call_args.kwargs['headers']
            self.assertEqual(headers['Host'], 'image.test')
            self.assertNotIn('Authorization', headers)
            self.assertNotIn('Cookie', headers)
            self.assertEqual(connection.target_hostname, 'image.test')

    def test_redirects_are_revalidated_and_bounded(self):
        first = upstream(b'', status=302, Location='http://127.0.0.1/private')
        calls = []
        def open_image(url, timeout):
            calls.append(url)
            if len(calls) == 1:
                return first
            public_media.resolve_public_url(url)
        with self.assertRaises(ValueError):
            service.read_search_image('https://public.test/image', open_image=open_image)
        self.assertEqual(calls, ['https://public.test/image', 'http://127.0.0.1/private'])
        first[0].close.assert_called()
        count = 0
        def loop(url, timeout):
            nonlocal count
            count += 1
            return upstream(b'', status=301, Location='/same')
        with self.assertRaisesRegex(ValueError, '重定向'):
            service.read_search_image('https://public.test/image', open_image=loop)
        self.assertEqual(count, 4)

    def test_proxy_tunnels_only_to_validated_ip_and_never_adds_credentials(self):
        with patch.object(public_media, 'resolve_public_url', return_value=(public_media.urlsplit('http://image.test/p.png'), 80, '93.184.216.34')), \
             patch.dict(public_media.state.ACTIVE_PROXY, {'enabled': True, 'ip': '127.0.0.1', 'port': 7890, 'apikey': 'must-not-forward'}), \
             patch.object(public_media.http.client.HTTPConnection, 'request') as request, \
             patch.object(public_media.http.client.HTTPConnection, 'getresponse', return_value='response'):
            connection, _ = service.open_public_image('http://image.test/p.png', 10)
            self.assertEqual((connection.host, connection.port), ('127.0.0.1', 7890))
            self.assertEqual((connection._tunnel_host, connection._tunnel_port), ('93.184.216.34', 80))
            self.assertNotIn('Authorization', request.call_args.kwargs['headers'])
            self.assertNotIn('Authorization', connection._tunnel_headers)
            self.assertNotIn('Proxy-Authorization', connection._tunnel_headers)
            self.assertNotIn('Cookie', connection._tunnel_headers)

    def test_png_body_validation_size_type_and_pixel_limits(self):
        self.assertEqual(service.validate_image_bytes(png()), 'image/png')
        for data in (b'<html>not an image</html>', png()[:-5], png(100000, 100000), png()[:25] + b'BROKEN' + png()[31:]):
            with self.assertRaises(ValueError):
                service.validate_image_bytes(data)
        cases = [
            upstream(png(), **{'Content-Length': str(service.MAX_IMAGE_BYTES + 1)}),
            upstream(png(), **{'Content-Type': 'text/html'}),
            upstream(b'fake png', **{'Content-Type': 'image/png'}),
            upstream(png(), status=404)
        ]
        for connection, response in cases:
            with self.assertRaises(ValueError):
                service.read_search_image('https://image.test/a', open_image=lambda *args: (connection, response))
            response.close.assert_called()
        connection, response = upstream(png(), **{'Content-Type': 'image/png'})
        self.assertEqual(service.read_search_image('https://image.test/a', open_image=lambda *args: (connection, response)), (png(), 'image/png'))

    def test_stream_limit_applies_without_content_length_and_deadline_is_checked(self):
        with patch.object(service, 'MAX_IMAGE_BYTES', 32), self.assertRaisesRegex(ValueError, '20 MiB'):
            service.read_search_image('https://image.test/a', open_image=lambda *args: upstream(png()))
        with patch.object(service.time, 'monotonic', side_effect=[0, 21]), self.assertRaises(TimeoutError):
            service.read_search_image('https://image.test/a', open_image=lambda *args: self.fail('expired'))

    def test_route_returns_only_validated_image_bytes_and_safe_errors(self):
        handler = MagicMock(path='/api/media/search-image', headers={'content-length': '0'})
        with patch.object(media_routes, 'read_json_body', return_value={'url': 'https://image.test/a'}), \
             patch.object(media_routes, 'read_search_image', return_value=(png(), 'image/png')), \
             patch.object(media_routes, 'write_bytes') as write:
            self.assertTrue(media_routes.handle_post(handler))
            self.assertEqual(write.call_args.kwargs['content_type'], 'image/png')
            self.assertEqual(write.call_args.kwargs['headers']['X-Content-Type-Options'], 'nosniff')
        with patch.object(media_routes, 'read_json_body', return_value={'url': 'http://127.0.0.1/'}), \
             patch.object(media_routes, 'read_search_image', side_effect=ValueError('blocked')), \
             patch.object(media_routes, 'write_error') as write:
            media_routes.handle_post(handler)
            self.assertEqual(write.call_args.args[1:3], (422, 'blocked'))


if __name__ == '__main__':
    unittest.main()
