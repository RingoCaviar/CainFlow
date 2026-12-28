"""Local library, configuration and configured-provider access for Canvas MCP."""

import base64
import json
import math
import re
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from http.client import HTTPException
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request

from backend.routes.protocol_routes import load_protocol_overrides
from backend.services.canvas_mcp_bridge import CanvasMcpError
from backend.services.canvas_mcp_worker import ProviderEventStream
from backend.services.media_library import MIME_EXTENSIONS, MediaLibrary
from backend.services.security_service import build_upstream_opener
from backend.services.storage_service import StorageDocumentConflict, StorageError, storage_service
from backend.services.version_service import get_app_user_agent


_MAX_BINARY_BYTES = 32 * 1024 * 1024
_MAX_SAFE_INTEGER = 2**53 - 1
_HISTORY_VERSION = re.compile(r'[0-9]{1,20}:-?[0-9]{1,20}(?::[0-9a-f]{64})?')
_IMAGE_TYPES = frozenset(mime for mime in MIME_EXTENSIONS if mime.startswith('image/'))
_GENERATED_MEDIA_TYPES = {'ImageGenerate': 'image/', 'VideoGenerate': 'video/'}
_HEADER_NAME = re.compile(r"[!#$%&'*+.^_`|~0-9a-zA-Z-]+")
_CONTROL = re.compile(r'[\x00-\x1f\x7f]')
_ARK_HOST = re.compile(r'ark\.[a-z0-9-]+\.volces\.com', re.IGNORECASE)
_TRANSPORT_HEADERS = frozenset({
    'host', 'connection', 'content-length', 'cookie', 'set-cookie', 'origin', 'referer',
    'proxy-authorization', 'proxy-connection', 'transfer-encoding', 'te', 'trailer',
    'upgrade', 'keep-alive', 'accept-encoding',
})


def _text(value, limit):
    return value[:limit] if isinstance(value, str) else ''


def _number(value):
    if type(value) is int:
        return value if abs(value) <= _MAX_SAFE_INTEGER else None
    return value if type(value) is float and math.isfinite(value) else None


def _page(args, limit_maximum):
    offset, limit = args.get('offset', 0), args.get('limit', 20)
    if (type(offset) is not int or not 0 <= offset <= _MAX_SAFE_INTEGER
            or type(limit) is not int or not 1 <= limit <= limit_maximum):
        raise CanvasMcpError(400, 'Invalid pagination arguments.', 'invalid_arguments')
    return offset, limit


def _history_id(value):
    if type(value) is not int or not 0 < abs(value) <= _MAX_SAFE_INTEGER:
        raise CanvasMcpError(400, 'Invalid history ID.', 'invalid_arguments')
    return value


def _history_pin(args):
    identifier, version = _history_id(args.get('id')), args.get('fileVersion')
    if not isinstance(version, str) or not _HISTORY_VERSION.fullmatch(version):
        raise CanvasMcpError(400, 'A fileVersion from list_history is required.', 'invalid_arguments')
    return identifier, version


def _history_row(row):
    relative_path = row.get('relativePath')
    filename = re.split(r'[/\\]', relative_path)[-1] if isinstance(relative_path, str) else ''
    duration = row.get('generationDurationSeconds')
    if duration is None:
        duration = row.get('generationDuration')
    return {
        'id': row['id'], 'fileVersion': row['fileVersion'],
        'note': _text(row.get('note'), 160), 'prompt': _text(row.get('prompt'), 1000),
        'model': _text(row.get('model'), 200), 'timestamp': _number(row.get('timestamp')),
        'filename': filename[:240], 'nodeId': _text(row.get('nodeId'), 200),
        'generationDurationSeconds': _number(duration),
    }


def list_history(args):
    offset, limit = _page(args, 40)
    identifier = _history_id(args['id']) if 'id' in args else None
    library = MediaLibrary(storage_service)
    try:
        library.migrate_legacy()
        page = library.list_page(limit, thumbnail_urls=True, offset=offset, image_only=True, filter_id=identifier)
    except (OSError, StorageError, ValueError) as error:
        raise CanvasMcpError(409, 'The local history directory could not be read.', 'history_unavailable') from error
    items = [_history_row(row) for row in page['items']]
    return {'items': items, 'total': page['count'], 'nextOffset': page['nextOffset']}


def annotate_history(args):
    identifier, version = _history_pin(args)
    note = args.get('note')
    if not isinstance(note, str) or len(note.strip()) > 80 or _CONTROL.search(note):
        raise CanvasMcpError(400, 'A history note must be a single line of at most 80 characters.', 'invalid_arguments')
    try:
        return MediaLibrary(storage_service).set_note(identifier, note, version)
    except (OSError, StorageError, ValueError) as error:
        raise CanvasMcpError(409, 'The history image changed or is unavailable. List history again.', 'stale_history') from error


def history_media(args):
    identifier, version = _history_pin(args)
    library = MediaLibrary(storage_service)
    try:
        row = library.get(identifier)
        result = library.read(identifier, version) if row and row.get('mediaType') == 'image' else None
    except (OSError, ValueError) as error:
        raise CanvasMcpError(409, 'The history image changed or is unavailable. List history again.', 'stale_history') from error
    if not result or result[0] not in _IMAGE_TYPES:
        raise CanvasMcpError(404, 'The referenced history image is unavailable. List history again.', 'history_unavailable')
    mime, body = result
    if len(body) > _MAX_BINARY_BYTES:
        raise CanvasMcpError(413, 'The history image is too large to import.', 'media_too_large')
    encoded = base64.b64encode(body).decode('ascii')
    try:
        current = library.get(identifier, verify=True)
    except (OSError, ValueError) as error:
        raise CanvasMcpError(409, 'The history image changed or is unavailable. List history again.', 'stale_history') from error
    if not current or current['fileVersion'] != version:
        raise CanvasMcpError(409, 'The history image changed or is unavailable. List history again.', 'stale_history')
    return {'mimeType': mime, 'body': encoded}


def publish_generated_history(document, node_results, *, published_owner_ids, receipts=None):
    """Archive this run's owned generation outputs in the selected directory."""
    if not published_owner_ids:
        return {'saved': 0, 'failed': 0}
    try:
        session = _session()
    except (OSError, sqlite3.Error, StorageError):
        session = {}
    models = session.get('models')
    model_names = {model['id']: _text(model.get('name'), 200) for model in models
                   if isinstance(model, dict) and isinstance(model.get('id'), str)} if isinstance(models, list) else {}
    use_prompt_filename = document.get('imageSaveUsePromptFilename', session.get('imageSaveUsePromptFilename')) is True
    nodes = {node['id']: node for node in document['nodes'] if node.get('type') in _GENERATED_MEDIA_TYPES}
    library = MediaLibrary(storage_service)
    saved = failed = 0
    for result in node_results:
        node_id = result['nodeId']
        node = nodes.get(node_id)
        if not node:
            continue
        if result.get('succeeded') is not True and result.get('partialGeneration') is not True:
            continue
        data = node.get('data') if isinstance(node.get('data'), dict) else {}
        fields = {**data, **node}
        owned = fields.get('mediaAssetKeys') or []
        if node['type'] == 'ImageGenerate' and result.get('partialGeneration') is True:
            owned = storage_service._workflow_node_owned_keys(node)
        fresh = {key for marker in (data.get('mediaOwnershipTemporaryOwners') or [])
                 if isinstance(marker, dict) and isinstance(marker.get('ownerId'), str)
                 and marker['ownerId'] in published_owner_ids and isinstance(marker.get('assetKeys'), list)
                 for key in marker['assetKeys'] if isinstance(key, str)}
        videos = fields.get('videos') or []
        generated_history = result.get('generatedHistory') or []
        for index, asset_key in enumerate(result.get('mediaAssetKeys') or []):
            if not isinstance(asset_key, str) or asset_key not in fresh or asset_key not in owned:
                continue
            metadata = generated_history[index] if index < len(generated_history) else {}
            video = videos[index] if node['type'] == 'VideoGenerate' and index < len(videos) else {}
            prompt = _text(metadata.get('prompt') or video.get('prompt') or fields.get('prompt'), 20000)
            model = _text(metadata.get('model'), 200) or model_names.get(fields.get('apiConfigId'), '')
            try:
                asset = storage_service.get_asset(asset_key)
                mime = asset[0]['mime_type'] if asset else ''
                if mime not in MIME_EXTENSIONS or not mime.startswith(_GENERATED_MEDIA_TYPES[node['type']]):
                    failed += 1
                    continue
                entry = {'nodeId': node_id, 'prompt': prompt, 'model': model,
                         'mimeType': mime, 'usePromptFilename': use_prompt_filename}
                duration = _number(metadata.get('generationDurationSeconds'))
                if duration is not None and duration >= 0:
                    entry['generationDurationSeconds'] = duration
                item = library.save(entry, asset[1], rollback_on_error=receipts is not None)
                if receipts is not None:
                    receipts.append((item['id'], item['fileVersion']))
                saved += 1
            except (OSError, sqlite3.Error, StorageError, ValueError):
                failed += 1
    return {'saved': saved, 'failed': failed}


@contextmanager
def prepare_generated_history(document, results, published_owner_ids):
    """Publish directory originals before replacing the locked workflow file."""
    receipts = []
    try:
        counts = publish_generated_history(document, results, published_owner_ids=published_owner_ids,
                                           receipts=receipts)
        expected = sum(len(row.get('mediaAssetKeys') or []) for row in results)
        if counts['failed'] or counts['saved'] != expected:
            error = CanvasMcpError(500, '生成结果无法写入保存目录，请检查目录权限和剩余空间。', 'history_save_failed')
            error.failed_count = max(counts['failed'], expected - counts['saved'])
            raise error
        yield
    except Exception:
        library = MediaLibrary(storage_service)
        for identifier, version in reversed(receipts):
            try:
                library.delete(identifier, version, archive_rollback=True)
            except (OSError, sqlite3.Error, StorageError, ValueError):
                # Never remove a receipt whose file a user has since changed.
                pass
        raise


def _prompt_library():
    document = storage_service.get_document('prompt_library')
    value = document['value']
    if value is None:
        value = []
    if not isinstance(value, list):
        raise CanvasMcpError(409, 'The saved prompt library is invalid.', 'invalid_prompt_library')
    return value, document['updatedAt']


def _prompt_entry(record, index):
    if not isinstance(record, dict):
        return None
    content = record.get('content') if isinstance(record.get('content'), str) else ''
    name = record.get('name').strip() if isinstance(record.get('name'), str) else ''
    if not name and not content.strip():
        return None
    first_line = next((line.strip() for line in content.splitlines() if line.strip()), '')
    identifier = record.get('id')
    return {
        'id': identifier if isinstance(identifier, str) and identifier else f'legacy-prompt-{index}',
        'name': name or first_line[:40] or '未命名提示词', 'content': content,
        'createdAt': record['createdAt'] if isinstance(record.get('createdAt'), str) else '',
        'updatedAt': record['updatedAt'] if isinstance(record.get('updatedAt'), str) else '',
    }


def _prompt_entries(value):
    return [(index, entry) for index, record in enumerate(value) if (entry := _prompt_entry(record, index))]


def list_prompts(args):
    offset, limit = _page(args, 50)
    query = args.get('query', '')
    if not isinstance(query, str) or len(query) > 200:
        raise CanvasMcpError(400, 'Invalid prompt search query.', 'invalid_arguments')
    value, _ = _prompt_library()
    needle = query.strip().lower()
    entries = [entry for _, entry in _prompt_entries(value)
               if not needle or needle in f"{entry['name']}\n{entry['content']}".lower()]
    items, size = [], 0
    for entry in entries[offset:offset + limit]:
        exposed = {field: _text(entry[field], maximum) for field, maximum in (
            ('id', 200), ('name', 200), ('content', 20000), ('createdAt', 100), ('updatedAt', 100))}
        if len(entry['content']) > 20000:
            exposed['contentOmitted'] = True
        size += len(json.dumps(exposed, ensure_ascii=False).encode('utf-8', errors='replace'))
        if items and size > 100000:
            break
        items.append(exposed)
    end = offset + len(items)
    return {'prompts': items, 'total': len(entries), 'nextOffset': end if end < len(entries) else None}


def get_prompt(args):
    fields = [key for key in ('promptId', 'name') if key in args]
    query = args.get(fields[0]) if len(fields) == 1 else None
    if not isinstance(query, str) or not query.strip() or len(query) > 200:
        raise CanvasMcpError(400, 'Provide one prompt ID or exact name.', 'invalid_arguments')
    field = 'id' if fields[0] == 'promptId' else 'name'
    value, _ = _prompt_library()
    matches = [entry for _, entry in _prompt_entries(value) if entry[field] == (query if field == 'id' else query.strip())]
    if not matches:
        raise CanvasMcpError(404, 'The prompt preset was not found.', 'prompt_not_found')
    if len(matches) != 1:
        raise CanvasMcpError(409, 'The prompt preset is ambiguous. Use a unique prompt ID.', 'ambiguous_prompt')
    if not matches[0]['content'].strip() or len(matches[0]['content']) > 20000:
        raise CanvasMcpError(400, 'The prompt preset must have 1 to 20000 characters.', 'invalid_arguments')
    return matches[0]


def save_prompt(args):
    name, content = args.get('name'), args.get('content')
    if (not isinstance(name, str) or not 1 <= len(name.strip()) <= 80 or not isinstance(content, str)
            or not content.strip() or len(content) > 20000):
        raise CanvasMcpError(400, 'A valid prompt name and content are required.', 'invalid_arguments')
    name = name.strip()
    for _ in range(5):
        value, revision = _prompt_library()
        matches = [(index, entry) for index, entry in _prompt_entries(value) if entry['name'] == name]
        if len(matches) > 1:
            raise CanvasMcpError(409, 'The prompt name is ambiguous.', 'ambiguous_prompt')
        now = datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
        if matches:
            index, existing = matches[0]
            updated = {**existing, 'name': name, 'content': content, 'updatedAt': now}
            value[index] = {**value[index], **updated}
        else:
            updated = {'id': 'prompt_' + uuid.uuid4().hex, 'name': name, 'content': content, 'createdAt': now, 'updatedAt': now}
            value.insert(0, updated)
        try:
            storage_service.put_document('prompt_library', value, expected_updated_at=revision)
            return updated
        except StorageDocumentConflict:
            continue
    raise CanvasMcpError(409, 'The prompt library was edited concurrently. Try again.', 'stale_prompt_library')


def _session():
    value = storage_service.get_document('session')['value']
    return value if isinstance(value, dict) else {}


_MODEL_FIELDS = frozenset(('id', 'name', 'modelId', 'taskType', 'protocol', 'providerIds', 'providerId',
                           'providerModelId', 'protocolId', 'protocolVersion', 'imports', 'modelApi',
                           'seedreamModelId', 'mediaProfiles', 'thinking', 'capabilities', 'overrides'))
_PROVIDER_FIELDS = frozenset(('id', 'name', 'endpoint', 'responsesEndpoint', 'type', 'autoComplete',
                              'connectionVersion', 'modelAccess'))
_MEDIA_TARGET_FIELDS = frozenset(('deploymentId', 'endpointId', 'protocolId', 'url', 'version', 'operation', 'authMethod'))
_CHAT_TARGET_FIELDS = frozenset(('id', 'protocolId', 'url', 'version'))
_PRIVATE_FIELDS = frozenset(('apikey', 'xapikey', 'xgoogapikey', 'ttapikey', 'token', 'accesstoken',
                             'refreshtoken', 'auth', 'secret', 'password', 'credential', 'credentials',
                             'headers', 'cookie', 'proxyauthorization', 'rawresponse', 'dataurl', 'base64'))
_GRAPH_FIELDS = ('workflowId', 'nodes', 'connections', 'groups', 'notes')
_PRIVATE_NODE_FIELDS = _PRIVATE_FIELDS | {'authorization', 'authentication', 'path', 'filepath',
                                          'providers', 'models', 'modelapi', 'modelaccess', 'apiconfig',
                                          'imagedata', 'imagedatalist', 'imageurl', 'videourl', 'videodata',
                                          'referencevideourls', 'referenceaudiourls'}
_PRIVATE_VALUE = re.compile(r'^(?:data:|file:|https?://(?:[^/]*@|.*[?#]))', re.I)


def _private_field(key, value):
    return (key.lower().replace('-', '').replace('_', '') in _PRIVATE_NODE_FIELDS or
            isinstance(value, str) and _PRIVATE_VALUE.match(value.strip()))


def worker_node(node, original=None):
    """Project nested extensions too. Restore omitted fields only on the same server-side object."""
    if isinstance(node, list):
        prior = original if isinstance(original, list) else []
        by_id = {item['id']: item for item in prior if isinstance(item, dict) and isinstance(item.get('id'), str)}
        result = []
        for index, item in enumerate(node):
            previous = prior[index] if index < len(prior) else None
            if isinstance(item, dict) and isinstance(item.get('id'), str):
                previous = by_id.get(item['id'])
            result.append(worker_node(item, previous))
        return result
    if not isinstance(node, dict):
        if isinstance(original, str) and _PRIVATE_VALUE.match(original.strip()) and node is None:
            return original
        return None if isinstance(node, str) and _PRIVATE_VALUE.match(node.strip()) else node
    prior = original if isinstance(original, dict) else {}
    result = {key: worker_node(value, prior.get(key)) for key, value in node.items() if not _private_field(key, value)}
    for key, value in prior.items():
        if _private_field(key, value):
            # Generated videos replace old remote links with local assets.
            result[key] = '' if key == 'videoUrl' and node.get(key) == '' else value
    return result


def input_scope(document, node_ids):
    upstream = {}
    for link in document.get('connections', []):
        upstream.setdefault(link['to']['nodeId'], []).append(link['from']['nodeId'])
    scope = set(node_ids)
    pending = list(scope)
    while pending:
        for source in upstream.get(pending.pop(), []):
            if source not in scope:
                scope.add(source)
                pending.append(source)
    return scope


def worker_document(document, original=None, node_ids=None):
    # Session exports, conversation history and unrelated media are not part of a canvas command.
    result = {key: document[key] for key in _GRAPH_FIELDS if key in document}
    if node_ids:
        scope = input_scope(document, node_ids)
        result['nodes'] = [node for node in result['nodes'] if node['id'] in scope]
        result['connections'] = [link for link in document['connections']
                                 if link['to']['nodeId'] in scope or link['from']['nodeId'] in scope]
    return worker_node(result, original)


def read_node_media(document, scope):
    nodes = {node['id']: node for node in document['nodes'] if node['id'] in scope}

    def read(parameters):
        node = nodes.get(parameters.get('nodeId'))
        if not node:
            raise ValueError('Media source is outside the execution scope')
        fields = {**(node.get('data') or {}), **node}
        if parameters.get('kind') == 'videoReferences':
            if node.get('type') != 'VideoGenerate':
                raise ValueError('Expected a video node')
            params = fields.get('protocolParams') or {}
            return {key: params[key] for key in ('referenceVideoUrls', 'referenceAudioUrls')
                    if isinstance(params.get(key), str)}
        if node.get('type') == 'ImageImport' and fields.get('importMode') == 'url':
            value = fields.get('imageUrl')
            return [value] if isinstance(value, str) and re.match('^https?://', value, re.I) else []
        images = fields.get('imageDataList') or fields.get('imageData') or fields.get('image')
        return [value for value in (images if isinstance(images, list) else [images])
                if isinstance(value, str) and value.lower().startswith('data:image/')]
    return read


def merge_worker_document(document, response):
    if 'document' not in response:
        return response
    response['document'] = {**document, **worker_document(response['document'], document)}
    if document.get('promptAgent') and 'ownerLists' in response:
        from backend.services.canvas_mcp_storage import _owner_manifest
        owners, _ = _owner_manifest({'promptAgent': document['promptAgent']}, None)
        response['ownerLists'].extend(owners)
    return response


def _runtime_fields(value):
    """Keep declarative settings, including grant identities, never HTTP credential material."""
    if isinstance(value, list):
        return [_runtime_fields(item) for item in value]
    if not isinstance(value, dict):
        if isinstance(value, str) and re.match(r'^(?:data:|file:|(?:bearer|basic)\s+(?!\{apikey\}))', value, re.I):
            return ''
        return value
    result = {}
    for key, item in value.items():
        field = key.lower().replace('-', '').replace('_', '')
        if field in _PRIVATE_FIELDS:
            continue
        if field in ('authorization', 'modelaccess'):
            if key not in ('authorization', 'modelAccess') or not isinstance(item, dict):
                continue
            chat = key == 'authorization'
            allowed = _CHAT_TARGET_FIELDS if chat else _MEDIA_TARGET_FIELDS
            metadata = ('deploymentId', 'providerId', 'version') if chat else ('connection',)
            targets = item.get('targets')
            item = {k: v for k, v in item.items() if k in metadata}
            item['targets'] = [{k: v for k, v in target.items() if k in allowed} for target in targets
                               if isinstance(target, dict) and (chat or target.get('operation') in
                                  ('create', 'upload', 'poll', 'download'))] if isinstance(targets, list) else []
        if field in ('url', 'endpoint', 'responsesendpoint', 'connection') and isinstance(item, str):
            if re.search(r'[?#]|://[^/"]*@', item):
                item = ''
        result[key] = _runtime_fields(item)
    return result


def get_runtime_configuration():
    from backend.services.legacy_model_access import is_reference, public_session
    session = public_session(_session())
    options = {}
    for key, allowed in (('models', _MODEL_FIELDS), ('providers', _PROVIDER_FIELDS)):
        rows = session.get(key)
        options[key] = [_runtime_fields({k: v for k, v in row.items() if k in allowed})
                        for row in rows if isinstance(row, dict)] if isinstance(rows, list) else []
    # Only pre-migration media may need a process-local reference. Never send a key.
    legacy = {pid for model in options['models'] if not model.get('providerModelId')
              and 'modelApi' not in model and model.get('taskType') != 'chat'
              for pid in (model.get('providerIds') or [model.get('providerId')]) if isinstance(pid, str)}
    sources = [row for row in session['providers'] if isinstance(row, dict)] if options['providers'] else []
    for provider, source in zip(options['providers'], sources):
        if provider.get('id') in legacy and 'modelAccess' not in provider and is_reference(source.get('apikey')):
            provider['apikey'] = source['apikey']
    options['protocolOverrides'] = _runtime_fields(load_protocol_overrides())
    return options


def _provider_origin(url, *, configured=False):
    if not isinstance(url, str) or not url or _CONTROL.search(url):
        return None
    try:
        if configured and '://' not in url:
            ark_url = f'https://{url.strip()}'
            if _ARK_HOST.fullmatch(urlsplit(ark_url).hostname or ''):
                url = ark_url
        parts = urlsplit(url)
        if (parts.scheme not in ('http', 'https') or not parts.hostname or parts.username is not None
                or parts.password is not None):
            return None
        return parts.scheme, parts.hostname, parts.port or (443 if parts.scheme == 'https' else 80)
    except ValueError:
        return None


class _ProviderRedirectHandler(HTTPRedirectHandler):
    # The shared opener already contains urllib's default redirect handler.
    handler_order = 100

    def redirect_request(self, request, response, code, message, headers, url):
        if _provider_origin(url) != _provider_origin(request.full_url):
            response.close()
            raise CanvasMcpError(403, 'The configured provider returned a redirect to another origin.', 'provider_target_rejected')
        return super().redirect_request(request, response, code, message, headers, url)


def request_provider(args, providers):
    url, method, supplied_headers = args.get('url'), args.get('method'), args.get('headers', {})
    origin = _provider_origin(url)
    configured_origins = {_provider_origin(item.get('endpoint'), configured=True) for item in providers if isinstance(item, dict)}
    if origin is None or origin not in configured_origins:
        raise CanvasMcpError(403, 'The network target is outside the saved provider origins.', 'provider_target_rejected')
    if method not in ('GET', 'POST') or not isinstance(supplied_headers, dict) or len(supplied_headers) > 32:
        raise CanvasMcpError(400, 'The provider request is invalid.', 'invalid_arguments')
    timeout_seconds = args.get('timeoutSeconds', 300)
    if type(timeout_seconds) is not int or not 1 <= timeout_seconds <= 1800:
        raise CanvasMcpError(400, 'The provider request timeout is invalid.', 'invalid_arguments')
    headers = {}
    for name, value in supplied_headers.items():
        if (not isinstance(name, str) or not _HEADER_NAME.fullmatch(name) or not isinstance(value, str)
                or len(value) > 16384 or _CONTROL.search(value)):
            raise CanvasMcpError(400, 'The provider request contains an invalid header.', 'invalid_arguments')
        if name.lower() not in _TRANSPORT_HEADERS:
            headers[name.lower()] = value
    headers.setdefault('user-agent', get_app_user_agent())
    headers.setdefault('accept', 'application/json')
    headers['accept-encoding'] = 'identity'
    encoded_body = args.get('body')
    if encoded_body is not None and not isinstance(encoded_body, str):
        raise CanvasMcpError(400, 'The provider request body is invalid.', 'invalid_arguments')
    if encoded_body and len(encoded_body) > 4 * ((_MAX_BINARY_BYTES + 2) // 3):
        raise CanvasMcpError(413, 'The provider request body is too large.', 'provider_body_too_large')
    try:
        body = None if encoded_body is None else base64.b64decode(encoded_body, validate=True)
    except (TypeError, ValueError) as error:
        raise CanvasMcpError(400, 'The provider request body is invalid.', 'invalid_arguments') from error
    if body is not None and len(body) > _MAX_BINARY_BYTES:
        raise CanvasMcpError(413, 'The provider request body is too large.', 'provider_body_too_large')

    session = _session()
    proxy = session.get('proxy')
    options = {'proxy_enabled': proxy.get('enabled') is True, 'proxy_host': proxy.get('ip'),
               'proxy_port': proxy.get('port')} if isinstance(proxy, dict) else {}
    try:
        from backend.services.legacy_model_access import BlockCredentialRedirect, resolve_media_access
        url, headers, protected = resolve_media_access(url, headers, session)
        opener, _ = build_upstream_opener(**options, verify_tls=protected)
        opener.add_handler(BlockCredentialRedirect() if protected else _ProviderRedirectHandler())
        try:
            response = opener.open(Request(url, data=body, headers=headers, method=method), timeout=timeout_seconds)
        except HTTPError as error:
            response = error
        response_headers = {name: value for name, value in response.headers.items()
                            if name.lower() in ('content-type', 'retry-after', 'x-request-id', 'x-tt-logid')}
        if 200 <= response.code < 300 and response.headers.get_content_type() == 'text/event-stream':
            return ProviderEventStream(response, response_headers, _MAX_BINARY_BYTES)
        with response:
            response_data = response.read(_MAX_BINARY_BYTES + 1)
            if len(response_data) > _MAX_BINARY_BYTES:
                raise CanvasMcpError(413, 'The provider response is too large.', 'provider_body_too_large')
            return {'status': response.code, 'headers': response_headers,
                    'body': base64.b64encode(response_data).decode('ascii')}
    except (OSError, HTTPException, ValueError) as error:
        raise CanvasMcpError(502, 'The saved provider did not return a response.', 'provider_unavailable') from error
