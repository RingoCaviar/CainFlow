"""Saved Workflow identity access for the local Canvas MCP service."""

import base64
import hashlib
import json
import re
import sqlite3
import stat
import time
import uuid
from contextlib import contextmanager, nullcontext
from collections import Counter
from copy import deepcopy
from pathlib import Path

from backend import config
from backend.services import workflow_occupancy, workflow_service
from backend.services.canvas_mcp_bridge import CanvasMcpError
from backend.services.security_service import get_safe_path
from backend.services.storage_service import MEDIA_OWNER_NODE_TYPES, StorageError, storage_service


_MEDIA_KEY = re.compile(r'media:[a-zA-Z0-9_-]{1,128}')
_WORKFLOW_NAME_INVALID = re.compile(r'[\\/:*?"<>|\x00-\x1f\x7f]|\.$')
_WINDOWS_DEVICE_NAME = re.compile(r'^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)', re.IGNORECASE)


def _valid_identity(value):
    return (isinstance(value, str) and 0 < len(value) <= 256 and value == value.strip()
            and not any(ord(char) < 32 or ord(char) == 127 for char in value))


def _valid_workflow_id(value):
    return _valid_identity(value) and len(value) <= 128 and '/' not in value and '\\' not in value


def _require_workflow_id(workflow_id):
    if not _valid_workflow_id(workflow_id):
        raise CanvasMcpError(400, 'A saved workflowId is required.', 'invalid_arguments')


def _workflow_files(*, require_complete=False):
    def walk_error(error):
        if require_complete:
            raise error

    root = Path(config.WORKFLOWS_DIR).resolve()
    for name in workflow_service.list_workflows(root, onerror=walk_error)['workflows']:
        filepath = get_safe_path(name)
        if not filepath:
            continue
        path = Path(filepath)
        try:
            if path.is_symlink() or not path.resolve().is_relative_to(root) or not stat.S_ISREG(path.stat().st_mode):
                continue
            body = path.read_bytes()
            document = json.loads(body.decode('utf-8-sig'))
            if require_complete and not isinstance(document, dict):
                raise ValueError('Invalid workflow document')
        except (OSError, RuntimeError, UnicodeError, ValueError):
            if require_complete:
                raise
            continue
        if isinstance(document, dict) and _valid_workflow_id(document.get('workflowId')):
            yield name, path, body, document


def _find_workflow(workflow_id):
    result = None
    for saved in _workflow_files():
        if saved[3]['workflowId'] != workflow_id:
            continue
        if result is not None:
            raise CanvasMcpError(409, 'Multiple saved files have this workflowId.', 'ambiguous_workflow')
        result = saved
    if result is None:
        raise CanvasMcpError(404, 'Saved workflow not found.', 'workflow_not_found')
    return result


def _revision(body):
    return hashlib.sha256(body).hexdigest()


def _saved_result(name, body, document):
    return {'workflowId': document['workflowId'], 'name': name, 'document': document, 'revision': _revision(body),
            'editorStatus': workflow_occupancy.status_locked(document['workflowId'])}


def list_saved_workflows(offset=0, limit=30):
    if type(offset) is not int or offset < 0 or type(limit) is not int or not 1 <= limit <= 100:
        raise CanvasMcpError(400, 'Invalid workflow pagination.', 'invalid_arguments')
    with workflow_service.lock_workflow_files():
        rows = [{'workflowId': document['workflowId'], 'name': name, 'revision': _revision(body),
                 'editorStatus': workflow_occupancy.status_locked(document['workflowId'])}
                for name, _, body, document in _workflow_files()]
    counts = Counter(row['workflowId'] for row in rows)
    items = [row for row in rows if counts[row['workflowId']] == 1]
    end = offset + limit
    return {'items': items[offset:end], 'nextOffset': end if end < len(items) else None}


def read_saved_workflow(workflow_id):
    _require_workflow_id(workflow_id)
    with workflow_service.lock_workflow_files():
        name, _, body, document = _find_workflow(workflow_id)
        return _saved_result(name, body, document)


def require_closed(status):
    if status == 'dirty':
        raise CanvasMcpError(409, '工作流存在未保存的修改，请先保存并关闭所有相关标签。', 'workflow_dirty')
    if status != 'closed':
        raise CanvasMcpError(409, '工作流已在编辑器中打开，请关闭所有相关标签后再修改。', 'workflow_open')


def require_runnable(status, *, batch=False):
    if batch or status != 'open':
        require_closed(status)


def reserve_run(saved, reservation, *, batch):
    # Validation can take long enough for another window to save or become
    # dirty. Recheck and reserve as one operation with editor registration.
    key = saved['workflowId']
    with workflow_service.lock_workflow_files():
        _, _, body, _ = _find_workflow(key)
        if saved['revision'] != _revision(body):
            raise CanvasMcpError(409, '已保存的工作流版本已变化，请重新读取画布。', 'stale_revision')
        require_runnable(workflow_occupancy.status_locked(key), batch=batch)
        try:
            reservation.enter_context(workflow_service.reserve_run_locked(key))
        except workflow_service.WorkflowIdentityConflict as error:
            raise CanvasMcpError(409, str(error), 'workflow_running') from error


def _encode_document(document):
    try:
        return json.dumps(document, ensure_ascii=False, allow_nan=False, separators=(',', ':')).encode('utf-8')
    except (TypeError, ValueError, UnicodeError) as error:
        raise CanvasMcpError(400, 'Saved workflow document must be valid JSON.', 'invalid_arguments') from error


def create_saved_workflow(name=None):
    return _create_saved_document(name, {})


def _create_saved_document(name, graph):
    if name is not None:
        if not isinstance(name, str):
            raise CanvasMcpError(400, 'Invalid workflow name.', 'invalid_arguments')
        name = name.strip()
        if (not name or len(name) > 120 or _WORKFLOW_NAME_INVALID.search(name)
                or _WINDOWS_DEVICE_NAME.match(name)):
            raise CanvasMcpError(400, 'Invalid workflow name.', 'invalid_arguments')

    epoch = storage_service.get_storage_safety_status()['storageEpoch']
    document = {'version': '1.3', 'canvas': {'x': 0, 'y': 0, 'zoom': 1}, 'nodes': [], 'connections': [],
                **graph, 'workflowId': str(uuid.uuid4()), 'mediaOwnershipRevision': 1, 'mediaOwnershipStorageEpoch': epoch}
    document.pop('mediaOwnershipRestoreOwnerIds', None)
    document.pop(workflow_service.MCP_WRITE_REVISION, None)
    owners, _ = _owner_manifest(document, None)
    body = _encode_document(document)

    def create():
        storage_service.assert_storage_writable()
        with workflow_service.lock_workflow_files():
            existing = {item.rsplit('/', 1)[-1].casefold()
                        for item in workflow_service.list_workflows(config.WORKFLOWS_DIR)['workflows']}
            label = name
            if label is None:
                label = '未命名工作流'
                index = 1
                while label.casefold() in existing:
                    label = f'未命名工作流 {index}'
                    index += 1
            path = Path(get_safe_path(label))
            if label.casefold() in existing or path.exists() or path.is_symlink():
                raise CanvasMcpError(409, 'A workflow with this name already exists.', 'workflow_name_conflict')
            workflow_service._atomic_write_workflow(path, body)
            try:
                if not storage_service.commit_workflow_media_owners(document, epoch, owners):
                    raise StorageError('新工作流的素材引用未能完成保存。')
            except (OSError, sqlite3.Error, StorageError):
                # The name was free and remains locked. Only this unpublished-to-callers
                # document can be rolled back, never another writer's later version.
                path.unlink()
                storage_service.release_workflow_media_references(document['workflowId'])
                raise
            return _saved_result(label, body, document)

    return storage_service.run_at_storage_epoch(epoch, create)


def load_workflow_media(asset_key):
    if not isinstance(asset_key, str) or not _MEDIA_KEY.fullmatch(asset_key):
        raise CanvasMcpError(400, 'A managed Media asset key is required.', 'invalid_arguments')
    result = storage_service.get_asset(asset_key)
    if not result:
        raise CanvasMcpError(404, 'The referenced Media asset is missing.', 'media_unavailable')
    info, body = result
    return f"data:{info['mime_type']};base64,{base64.b64encode(body).decode('ascii')}"


def workflow_media_exists(asset_key):
    return isinstance(asset_key, str) and bool(_MEDIA_KEY.fullmatch(asset_key)
                                              and storage_service.get_asset(asset_key, read_body=False))


def _new_operation_owner(workflow_id, node_id):
    _require_workflow_id(workflow_id)
    if not _valid_identity(node_id):
        raise CanvasMcpError(400, 'A node ID is required to store a result.', 'invalid_arguments')
    return json.dumps([workflow_id, node_id, str(uuid.uuid4())], ensure_ascii=False, separators=(',', ':'))


class PendingImports:
    """Resolve content IDs in memory. A rejected edit must not populate the media cache."""

    def __init__(self):
        self._pending = []
        self.staged = set()

    def plan(self, workflow_id, node_id, data_url):
        owner = _new_operation_owner(workflow_id, node_id)
        header, encoded = data_url.split(',', 1)
        if not header.startswith('data:') or not header.endswith(';base64'):
            raise ValueError('Expected a Base64 image')
        key = 'media:' + hashlib.sha256(base64.b64decode(encoded, validate=True)).hexdigest()
        self._pending.append((owner, key, data_url))
        return {'ownerId': owner, 'assetKeys': [key]}

    @contextmanager
    def publish(self):
        for owner, key, data_url in self._pending:
            asset, = storage_service.put_media_asset_list([data_url], 'workflow-operation', owner)
            self.staged.add(owner)
            if asset['asset_key'] != key:
                raise StorageError('Imported image changed during publication')
        yield


def stage_workflow_media(workflow_id, node_id, values):
    owner_id = _new_operation_owner(workflow_id, node_id)
    assets = storage_service.put_media_asset_list(values, 'workflow-operation', owner_id)
    return {'ownerId': owner_id, 'assetKeys': [asset['asset_key'] for asset in assets]}


def cancel_workflow_media(owner_id):
    return storage_service.cancel_media_operation_owner(owner_id)


def _owner_identity(node):
    owner_type = {'ImageImport': 'workflow-import', 'PromptAgentResult': 'prompt-agent-result'}.get(
        node.get('type'), 'workflow-node')
    return owner_type, node.get('id')


def _saved_media_keys(node):
    return storage_service._workflow_node_owned_keys(node)


def _owner_manifest(document, owner_lists):
    consumers = {_owner_identity(node): node for node in storage_service._workflow_media_consumers(document)
                 if isinstance(node, dict) and _valid_identity(node.get('id'))}
    if owner_lists is None:
        owner_lists = []
        for (owner_type, owner_id), node in consumers.items():
            keys = _saved_media_keys(node)
            if keys or node.get('type') in MEDIA_OWNER_NODE_TYPES or owner_type == 'prompt-agent-result':
                owner_lists.append({'ownerType': owner_type, 'ownerId': owner_id, 'assetKeys': keys})
    if not isinstance(owner_lists, list):
        raise CanvasMcpError(400, 'Invalid Media asset ownership manifest.', 'invalid_arguments')
    valid = set()
    for owner in owner_lists:
        identity = (owner.get('ownerType'), owner.get('ownerId')) if isinstance(owner, dict) else (None, None)
        keys = owner.get('assetKeys') if isinstance(owner, dict) else None
        if (not all(isinstance(value, str) for value in identity) or identity not in consumers or identity in valid
                or not isinstance(keys, list) or any(not isinstance(key, str) or not _MEDIA_KEY.fullmatch(key) for key in keys)):
            raise CanvasMcpError(400, 'Invalid Media asset ownership manifest.', 'invalid_arguments')
        valid.add(identity)
    return [dict(owner) for owner in owner_lists], consumers


def workflows_at_revisions(revisions):
    with workflow_service.lock_workflow_files():
        try:
            return {doc['workflowId'] for _, _, body, doc in _workflow_files(require_complete=True)
                    if doc['workflowId'] in revisions and _revision(body) == revisions[doc['workflowId']]}
        except (OSError, RuntimeError, ValueError) as error:
            raise StorageError('有工作流暂时读不到，原有的撤销记录已保留。') from error


def cache_usage():
    size = storage_service.get_stats()['actualMediaBytes']
    return {'mediaBytes': size, 'mediaMB': size / (1024 * 1024)}


def _verify_unused_assets(result):
    # Each page saves its progress. Leave slower or competing scans for the next request.
    deadline = time.monotonic() + 3
    try:
        while time.monotonic() < deadline:
            scan = storage_service.scan_saved_media_integrity_page()
            result['orphanFilesDeleted'] += scan.get('orphanFilesDeleted', 0)
            if 'orphanFilesFailed' in scan:
                result['orphanFilesFailed'] = scan['orphanFilesFailed']
            if not scan['complete']:
                continue
            if storage_service.get_storage_safety_status()['state'] == 'healthy':
                retry = storage_service.cleanup_assets('unused')
                for field in ('assetsDeleted', 'orphanFilesDeleted'):
                    retry[field] += result[field]
                result.update(retry)
            return
    except (StorageError, ValueError, sqlite3.Error, OSError):
        # Keep the number already removed if verification cannot finish.
        return


def clear_unused_assets(release_obsolete_undo=None):
    blocker = storage_service.cache_cleanup_blocker()
    result = {'gcSuspended': True, 'assetsDeleted': 0, 'candidatesRetained': 0,
              'orphanFilesDeleted': 0, 'orphanFilesFailed': 0}
    if not blocker:
        released = release_obsolete_undo() if release_obsolete_undo else 0
        try:
            result = storage_service.cleanup_assets('unused')
        except (StorageError, ValueError, sqlite3.Error, OSError) as error:
            if not released:
                raise StorageError('暂时无法核对已保存的素材。') from error
        result['assetsDeleted'] += released
        if result['gcSuspended'] and not storage_service.get_storage_safety_status()['backgroundScanPending']:
            _verify_unused_assets(result)
        if result['gcSuspended']:
            blocker = storage_service.cache_cleanup_blocker()
    return {
        **{key: result[key] for key in ('assetsDeleted', 'orphanFilesDeleted', 'candidatesRetained', 'orphanFilesFailed')},
        'verificationPending': result['gcSuspended'] and blocker is None, 'repairRequired': blocker == 'repair_required',
        'storageChanged': blocker == 'storage_changed',
        'complete': not (result['gcSuspended'] or result['candidatesRetained'] or result['orphanFilesFailed']),
    }


def clear_temporary_files():
    storage_service.assert_storage_writable()
    result = storage_service.clear_temporary_files()
    return {**result, 'complete': result['temporaryFailed'] == 0}


def protect_workflow_undo(page_id, record_id, document):
    owners, consumers = _owner_manifest(document, None)
    legacy_keys = {key for node in consumers.values() if node.get('type') == 'ImageImport'
                   for key in storage_service.legacy_import_keys(node)}
    return storage_service.undo_media_request({
        'action': 'protect', 'pageId': page_id, 'recordId': record_id,
        'workflowId': document['workflowId'],
        'assetKeys': list(dict.fromkeys(key for owner in owners for key in owner['assetKeys'])),
    }, legacy_imports=legacy_keys)


def release_workflow_undo(page_id, record_id):
    return storage_service.undo_media_request({'action': 'release', 'pageId': page_id, 'recordIds': [record_id]})


def release_workflow_undo_records(page_id, record_ids, *, retry_workflows=()):
    return storage_service.undo_media_request(
        {'action': 'release', 'pageId': page_id, 'recordIds': record_ids}, collect_released=True,
        retry_workflows=retry_workflows)


def end_workflow_undo(page_id):
    return storage_service.undo_media_request({'action': 'end', 'pageId': page_id})


def _operation_owner_ids(workflow_id, owner, node):
    data = node.get('data') if isinstance(node.get('data'), dict) else {}
    for staged in data.get('mediaOwnershipTemporaryOwners') or []:
        if not isinstance(staged, dict) or not isinstance(staged.get('ownerId'), str):
            continue
        try:
            pieces = json.loads(staged['ownerId'])
        except ValueError:
            continue
        consumer_id = f"prompt-agent-result:{owner['ownerId']}" if owner['ownerType'] == 'prompt-agent-result' else owner['ownerId']
        keys = staged.get('assetKeys')
        if (isinstance(pieces, list) and len(pieces) == 3 and pieces[:2] == [workflow_id, consumer_id]
                and isinstance(keys, list) and keys and all(key in owner['assetKeys'] for key in keys)):
            yield staged['ownerId'], keys


def _ownership_plan(workflow_id, document, owner_lists, next_revision, restore_intent):
    owner_lists, consumers = _owner_manifest(document, owner_lists)
    owners = {(owner['ownerType'], owner['ownerId']): owner for owner in owner_lists}
    restore_markers = []
    for previous in storage_service.list_media_owner_reference_lists(workflow_id):
        identity = previous['ownerType'], previous['ownerId']
        if identity not in owners and not previous['tombstoned']:
            kind, node_id = identity
            owners[identity] = {'ownerType': kind, 'ownerId': node_id, 'assetKeys': [], 'deleted': True}
        elif identity in owners and previous['tombstoned']:
            if restore_intent not in {'undo', 'redo'}:
                raise CanvasMcpError(409, 'A deleted Media asset owner cannot be reused.', 'stale_revision')
            restore_markers.append({'ownerId': ':'.join(identity), 'intent': restore_intent, 'documentRevision': next_revision})
    return owners, consumers, restore_markers


def _commit_ownership(document, epoch, owners, consumers):
    workflow_id = document['workflowId']
    revision = document['mediaOwnershipRevision']
    if not storage_service.commit_workflow_media_owners(document, epoch, list(owners.values())):
        return False
    guard = {'workflowId': workflow_id, 'documentRevision': revision, 'storageEpoch': epoch}
    for identity, owner in owners.items():
        node = consumers.get(identity)
        if node:
            for staged_id, keys in _operation_owner_ids(workflow_id, owner, node):
                for key in dict.fromkeys(keys):
                    storage_service.remove_media_reference('workflow-operation', staged_id, key, workflow_guard=guard)
    return True


def save_saved_workflow(workflow_id, expected_revision, document, *, owner_lists=None, restore_intent=None,
                        prepare_media=None, run_output=False):
    _require_workflow_id(workflow_id)
    if (not isinstance(expected_revision, str) or not expected_revision or not isinstance(document, dict)
            or document.get('workflowId') != workflow_id or not isinstance(document.get('nodes'), list)
            or not isinstance(document.get('connections'), list)):
        raise CanvasMcpError(400, 'A matching workflowId, revision, nodes and connections are required.', 'invalid_arguments')

    epoch = storage_service.get_storage_safety_status()['storageEpoch']

    def commit():
        storage_service.assert_storage_writable()
        with workflow_service.lock_workflow_files():
            if not run_output:
                try:
                    workflow_service.require_idle_locked(workflow_id)
                except workflow_service.WorkflowIdentityConflict as error:
                    raise CanvasMcpError(409, str(error), 'workflow_running') from error
                require_closed(workflow_occupancy.status_locked(workflow_id))
            name, path, body, current = _find_workflow(workflow_id)
            if expected_revision != _revision(body):
                raise CanvasMcpError(409, 'The saved workflow changed. Read its current revision before editing.', 'stale_revision')
            try:
                next_revision = max(0, int(current.get('mediaOwnershipRevision') or 0)) + 1
            except (ValueError, TypeError, OverflowError) as error:
                raise CanvasMcpError(409, 'The saved workflow has an invalid document revision.', 'invalid_workflow') from error
            owners, consumers, restore_markers = _ownership_plan(workflow_id, document, owner_lists, next_revision, restore_intent)
            saved = {**document, 'mediaOwnershipRevision': next_revision, 'mediaOwnershipStorageEpoch': epoch,
                     workflow_service.MCP_WRITE_REVISION: next_revision}
            saved.pop('mediaOwnershipRestoreOwnerIds', None)
            if restore_markers:
                saved['mediaOwnershipRestoreOwnerIds'] = restore_markers
            saved_body = _encode_document(saved)
            # Keep both the storage epoch and the cross-process workflow lock
            # through directory publication. A stale writer never exports.
            with prepare_media() if prepare_media else nullcontext():
                workflow_service._atomic_write_workflow(path, saved_body)
            result = _saved_result(name, saved_body, saved)
            try:
                ownership_committed = _commit_ownership(saved, epoch, owners, consumers)
            except (OSError, sqlite3.Error, StorageError):
                ownership_committed = False
            if not ownership_committed:
                result['ownershipPending'] = True
            return result

    try:
        return storage_service.run_at_storage_epoch(epoch, commit)
    except StorageError as error:
        raise CanvasMcpError(409, 'The local Media asset storage could not save the workflow.', 'storage_conflict') from error


def _copy_node_with_missing_media(node, missing):
    """Retain result positions as placeholders and publish only assets the copy can own."""
    node = deepcopy(node)
    data = node.get('data') if isinstance(node.get('data'), dict) else {}
    primary = data.get('mediaAssetKeys', node.get('mediaAssetKeys'))
    if not isinstance(primary, list) or not primary:
        videos = data.get('videos') or node.get('videos')
        video = data.get('video') or node.get('video')
        single = (video.get('assetKey') if isinstance(video, dict) else None)
        primary = ([row.get('assetKey') for row in videos if isinstance(row, dict)] if videos else
                   [node.get('imageImportAssetKey') or data.get('imageImportAssetKey') or single
                    or data.get('videoAssetKey') or node.get('videoAssetKey')
                     or data.get('audioAssetKey') or node.get('audioAssetKey')])

    def unavailable(key):
        return isinstance(key, str) and key in missing

    def retain_keys(holder, field):
        if isinstance(holder.get(field), list):
            holder[field] = [key for key in holder[field] if not unavailable(key)]

    def retain_records(holder, field, key):
        if isinstance(holder.get(field), list):
            holder[field] = [row for row in holder[field] if not isinstance(row, dict) or not unavailable(row.get(key))]

    missing_slots = [{'position': i, 'assetKey': key} for i, key in enumerate(primary) if unavailable(key)]
    for holder in (node, data):
        retain_keys(holder, 'mediaAssetKeys')
        for field in ('imageImportAssetKey', 'imageAssetKey', 'videoAssetKey', 'audioAssetKey'):
            if unavailable(holder.get(field)):
                holder.pop(field)
        video = holder.get('video')
        if isinstance(video, dict) and unavailable(video.get('assetKey')):
            holder.pop('video')
        retain_records(holder, 'videos', 'assetKey')
        comparison = holder.get('productRetouchComparison')
        if isinstance(comparison, dict) and any(unavailable(comparison.get(k)) for k in ('originalAssetKey', 'resultAssetKey')):
            holder.pop('productRetouchComparison')
        interrupted = holder.get('interruptedMediaResult')
        if isinstance(interrupted, dict):
            for item in interrupted.get('items') or []:
                if isinstance(item, dict) and unavailable(item.get('assetId')):
                    item.pop('assetId')
                    item['persistence'] = 'missing'
        sweep = holder.get('batchSweepRound')
        if isinstance(sweep, dict):
            retain_records(sweep, 'referenceIdentities', 'assetKey')
        commerce = holder.get('commerceImageSet')
        if isinstance(commerce, dict):
            for field, key in [('results', 'assetKey'), ('candidates', 'assetKey'), ('previousExportResults', 'outputKey')]:
                retain_records(commerce, field, key)
            references = commerce.get('shotReferences')
            if isinstance(references, dict):
                for slot in references:
                    retain_keys(references, slot)
            for candidate in commerce.get('candidates') or []:
                draft = candidate.get('draft') if isinstance(candidate, dict) else None
                if isinstance(draft, dict):
                    retain_keys(draft, 'referenceAssetKeys')
                    retain_keys(draft, 'sharedReferenceAssetKeys')
        if missing_slots:
            holder['mediaIntegrity'] = {'state': 'missing', 'itemCount': len(primary), 'missingItems': missing_slots}
    return node


def create_saved_workflow_copy(document, name):
    """Publish an independent workflow with the existing canvas and retained media."""
    keys_by_node = [_saved_media_keys(node) for node in document['nodes']]
    all_keys = {key for keys in keys_by_node for key in keys}
    missing = {key for key in all_keys if not workflow_media_exists(key)}
    if missing:
        document = {**document, 'nodes': [
            _copy_node_with_missing_media(node, missing) if missing.intersection(keys) else node
            for node, keys in zip(document['nodes'], keys_by_node)
        ]}
    saved = _create_saved_document(name, document)
    return {'workflowId': saved['workflowId'], 'name': saved['name']}
