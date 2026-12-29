import errno
import ipaddress
import sqlite3
import json
import re
from functools import partial

from backend.services.media_library import MediaLibrary
from urllib.parse import parse_qs, unquote, urlparse

from backend import config, desktop_security
from backend.services.file_import import FileImportError, file_imports, verified_stream_range
from backend.services import http_helpers
from backend.services.http_helpers import write_bytes, write_error
from backend.services.storage_service import DOCUMENT_NAMES, StorageDocumentConflict, StorageError, storage_service
from backend.services.legacy_model_access import public_session
from backend.services.svg_image import is_svg_mime


# Polling saves and metadata reads share HTTP/1.1 connections. File responses
# and errors retain the default close policy.
read_request_body = partial(http_helpers.read_request_body, require_complete=True)
read_json_body = partial(http_helpers.read_json_body, require_complete=True)
write_json = partial(http_helpers.write_json, keep_alive=True)


def _document_name(path):
    prefix = '/api/storage/documents/'
    return unquote(path[len(prefix):]) if path.startswith(prefix) else ''


def _asset_key(path):
    prefix = '/api/storage/assets/'
    return unquote(path[len(prefix):]) if path.startswith(prefix) else ''


def is_asset_download_path(raw_path):
    return urlparse(raw_path).path.startswith('/api/storage/assets/')


def _is_authorized_local_request(handler):
    try:
        if not ipaddress.ip_address(handler.client_address[0]).is_loopback:
            return False
    except (ValueError, TypeError, IndexError):
        return False
    origin = str(handler.headers.get('Origin') or '').strip()
    if not origin:
        return True
    parsed = urlparse(origin)
    return parsed.scheme == 'http' and parsed.hostname in {'127.0.0.1', 'localhost', '::1'} and parsed.port == config.PORT


def _authorize_storage_path(handler, path):
    if not path.startswith('/api/storage/'):
        return True
    if _is_authorized_local_request(handler):
        return True
    write_error(handler, 403, 'Storage API is available only to the local CainFlow origin')
    return False


def _image_headers(mime):
    if not is_svg_mime(mime):
        return {}
    return {
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'",
    }


def _byte_range(handler, size):
    """Resolve a single media range, including open-ended and suffix requests."""
    header = handler.headers.get('Range')
    if not header:
        return 0, size - 1, 200
    match = re.fullmatch(r'bytes=(\d{0,20})-(\d{0,20})', header)
    if match and size and (match[1] or match[2]):
        first = int(match[1]) if match[1] else max(0, size - int(match[2]))
        last = min(size - 1, int(match[2])) if match[1] and match[2] else size - 1
        if first <= last:
            return first, last, 206
    write_bytes(handler, b'', status=416, headers={'Content-Range': f'bytes */{size}', 'Cache-Control': 'no-store'})
    return None


def _write_asset(handler, path, *, read_body=True):
    result = storage_service.get_asset(_asset_key(path), read_body=read_body)
    if not result:
        write_error(handler, 404, 'Asset not found')
        return
    info, body = result
    headers = {'X-CainFlow-Asset-Size': str(info['size_bytes']), **_image_headers(info['mime_type'])}
    status = 200
    if info['mime_type'].startswith('video/'):
        headers['Accept-Ranges'] = 'bytes'
        if read_body:
            requested = _byte_range(handler, len(body))
            if requested is None:
                return
            first, last, status = requested
            if status == 206:
                headers['Content-Range'] = f'bytes {first}-{last}/{len(body)}'
                body = body[first:last + 1]
    if read_body:
        headers['Cache-Control'] = 'private, max-age=31536000, immutable'
    else:
        headers.update({'Cache-Control': 'no-store', 'Content-Length': str(info['size_bytes'])})
    write_bytes(handler, body, status=status, content_type=info['mime_type'], headers=headers)


def handle_asset_head(handler):
    path = urlparse(handler.path).path
    if _authorize_storage_path(handler, path):
        _write_asset(handler, path, read_body=False)


def _write_original_file(handler, scope, version):
    block_digests = bytearray()
    with file_imports().open_content(*scope, version=version, block_digests=block_digests) as (source, info):
        size = info['size']
        requested = _byte_range(handler, size)
        if requested is None:
            return
        first, last, status = requested
        handler.send_response(status)
        handler.send_header('Content-Type', info['mime'] if info['kind'] in ('image', 'video', 'audio') else 'application/octet-stream')
        handler.send_header('Content-Length', str(last - first + 1))
        handler.send_header('Accept-Ranges', 'bytes')
        handler.send_header('Cache-Control', 'no-store')
        handler.send_header('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'")
        handler.send_header('X-Content-Type-Options', 'nosniff')
        handler.send_header('Connection', 'close')
        if status == 206:
            handler.send_header('Content-Range', f'bytes {first}-{last}/{size}')
        handler.end_headers()
        handler.close_connection = True
        try:
            for chunk in verified_stream_range(source, block_digests, first, last, size):
                handler.wfile.write(chunk)
        except OSError:
            pass


def handle_get(handler):
    parsed = urlparse(handler.path)
    path = parsed.path
    if not _authorize_storage_path(handler, path):
        return True
    if path in ('/api/storage/file-imports/text', '/api/storage/file-imports/info', '/api/storage/file-imports/content'):
        query = parse_qs(parsed.query)
        scope = [(query.get(key) or [''])[0] for key in ('workflowId', 'nodeId', 'referenceId')]
        from backend.services.asset_kit_service import is_managed_file_reference
        if (not desktop_security.is_api_request_authorized(handler) or
                (not desktop_security.is_desktop_session_enabled() and not is_managed_file_reference(*scope))):
            write_error(handler, 403, '文件导入需要 CainFlow 桌面会话。')
            return True
        version = (query.get('v') or [None])[0]
        try:
            if path.endswith('/content'):
                _write_original_file(handler, scope, version)
                return True
            result = (file_imports().info(*scope, version=version) if path.endswith('/info') else
                      {'text': file_imports().read_value(*scope, 'text', version)})
        except FileImportError as error:
            write_json(handler, {'error': str(error), 'code': error.code}, status=409 if error.code == 'changed' else 404,
                       headers={'Cache-Control': 'no-store'})
            return True
        write_json(handler, result, headers={'Cache-Control': 'no-store'})
        return True
    if path == '/api/storage/library' or path.startswith('/api/storage/library/'):
        query = parse_qs(parsed.query)
        image_only = path == '/api/storage/library' and query.get('imagesOnly') == ['1']
        try:
            library = MediaLibrary(storage_service)
            version = (query.get('v') or [None])[0]
            if path == '/api/storage/library':
                migration_errors = library.migrate_legacy()
                limit = max(0, int((query.get('limit') or ['0'])[0]))
                offset = max(0, int((query.get('offset') or ['0'])[0]))
                thumbnail_urls = query.get('thumbnailUrls') == ['1']
                filter_id = int(query['id'][0]) if 'id' in query else None
                if filter_id is not None and not 0 < abs(filter_id) <= 2**53 - 1:
                    raise ValueError('历史图片 ID 无效')
                write_json(handler, {**library.list_page(limit, thumbnail_urls, offset=offset,
                    image_only=image_only, filter_id=filter_id), 'migrationErrors': migration_errors})
            elif path.endswith(('/file', '/thumbnail')):
                identifier = int(path.split('/')[-2])
                media = library.read_thumbnail(identifier, version) if path.endswith('/thumbnail') \
                    else library.read(identifier, handler.headers.get('X-Media-Version') or version)
                if not media:
                    write_error(handler, 404, '文件不存在，请刷新历史')
                else:
                    write_bytes(handler, media[1], content_type=media[0],
                                headers={'Cache-Control': 'no-store', **_image_headers(media[0])})
            else:
                item = library.get(int(path.rsplit('/', 1)[-1]), verify=bool(handler.headers.get('X-Media-Version')))
                write_json(handler, {'item': item}, status=200 if item else 404)
        except (OSError, ValueError, StorageError) as error:
            message = '读取历史图片失败，请检查 CainFlow 的保存目录' if image_only and isinstance(error, OSError) else str(error)
            write_error(handler, 400, message)
        return True
    if path.startswith('/api/storage/documents/'):
        name = _document_name(path)
        if name not in DOCUMENT_NAMES:
            write_error(handler, 404, 'Unknown storage document')
        else:
            document = storage_service.get_document(name)
            if name == 'session':
                document = {**document, 'value': public_session(document['value'])}
            write_json(handler, document)
        return True
    if path.startswith('/api/storage/assets/'):
        _write_asset(handler, path)
        return True
    if path == '/api/storage/history':
        query = parse_qs(parsed.query)
        limit = int((query.get('limit') or ['0'])[0] or 0)
        write_json(handler, {'items': storage_service.list_history(limit), 'count': len(storage_service.list_history())})
        return True
    if path.startswith('/api/storage/history/'):
        item = storage_service.get_history(int(path.rsplit('/', 1)[-1]))
        write_json(handler, {'item': item}, status=200 if item else 404)
        return True
    if path == '/api/storage/maintenance':
        query = parse_qs(parsed.query)
        workflow_id = (query.get('workflowId') or [''])[0]
        write_json(handler, {**storage_service.get_stats(workflow_id), 'undoSession': storage_service.undo_media_status()})
        return True
    if path == '/api/storage/safety-status':
        write_json(handler, {'safety': storage_service.get_storage_safety_status()})
        return True
    if path == '/api/storage/integrity-report':
        report = storage_service.get_media_integrity_report()
        write_json(handler, {'report': report}, status=200 if report else 404)
        return True
    if path == '/api/storage/media-owner':
        query = parse_qs(parsed.query)
        workflow_id = (query.get('workflowId') or [''])[0]
        owner_type = (query.get('ownerType') or [''])[0]
        owner_id = (query.get('ownerId') or [''])[0]
        owner = storage_service.get_media_owner_reference_list(workflow_id, owner_type, owner_id)
        write_json(handler, {'owner': owner})
        return True
    if path == '/api/storage/media-owners':
        workflow_id = (parse_qs(parsed.query).get('workflowId') or [''])[0]
        write_json(handler, {'owners': storage_service.list_media_owner_reference_lists(workflow_id)})
        return True
    if path.startswith('/api/storage/media-assets/'):
        info = storage_service.get_asset_info(unquote(path[len('/api/storage/media-assets/'):]))
        write_json(handler, {'asset': info}, status=200 if info else 404)
        return True
    if path == '/api/storage/migration':
        write_json(handler, {
            'completed': storage_service.get_meta('browser_migration_completed') == '1',
            'hasUserData': storage_service.has_user_data(),
        })
        return True
    if path == '/api/storage/export-directory':
        write_json(handler, {'directory': storage_service.get_export_directory()})
        return True
    return False


def handle_put(handler):
    path = urlparse(handler.path).path
    if not _authorize_storage_path(handler, path):
        return True
    try:
        storage_service.assert_storage_writable()
        if path.startswith('/api/storage/documents/'):
            name = _document_name(path)
            data = read_json_body(handler)
            updated_at = storage_service.put_document(name, data.get('value'), expected_updated_at=data.get('expectedUpdatedAt'))
            write_json(handler, {'success': True, 'updatedAt': updated_at})
            return True
        if path.startswith('/api/storage/assets/'):
            body = read_request_body(handler)
            info = storage_service.put_asset(
                _asset_key(path), body,
                mime_type=handler.headers.get('Content-Type', 'application/octet-stream'),
                kind=handler.headers.get('X-CainFlow-Asset-Kind', 'asset'),
                media_owner=(
                    handler.headers.get('X-CainFlow-Media-Owner-Type', ''),
                    handler.headers.get('X-CainFlow-Media-Owner-Id', ''),
                ) if (handler.headers.get('X-CainFlow-Media-Owner-Type')
                      or handler.headers.get('X-CainFlow-Media-Owner-Id')) else None,
            )
            write_json(handler, {'success': True, 'asset': info})
            return True
        if path == '/api/storage/media-assets':
            body = read_request_body(handler)
            info = storage_service.put_media_asset(
                body, handler.headers.get('Content-Type', 'application/octet-stream'),
                handler.headers.get('X-CainFlow-Media-Owner-Type', ''),
                handler.headers.get('X-CainFlow-Media-Owner-Id', ''),
            )
            write_json(handler, {'success': True, 'asset': info})
            return True
    except StorageDocumentConflict as error:
        write_error(handler, 409, str(error))
        return True
    except ValueError:
        write_error(handler, 400, 'Invalid storage request body')
        return True
    except StorageError as error:
        write_error(handler, 400, str(error))
        return True
    return False


def _media_write_error(error):
    # Never publish filesystem paths, SQL or media contents in a node receipt.
    if isinstance(error, PermissionError):
        return 'storage_permission'
    if getattr(error, 'errno', None) == errno.ENOSPC or getattr(error, 'sqlite_errorcode', None) == sqlite3.SQLITE_FULL:
        return 'storage_full'
    if isinstance(error, sqlite3.Error):
        return 'storage_database'
    if isinstance(error, OSError):
        return 'storage_io'
    return {
        'Media cache limit reached; no unreferenced media asset could be reclaimed': 'cache_limit',
        'Invalid Media asset data URL': 'invalid_media',
        'Asset body is empty': 'invalid_media',
        'Media operation was cancelled': 'storage_cancelled',
        'Deleted Workflow identity cannot receive media references': 'storage_cancelled',
        'Media operation owner is already bound to a different ordered list': 'storage_conflict',
        'Media operation owner requires reconciliation': 'storage_conflict',
    }.get(str(error), 'storage_failed')


def handle_post(handler):
    path = urlparse(handler.path).path
    if not _authorize_storage_path(handler, path):
        return True
    note_path = re.fullmatch(r'/api/storage/library/(-?[0-9]{1,16})/note', path)
    try:
        storage_service.assert_storage_writable()
        if path == '/api/storage/undo-session':
            write_json(handler, storage_service.undo_media_request(read_json_body(handler)))
            return True
        if note_path:
            length = handler.headers.get('Content-Length', '')
            if not re.fullmatch(r'[0-9]{1,4}', length) or int(length) > 4096:
                raise ValueError('备注请求无效')
            payload = read_json_body(handler)
            if not isinstance(payload, dict) or set(payload) != {'note', 'fileVersion'}:
                raise ValueError('请提供备注和历史图片版本')
            item = MediaLibrary(storage_service).set_note(int(note_path[1]), payload['note'], payload['fileVersion'])
            write_json(handler, {'item': item})
            return True
        if path.startswith('/api/storage/library/') and path.endswith('/thumbnail'):
            payload = read_json_body(handler)
            MediaLibrary(storage_service).update_thumbnail(int(path.split('/')[-2]), payload.get('thumb'), payload.get('fileVersion'))
            write_json(handler, {'success': True})
            return True
        if path == '/api/storage/history':
            history_id = storage_service.save_history(read_json_body(handler))
            write_json(handler, {'success': True, 'id': history_id})
            return True
        if path == '/api/storage/media-assets':
            data = read_json_body(handler)
            action = str(data.get('action') or '')
            if action == 'reference':
                asset = storage_service.add_media_reference(data.get('ownerType'), data.get('ownerId'), data.get('assetKey'))
                result = {'asset': asset}
            elif action == 'unreference':
                result = storage_service.remove_media_reference(
                    data.get('ownerType'), data.get('ownerId'), data.get('assetKey'),
                    workflow_guard=data.get('workflowGuard'))
            elif action == 'cache-limit':
                result = {'mediaCacheLimitBytes': storage_service.set_media_cache_limit(data.get('limitBytes'))}
            elif action == 'replace-owner-reference-list':
                result = storage_service.replace_media_owner_references(
                    workflow_id=data.get('workflowId'), owner_type=data.get('ownerType'),
                    owner_id=data.get('ownerId'), operation_id=data.get('operationId'),
                    intent=data.get('intent') or 'save',
                    idempotency_key=data.get('idempotencyKey'),
                    expected_generation=data.get('expectedGeneration'),
                    document_revision=data.get('documentRevision'),
                    storage_epoch=data.get('storageEpoch'), asset_keys=data.get('assetKeys') or [],
                    cancelled=data.get('cancelled') is True,
                )
            elif action == 'transition-owner':
                result = storage_service.transition_media_owner(data)
            elif action == 'materialize-owner-list':
                try:
                    result = {'assets': storage_service.put_media_asset_list(
                        data.get('values'), data.get('ownerType'), data.get('ownerId'))}
                except (StorageError, ValueError, OSError, sqlite3.Error) as error:
                    write_error(handler, 400, _media_write_error(error))
                    return True
            elif action == 'cancel-operation-owner':
                result = storage_service.cancel_media_operation_owner(data.get('ownerId'))
            elif action == 'record-workflow-revision':
                result = {'documentRevision': storage_service.record_media_workflow_revision(
                    data.get('workflowId'), data.get('documentRevision'), data.get('storageEpoch'),
                    data.get('ownerReferenceLists') or [],
                )}
            else:
                raise StorageError('Unknown media asset action')
            write_json(handler, {'success': True, **result})
            return True
        if path == '/api/storage/maintenance':
            data = read_json_body(handler)
            action = str(data.get('action') or '')
            released = 0
            if action == 'clear-temporary' or (action == 'clear-assets' and data.get('mode') == 'unused'
                                               and not data.get('keepKeys')):
                settings = getattr(getattr(handler, 'server', None), 'canvas_mcp_settings', None)
                service = settings.service if settings else None
                if service:
                    released = service.release_obsolete_undo()
            if action == 'clear-temporary':
                result = storage_service.clear_temporary()
            elif action == 'clear-temporary-files':
                result = storage_service.clear_temporary_files()
            elif action == 'clear-history':
                result = storage_service.clear_history()
            elif action == 'factory-reset':
                storage_service.factory_reset()
                result = {'success': True}
            elif action == 'clear-assets':
                result = storage_service.cleanup_assets(data.get('mode', ''), data.get('keepKeys') or [])
            elif action == 'create-media-migration-backup':
                result = storage_service.create_media_migration_backup()
            elif action == 'migrate-legacy-media':
                result = storage_service.migrate_legacy_media_workflows_page(
                    data.get('workflows') or [], data.get('storageEpoch'), data.get('batchSize') or 25)
            elif action == 'activate-formal-media-authority':
                result = storage_service.activate_formal_media_authority(data.get('backupId'))
            elif action == 'run-media-gc-canary':
                result = storage_service.run_media_gc_canary(
                    data.get('workflowIds') or [], data.get('maxCount') or 25,
                    data.get('maxBytes') or 256 * 1024 * 1024)
            elif action == 'audit-media-gc':
                result = storage_service.audit_media_gc_candidates(data.get('workflowIds') or [])
            elif action == 'restore-quarantined-media':
                result = storage_service.restore_quarantined_media(data.get('assetKey'))
            elif action == 'release-workflow-media':
                result = storage_service.release_workflow_media_references(data.get('workflowId'))
            elif action == 'trim-history':
                storage_service.trim_history()
                result = {'success': True}
            elif action == 'scan-media-integrity':
                result = storage_service.scan_saved_media_integrity_page(
                    data.get('batchSize') or 100,
                    cancelled=data.get('cancelled') is True,
                )
            else:
                raise StorageError('Unknown maintenance action')
            if released:
                result['assetsDeleted'] = result.get('assetsDeleted', 0) + released
            write_json(handler, {'success': True, **result})
            return True
        if path == '/api/storage/migration':
            data = read_json_body(handler)
            if storage_service.has_user_data() and storage_service.get_meta('browser_migration_started') != '1':
                if data.get('replace') is not True:
                    raise StorageError('Disk storage already contains user data; explicit replacement confirmation is required')
                if not storage_service.get_meta('browser_migration_backup'):
                    backup_path = storage_service.backup_database('pre-browser-migration')
                    storage_service.set_meta('browser_migration_backup', backup_path)
            storage_service.set_meta('browser_migration_started', '1')
            for name, value in (data.get('documents') or {}).items():
                if name in DOCUMENT_NAMES:
                    storage_service.put_document(name, value)
            if data.get('complete') is True:
                storage_service.set_meta('browser_migration_completed', '1')
                storage_service.set_meta('browser_migration_started', '0')
            write_json(handler, {'success': True, 'completed': data.get('complete') is True})
            return True
        if path == '/api/storage/library':
            payload = read_request_body(handler)
            if len(payload) < 4:
                raise ValueError('媒体保存请求不完整')
            size = int.from_bytes(payload[:4], 'big')
            if size < 2 or size > 1024 * 1024 or len(payload) <= size + 4:
                raise ValueError('媒体保存请求无效')
            entry = json.loads(payload[4:4 + size].decode('utf-8'))
            if not isinstance(entry, dict):
                raise ValueError('媒体信息无效')
            item = MediaLibrary(storage_service).save(entry, payload[4 + size:])
            write_json(handler, {'success': True, 'item': item})
            return True
        if path == '/api/storage/export-directory':
            directory = storage_service.set_export_directory(read_json_body(handler).get('directory', ''))
            write_json(handler, {'success': True, 'directory': directory})
            return True
        if path == '/api/storage/export-media':
            filename = handler.headers.get('X-CainFlow-Filename', 'CainFlow-media.bin')
            destination = storage_service.export_media(filename, read_request_body(handler))
            write_json(handler, {'success': True, 'filename': destination.rsplit('\\', 1)[-1].rsplit('/', 1)[-1]})
            return True
    except (StorageError, ValueError, OSError) as error:
        message = '无法保存历史图片备注，请检查 CainFlow 的保存目录' if note_path and isinstance(error, OSError) else str(error)
        write_error(handler, 400, message)
        return True
    return False


def handle_delete(handler):
    path = urlparse(handler.path).path
    if not _authorize_storage_path(handler, path):
        return True
    try:
        storage_service.assert_storage_writable()
    except StorageError as error:
        write_error(handler, 400, str(error))
        return True
    if path.startswith('/api/storage/library/'):
        try:
            deleted = MediaLibrary(storage_service).delete(int(path.rsplit('/', 1)[-1]), handler.headers.get('X-Media-Version'))
            write_json(handler, {'success': deleted}, status=200 if deleted else 404)
        except (OSError, ValueError, StorageError) as error:
            write_error(handler, 400, str(error))
        return True
    if path.startswith('/api/storage/assets/'):
        write_json(handler, {'success': storage_service.delete_asset(_asset_key(path))})
        return True
    if path.startswith('/api/storage/history/'):
        write_json(handler, {'success': storage_service.delete_history(int(path.rsplit('/', 1)[-1]))})
        return True
    return False
