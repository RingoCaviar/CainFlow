import json
import ssl
import time
from urllib.parse import parse_qs, urljoin, urlparse

from backend.services.download_service import classify_download_error, stream_remote_download
from backend.services.http_helpers import read_json_body, write_error, write_json, write_bytes
from backend.services.search_image_service import read_search_image
from backend.services.media_recovery_service import recover_image_from_response_text
from backend.services.public_media import MediaAddressBlocked, MediaDnsError, open_public_media
from backend.services.log_service import finalize_request_log, set_response_data


def _video_result(handler):
    # The URL itself grants access. Keep it out of request logs and error bodies.
    handler.close_connection = True
    started = False
    size = 0
    try:
        if handler.headers.get('Sec-Fetch-Site', 'same-origin') != 'same-origin':
            return write_error(handler, 403, '仅限本机应用下载视频')
        length = int(handler.headers.get('content-length', 0))
        if not 0 < length <= 16384 or handler.headers.get('content-type', '').split(';')[0] != 'application/json':
            return write_error(handler, 400, '无效的视频下载请求')
        url = json.loads(handler.rfile.read(length))['url']
        deadline = time.monotonic() + 300
        for hop in range(4):
            if not isinstance(url, str) or not url.startswith('https://'):
                return write_error(handler, 400, '无效的视频地址')
            connection, response = open_public_media(url, deadline - time.monotonic(),
                accept='video/*,application/octet-stream', agent='CainFlow-VideoReader', video_result=True)
            try:
                if response.status in (301, 302, 303, 307, 308) and hop < 3 and response.getheader('Location'):
                    url = urljoin(url, response.getheader('Location'))
                    continue
                if response.status != 200:
                    status = response.status if 400 <= response.status < 600 else 502
                    return write_error(handler, status, '视频下载失败')
                expected = response.getheader('Content-Length')
                expected = int(expected) if expected is not None else None
                # Only a complete upstream read terminates the chunked response.
                # A premature close must reject blob() instead of publishing a partial file.
                started = True
                handler.send_response(200)
                handler.send_header('Content-Type', 'application/octet-stream')
                handler.send_header('Transfer-Encoding', 'chunked')
                handler.send_header('Cache-Control', 'no-store')
                handler.send_header('X-Content-Type-Options', 'nosniff')
                handler.send_header('Connection', 'close')
                handler.end_headers()
                while True:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise TimeoutError()
                    if connection.sock:
                        connection.sock.settimeout(remaining)
                    chunk = response.read1(65536)
                    if not chunk:
                        break
                    size += len(chunk)
                    handler.wfile.write(b'%X\r\n' % len(chunk) + chunk + b'\r\n')
                if expected is not None and size != expected:
                    raise EOFError()
                handler.wfile.write(b'0\r\n\r\n')
                set_response_data(handler, status=200, total_bytes=size)
                return
            finally:
                response.close()
                connection.close()
    except Exception as error:
        if not started:
            if isinstance(error, MediaAddressBlocked):
                code, status = 'address_blocked', 422
            elif isinstance(error, MediaDnsError):
                code, status = 'dns_failed', 502
            elif isinstance(error, ssl.SSLCertVerificationError):
                code, status = 'certificate_failed', 502
            elif isinstance(error, TimeoutError):
                code, status = 'timeout', 504
            else:
                code, status = 'read_failed', 502
            return write_json(handler, {'success': False, 'code': code}, status=status)
        set_response_data(handler, status=502, total_bytes=size, partial=True)
    finally:
        if started:
            finalize_request_log(handler)


def handle_get(handler):
    parsed = urlparse(handler.path)
    if parsed.path != '/api/media/download':
        return False

    query = parse_qs(parsed.query or '', keep_blank_values=True)
    target_url = str((query.get('url') or [''])[0]).strip()
    filename = str((query.get('filename') or [''])[0]).strip()

    try:
        stream_remote_download(handler, target_url, filename=filename)
    except Exception as error:
        status, message = classify_download_error(error)
        write_error(handler, status, message, error)
    return True


def handle_post(handler):
    parsed = urlparse(handler.path)
    if parsed.path == '/api/media/video-result':
        _video_result(handler)
        return True
    if parsed.path == '/api/media/search-image':
        try:
            if int(handler.headers.get('content-length', 0)) > 16384:
                raise ValueError('图片地址请求过大')
            payload = read_json_body(handler)
            data, mime = read_search_image(payload.get('url'))
            write_bytes(handler, data, content_type=mime, headers={'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'})
        except Exception as error:
            write_error(handler, 422, str(error))
        return True
    if parsed.path == '/api/media/recover-image':
        try:
            payload = read_json_body(handler)
        except Exception as error:
            write_error(handler, 400, 'Invalid JSON body', error)
            return True

        result = recover_image_from_response_text(
            text=str((payload or {}).get('body') or ''),
            content_type=str((payload or {}).get('contentType') or ''),
        )
        status = 200 if result.get('success') else 422
        write_json(handler, result, status=status)
        return True

    if parsed.path != '/api/media/download':
        return False

    try:
        payload = read_json_body(handler)
    except Exception as error:
        write_error(handler, 400, 'Invalid JSON body', error)
        return True

    target_url = str((payload or {}).get('url') or '').strip()
    filename = str((payload or {}).get('filename') or '').strip()

    try:
        stream_remote_download(handler, target_url, filename=filename)
    except Exception as error:
        status, message = classify_download_error(error)
        write_error(handler, status, message, error)
    return True


def handle_delete(handler):
    return False
