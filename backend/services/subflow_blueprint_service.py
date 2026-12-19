"""Global managed storage service for reusable Subflow Blueprints (ADR-0030)."""

from datetime import datetime, timezone
import hashlib
import re
import threading
import uuid

from backend.services.storage_service import storage_service


def get_storage_service():
    return storage_service

BLUEPRINT_DOCUMENT_NAME = 'subflow_blueprints'
BLUEPRINT_EXPORT_FORMAT = 'cainflow-subflow-blueprints'
BLUEPRINT_EXPORT_VERSION = 1
ALLOWED_ORG_COLORS = frozenset({'neutral', 'blue', 'teal', 'amber', 'rose', 'violet'})
ALLOWED_EXECUTION_MODES = frozenset({'active', 'disabled', 'bypass'})
ALLOWED_FILE_IMPORT_KINDS = frozenset({'image', 'video', 'audio', 'document', 'text', 'file'})

STRIPPED_NODE_KEYS = frozenset({
    'images', 'imageData', 'imageDataList', 'image', 'generatedImages', 'generatedHistory',
    'videos', 'video', 'videoUrl', 'videoAssetKey', 'mediaAssetKeys', 'imageAssetKey', 'imageImportAssetKey',
    'imageAssetReady', 'imageCount', 'mediaIntegrity', 'mediaOwnershipTemporaryOwners',
    'lastText', 'lastResponse', 'texts', 'isSucceeded', 'executionFailure', 'concurrentRequestStatus',
    'seedreamResults', 'seedreamLastFailure', 'compareImageA', 'compareImageB', 'batchSweepRound',
    'productRetouchAnalysis', 'productRetouchComparison', 'videoEnhancedPrompt', 'imageHydratedAt', 'lastDuration',
    'isClone', 'cloneSourceId', 'agentReferenceSource', 'imageUrl', 'imageResultPersistence',
    'videoId', 'videoStatus', 'videoStatusText', 'videoCreateHttpStatus', 'videoCreateStatus',
    'videoStatusUpdateTime', 'fileImportStatus', 'blueprintModelWarning',
    'apikey', 'apiKey', 'token', 'secret', 'authorization', 'password',
    'localPath', 'filePath', 'absolutePath', 'sourcePath', 'path',
})

SENSITIVE_KEY_RE = re.compile(r'(?:api[_-]?key|token|secret|password|authorization|localpath|filepath|absolutepath|sourcepath)', re.IGNORECASE)
INLINE_MEDIA_RE = re.compile(r'^data:(?:image|video|audio)/', re.IGNORECASE)
ABSOLUTE_PATH_RE = re.compile(r'^(?:[A-Za-z]:[\\/]|\\\\|/(?:Users|home|var|etc|tmp|mnt|Volumes|root|private)/|/api/storage/file-imports/)')

_LOCK = threading.RLock()


class SubflowBlueprintError(Exception):
    def __init__(self, message, status=400, code='invalid_blueprint'):
        super().__init__(message)
        self.status = status
        self.code = code


def _now_iso():
    return datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.%f')[:-3] + 'Z'


def _new_blueprint_id():
    return f'bp_{uuid.uuid4().hex[:12]}'


def _sanitize_nested(value):
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, str):
        if INLINE_MEDIA_RE.match(value) or value.startswith('media:') or ABSOLUTE_PATH_RE.match(value):
            return ''
        return value
    if isinstance(value, list):
        return [_sanitize_nested(item) for item in value]
    if isinstance(value, dict):
        cleaned = {}
        for key, item in value.items():
            if not isinstance(key, str) or key in STRIPPED_NODE_KEYS or SENSITIVE_KEY_RE.search(key):
                continue
            cleaned[key] = _sanitize_nested(item)
        return cleaned
    return None


def _normalize_file_import(value):
    if not isinstance(value, dict):
        return None
    name = value.get('name')
    if not isinstance(name, str) or not name or '/' in name or '\\' in name:
        return None
    result = {'name': name[:255]}
    kind = value.get('kind')
    if isinstance(kind, str) and kind in ALLOWED_FILE_IMPORT_KINDS:
        result['kind'] = kind
    mime = value.get('mime')
    if isinstance(mime, str):
        result['mime'] = mime[:150]
    size = value.get('size')
    if type(size) is int and size >= 0:
        result['size'] = size
    return result


def _sanitize_node(raw_node):
    if not isinstance(raw_node, dict):
        return None
    node_id = str(raw_node.get('id') or '').strip()
    node_type = str(raw_node.get('type') or '').strip()
    if node_type == 'FileImport':
        node_type = 'ImageImport'
    if not node_id or not node_type:
        return None

    cleaned = {}
    for key, value in raw_node.items():
        if not isinstance(key, str) or key in STRIPPED_NODE_KEYS or SENSITIVE_KEY_RE.search(key) or key.startswith('imageTask'):
            continue
        if key in ('data', 'fileImport'):
            continue
        if key == 'commerceImageSet' and isinstance(value, dict):
            rest = {k: v for k, v in value.items() if k != 'results'}
            cleaned['commerceImageSet'] = _sanitize_nested(rest)
            continue
        cleaned[key] = _sanitize_nested(value)

    cleaned['id'] = node_id[:128]
    cleaned['type'] = node_type[:64]
    cleaned['x'] = round(float(raw_node.get('x') or 0))
    cleaned['y'] = round(float(raw_node.get('y') or 0))
    if isinstance(raw_node.get('width'), (int, float)) and raw_node['width'] > 0:
        cleaned['width'] = round(float(raw_node['width']))
    if isinstance(raw_node.get('height'), (int, float)) and raw_node['height'] > 0:
        cleaned['height'] = round(float(raw_node['height']))

    raw_mode = str(raw_node.get('executionMode') or '').strip().lower()
    if raw_mode in ALLOWED_EXECUTION_MODES:
        mode = raw_mode
    elif raw_mode == 'freeze':
        mode = 'active'
    elif raw_node.get('enabled') is False:
        mode = 'disabled'
    else:
        mode = 'active'
    cleaned['executionMode'] = mode
    cleaned['enabled'] = mode != 'disabled'
    if node_type == 'TextChat':
        cleaned['fixed'] = False

    raw_file = raw_node.get('fileImport')
    if raw_file is None and isinstance(raw_node.get('data'), dict):
        raw_file = raw_node['data'].get('fileImport')
    if node_type == 'ImageImport' and (raw_node.get('importMode') == 'original' or raw_file is not None):
        file_import = _normalize_file_import(raw_file)
        if file_import:
            cleaned['importMode'] = 'original'
            cleaned['fileImport'] = file_import
        else:
            cleaned['importMode'] = 'upload'
    elif node_type == 'ImageImport':
        cleaned['importMode'] = 'upload'

    return cleaned


def _sanitize_graph(raw_graph):
    if not isinstance(raw_graph, dict):
        raise SubflowBlueprintError('工作流片段缺少有效的图结构。')
    raw_nodes = raw_graph.get('nodes')
    if not isinstance(raw_nodes, list) or not raw_nodes:
        raise SubflowBlueprintError('工作流片段至少需要包含一个节点。')

    nodes = []
    seen_node_ids = set()
    for raw_node in raw_nodes[:200]:
        node = _sanitize_node(raw_node)
        if not node or node['id'] in seen_node_ids:
            continue
        seen_node_ids.add(node['id'])
        nodes.append(node)
    if not nodes:
        raise SubflowBlueprintError('工作流片段没有有效节点。')

    connections = []
    for idx, edge in enumerate(raw_graph.get('connections') or []):
        if not isinstance(edge, dict):
            continue
        src = edge.get('from') if isinstance(edge.get('from'), dict) else {}
        dst = edge.get('to') if isinstance(edge.get('to'), dict) else {}
        src_id, dst_id = str(src.get('nodeId') or ''), str(dst.get('nodeId') or '')
        src_port, dst_port = str(src.get('port') or ''), str(dst.get('port') or '')
        if src_id not in seen_node_ids or dst_id not in seen_node_ids or not src_port or not dst_port:
            continue
        item = {
            'id': str(edge.get('id') or f'c{idx + 1}')[:128],
            'from': {'nodeId': src_id, 'port': src_port[:64]},
            'to': {'nodeId': dst_id, 'port': dst_port[:64]},
        }
        if isinstance(edge.get('type'), str) and edge['type']:
            item['type'] = edge['type'][:32]
        if type(edge.get('order')) is int and edge['order'] >= 0:
            item['order'] = edge['order']
        connections.append(item)

    notes = []
    seen_note_ids = set()
    for idx, raw_note in enumerate(raw_graph.get('notes') or []):
        if not isinstance(raw_note, dict):
            continue
        note_id = str(raw_note.get('id') or f'nt{idx + 1}').strip()[:128]
        if not note_id or note_id in seen_note_ids:
            continue
        seen_note_ids.add(note_id)
        color = str(raw_note.get('color') or 'amber').strip().lower()
        notes.append({
            'id': note_id,
            'title': str(raw_note.get('title') or '')[:120],
            'content': str(raw_note.get('content') or '')[:20000],
            'color': color if color in ALLOWED_ORG_COLORS else 'amber',
            'x': round(float(raw_note.get('x') or 0)),
            'y': round(float(raw_note.get('y') or 0)),
            'width': max(180, round(float(raw_note.get('width') or 240))),
            'height': max(110, round(float(raw_note.get('height') or 160))),
            'shareWithAgent': raw_note.get('shareWithAgent') is True,
        })

    groups = []
    seen_group_ids = set()
    claimed_nodes = set()
    claimed_notes = set()
    for idx, raw_group in enumerate(raw_graph.get('groups') or []):
        if not isinstance(raw_group, dict):
            continue
        group_id = str(raw_group.get('id') or f'g{idx + 1}').strip()[:128]
        if not group_id or group_id in seen_group_ids:
            continue
        seen_group_ids.add(group_id)
        color = str(raw_group.get('color') or 'neutral').strip().lower()
        title = str(raw_group.get('title') or '').strip()[:120] or f'分组 {idx + 1}'
        g_nodes = []
        for nid in (raw_group.get('nodeIds') or []):
            if isinstance(nid, str) and nid in seen_node_ids and nid not in claimed_nodes:
                claimed_nodes.add(nid)
                g_nodes.append(nid)
        g_notes = []
        for nid in (raw_group.get('noteIds') or []):
            if isinstance(nid, str) and nid in seen_note_ids and nid not in claimed_notes:
                claimed_notes.add(nid)
                g_notes.append(nid)
        groups.append({
            'id': group_id,
            'title': title,
            'color': color if color in ALLOWED_ORG_COLORS else 'neutral',
            'x': round(float(raw_group.get('x') or 0)),
            'y': round(float(raw_group.get('y') or 0)),
            'width': max(220, round(float(raw_group.get('width') or 340))),
            'height': max(120, round(float(raw_group.get('height') or 220))),
            'collapsed': False,
            'nodeIds': g_nodes,
            'noteIds': g_notes,
        })

    return {
        'nodes': nodes,
        'connections': connections,
        'groups': groups,
        'notes': notes,
    }


def compute_blueprint_summary(graph):
    nodes = graph.get('nodes') or []
    connections = graph.get('connections') or []
    groups = graph.get('groups') or []
    notes = graph.get('notes') or []
    node_types = {}
    has_unbound = False
    for node in nodes:
        ntype = str(node.get('type') or 'Unknown')
        node_types[ntype] = node_types.get(ntype, 0) + 1
        if ntype == 'ImageImport' and node.get('importMode') == 'original' and isinstance(node.get('fileImport'), dict):
            has_unbound = True
    return {
        'nodeCount': len(nodes),
        'connectionCount': len(connections),
        'nodeTypes': node_types,
        'hasGroup': len(groups) > 0,
        'hasNotes': len(notes) > 0,
        'noteCount': len(notes),
        'hasUnboundFileImports': has_unbound,
    }


def _normalize_tags(raw_tags):
    if raw_tags is None:
        return []
    if not isinstance(raw_tags, list):
        raise SubflowBlueprintError('标签必须是字符串数组。')
    tags = []
    seen = set()
    for tag in raw_tags:
        if not isinstance(tag, str):
            continue
        cleaned = tag.strip()[:32]
        if cleaned and cleaned not in seen:
            seen.add(cleaned)
            tags.append(cleaned)
        if len(tags) >= 12:
            break
    return tags


def _project_summary_entry(record):
    return {
        'id': record['id'],
        'name': record['name'],
        'description': record.get('description', ''),
        'tags': list(record.get('tags') or []),
        'createdAt': record.get('createdAt', ''),
        'updatedAt': record.get('updatedAt', ''),
        'summary': record.get('summary') or compute_blueprint_summary(record.get('graph') or {}),
    }


def _load_all():
    storage = get_storage_service()
    doc = storage.get_document(BLUEPRINT_DOCUMENT_NAME)
    value = doc.get('value') if isinstance(doc, dict) else None
    if not isinstance(value, list):
        return []
    return [item for item in value if isinstance(item, dict) and item.get('id') and item.get('name')]


def _save_all(records):
    storage = get_storage_service()
    storage.put_document(BLUEPRINT_DOCUMENT_NAME, records)


def _public_id(value):
    # Keep native IDs and UUIDs stable. Imported IDs may contain private data.
    if re.fullmatch(r'bp_[0-9a-f]{12}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', value, re.I):
        return value
    return 'bp_ref_' + hashlib.sha256(value.encode('utf-8')).hexdigest()[:24]


def list_blueprints(query='', tag='', offset=0, limit=50, *, public_ids=False):
    if not isinstance(query, str) or len(query) > 200:
        raise SubflowBlueprintError('搜索词无效。')
    if not isinstance(tag, str) or len(tag) > 64:
        raise SubflowBlueprintError('标签筛选参数无效。')
    if type(offset) is not int or offset < 0 or type(limit) is not int or not (1 <= limit <= 100):
        raise SubflowBlueprintError('分页参数无效。')

    needle = query.strip().lower()
    tag_filter = tag.strip().lower()
    with _LOCK:
        records = _load_all()

    filtered = []
    for record in records:
        if tag_filter and not any(t.lower() == tag_filter for t in (record.get('tags') or [])):
            continue
        if needle:
            haystack = '\n'.join([
                str(record.get('name') or ''),
                str(record.get('description') or ''),
                ' '.join(record.get('tags') or []),
            ]).lower()
            if needle not in haystack:
                continue
        filtered.append(_project_summary_entry(record))

    page = filtered[offset:offset + limit]
    if public_ids:
        for entry in page:
            entry['id'] = _public_id(entry['id'])
    end = offset + len(page)
    return {
        'blueprints': page,
        'total': len(filtered),
        'nextOffset': end if end < len(filtered) else None,
    }


def get_blueprint(blueprint_id, *, public_ids=False):
    if not isinstance(blueprint_id, str) or not blueprint_id.strip():
        return None
    target = blueprint_id.strip()
    with _LOCK:
        for record in _load_all():
            if public_ids:
                if _public_id(record['id']) == target:
                    return {**record, 'id': target}
            elif record.get('id') == target:
                return record
    return None


def create_blueprint(payload):
    if not isinstance(payload, dict):
        raise SubflowBlueprintError('请提供有效的工作流片段数据。')
    name = str(payload.get('name') or '').strip()[:80]
    if not name:
        raise SubflowBlueprintError('工作流片段名称不能为空。')
    description = str(payload.get('description') or '').strip()[:500]
    tags = _normalize_tags(payload.get('tags'))
    graph = _sanitize_graph(payload.get('graph'))
    now = _now_iso()

    with _LOCK:
        records = _load_all()
        used_ids = {item['id'] for item in records}
        bp_id = _new_blueprint_id()
        while bp_id in used_ids:
            bp_id = _new_blueprint_id()
        record = {
            'id': bp_id,
            'name': name,
            'description': description,
            'tags': tags,
            'createdAt': now,
            'updatedAt': now,
            'graph': graph,
            'summary': compute_blueprint_summary(graph),
        }
        records.insert(0, record)
        _save_all(records)
        return record


def update_blueprint(blueprint_id, payload):
    if not isinstance(blueprint_id, str) or not blueprint_id.strip():
        raise SubflowBlueprintError('请提供有效的工作流片段 ID。')
    if not isinstance(payload, dict):
        raise SubflowBlueprintError('请提供有效的更新内容。')
    target = blueprint_id.strip()

    with _LOCK:
        records = _load_all()
        index = next((i for i, item in enumerate(records) if item.get('id') == target), None)
        if index is None:
            raise SubflowBlueprintError('找不到指定的工作流片段。', status=404, code='not_found')

        record = dict(records[index])
        if 'name' in payload:
            name = str(payload.get('name') or '').strip()[:80]
            if not name:
                raise SubflowBlueprintError('工作流片段名称不能为空。')
            record['name'] = name
        if 'description' in payload:
            record['description'] = str(payload.get('description') or '').strip()[:500]
        if 'tags' in payload:
            record['tags'] = _normalize_tags(payload.get('tags'))
        if 'graph' in payload:
            graph = _sanitize_graph(payload.get('graph'))
            record['graph'] = graph
            record['summary'] = compute_blueprint_summary(graph)
        record['updatedAt'] = _now_iso()
        records[index] = record
        _save_all(records)
        return record


def delete_blueprint(blueprint_id):
    if not isinstance(blueprint_id, str) or not blueprint_id.strip():
        raise SubflowBlueprintError('请提供有效的工作流片段 ID。')
    target = blueprint_id.strip()

    with _LOCK:
        records = _load_all()
        next_records = [item for item in records if item.get('id') != target]
        if len(next_records) == len(records):
            raise SubflowBlueprintError('找不到指定的工作流片段。', status=404, code='not_found')
        _save_all(next_records)
        return {'deleted': True, 'id': target}


def export_blueprints(ids=None):
    with _LOCK:
        records = _load_all()
    if ids is not None:
        if not isinstance(ids, list) or not all(isinstance(x, str) for x in ids):
            raise SubflowBlueprintError('导出片段 ID 列表格式无效。')
        wanted = set(ids)
        selected = [item for item in records if item.get('id') in wanted]
    else:
        selected = records

    sanitized = []
    for item in selected:
        graph = _sanitize_graph(item.get('graph'))
        sanitized.append({
            'id': item['id'],
            'name': item['name'],
            'description': item.get('description', ''),
            'tags': list(item.get('tags') or []),
            'createdAt': item.get('createdAt', ''),
            'updatedAt': item.get('updatedAt', ''),
            'graph': graph,
            'summary': compute_blueprint_summary(graph),
        })

    return {
        'format': BLUEPRINT_EXPORT_FORMAT,
        'version': BLUEPRINT_EXPORT_VERSION,
        'exportedAt': _now_iso(),
        'blueprints': sanitized,
    }


def import_blueprints(bundle):
    if not isinstance(bundle, dict):
        raise SubflowBlueprintError('工作流片段导入文件格式无效。')
    if bundle.get('format') != BLUEPRINT_EXPORT_FORMAT:
        raise SubflowBlueprintError('不是有效的 CainFlow 工作流片段导出文件。')
    version = bundle.get('version')
    if type(version) is not int or not (1 <= version <= BLUEPRINT_EXPORT_VERSION):
        raise SubflowBlueprintError(f'不支持的工作流片段文件版本：{version}')
    incoming = bundle.get('blueprints')
    if not isinstance(incoming, list) or not incoming:
        raise SubflowBlueprintError('导入文件中不包含任何有效的工作流片段。')

    now = _now_iso()
    with _LOCK:
        records = _load_all()
        used_ids = {item['id'] for item in records}
        used_names = {str(item.get('name') or '').strip().lower() for item in records}
        added = []
        renamed_count = 0
        id_remapped_count = 0

        for raw in incoming[:100]:
            if not isinstance(raw, dict):
                continue
            name = str(raw.get('name') or '').strip()[:80]
            if not name:
                continue
            graph = _sanitize_graph(raw.get('graph'))
            raw_id = str(raw.get('id') or '').strip()[:120]
            bp_id = raw_id if raw_id else _new_blueprint_id()
            if bp_id in used_ids:
                while bp_id in used_ids:
                    bp_id = _new_blueprint_id()
                id_remapped_count += 1
            used_ids.add(bp_id)

            final_name = name
            if final_name.lower() in used_names:
                base = name[:70]
                candidate = f'{base} (导入)'
                counter = 2
                while candidate.lower() in used_names:
                    candidate = f'{base} (导入 {counter})'
                    counter += 1
                final_name = candidate
                renamed_count += 1
            used_names.add(final_name.lower())

            record = {
                'id': bp_id,
                'name': final_name,
                'description': str(raw.get('description') or '').strip()[:500],
                'tags': _normalize_tags(raw.get('tags')),
                'createdAt': str(raw.get('createdAt') or now),
                'updatedAt': now,
                'graph': graph,
                'summary': compute_blueprint_summary(graph),
            }
            added.append(record)
            records.insert(0, record)

        if not added:
            raise SubflowBlueprintError('导入文件中没有通过结构校验的工作流片段。')
        _save_all(records)
        return {
            'added': [_project_summary_entry(item) for item in added],
            'renamedCount': renamed_count,
            'idRemappedCount': id_remapped_count,
            'total': len(records),
        }
