"""Named canvas milestones and their durable media references."""
import hashlib
import json
import re
import time
import uuid
from datetime import datetime

from backend.services.storage_service import storage_service


def canvas_document(document):
    if not isinstance(document, dict) or not isinstance(document.get('nodes'), list) or not isinstance(document.get('connections'), list):
        raise ValueError('无效的画布文档。')
    graph = {key: document[key] for key in ('nodes', 'connections', 'groups', 'notes', 'version', 'canvas') if key in document}
    graph = json.loads(json.dumps(graph))
    for collection in ('nodes', 'groups', 'notes'):
        for item in graph.get(collection, []):
            item.pop('selected', None)
    return graph


def canonical(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':'), allow_nan=False)


def content_hash(document):
    graph = canvas_document(document)
    graph.pop('canvas', None)
    for key in ('groups', 'notes'):
        graph.setdefault(key, [])
    return hashlib.sha256(canonical(graph).encode()).hexdigest()


def difference(current, archived):
    before = {node['id']: canonical(node) for node in archived['nodes']}
    after = {node['id']: canonical(node) for node in current['nodes']}
    return {'added': len(after.keys() - before.keys()), 'removed': len(before.keys() - after.keys()),
            'changed': sum(before[key] != after[key] for key in before.keys() & after.keys())}


class WorkflowSnapshots:
    def __init__(self, storage):
        self.storage = storage

    def _delete(self, db, workflow_id, snapshot_id):
        owner_id = canonical([workflow_id, snapshot_id])
        db.execute("""INSERT OR IGNORE INTO media_gc_candidate_provenance(asset_key, workflow_id, observed_at)
            SELECT asset_key, ?, ? FROM media_asset_refs WHERE owner_type='workflow-snapshot' AND owner_id=?""",
                   (workflow_id, int(time.time() * 1000), owner_id))
        db.execute("DELETE FROM media_asset_refs WHERE owner_type='workflow-snapshot' AND owner_id=?",
                   (owner_id,))
        db.execute('DELETE FROM workflow_snapshots WHERE workflow_id=? AND id=?', (workflow_id, snapshot_id))

    def create(self, workflow_id, document, name='', description='', kind='manual', target_id=None, expected_hash=None):
        if kind not in ('manual', 'auto_safety') or not isinstance(name, str) or not isinstance(description, str):
            raise ValueError('快照参数无效。')
        graph = canvas_document(document)
        if document.get('workflowId') != workflow_id:
            raise ValueError('工作流已切换。')
        digest = content_hash(graph)
        if expected_hash is not None and digest != expected_hash:
            raise ValueError('画布内容已变化，请重新查看快照差异。')
        snapshot_id = uuid.uuid4().hex
        now = time.time_ns()
        record = {'id': snapshot_id, 'name': name.strip()[:80] or datetime.now().strftime('%Y-%m-%d %H:%M:%S'),
                  'description': description[:500], 'kind': kind, 'createdAt': now // 1000000,
                  'hash': digest, 'document': graph}
        self.storage.initialize()
        self.storage.assert_storage_writable()
        with self.storage._lock, self.storage._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            if db.execute('SELECT 1 FROM meta WHERE key IN (?, ?)',
                          ('media_workflow_tombstone:' + workflow_id, 'snapshot_workflow_tombstone:' + workflow_id)).fetchone():
                raise ValueError('工作流已删除。')
            if kind == 'auto_safety':
                recent = db.execute('SELECT content_hash FROM workflow_snapshots WHERE workflow_id=? ORDER BY created_at DESC LIMIT 1',
                                    (workflow_id,)).fetchone()
                target = db.execute('SELECT content_hash FROM workflow_snapshots WHERE workflow_id=? AND id=?',
                                    (workflow_id, target_id)).fetchone()
                if expected_hash is not None and target is None:
                    raise ValueError('目标快照已删除，请重新查看快照列表。')
                if any(row and row['content_hash'] == digest for row in (recent, target)):
                    return None
            db.execute('INSERT INTO workflow_snapshots VALUES (?, ?, ?, ?, ?, ?)',
                       (workflow_id, snapshot_id, now, kind, digest, canonical(record)))
            # Use the same owned keys as workflow documents, plus any nested
            # managed media references (including historic result slots).
            def media_keys(value):
                if isinstance(value, str) and value.startswith('media:'):
                    yield value
                elif isinstance(value, dict):
                    for child in value.values():
                        yield from media_keys(child)
                elif isinstance(value, list):
                    for child in value:
                        yield from media_keys(child)
            for key in set(media_keys(graph)):
                self.storage._restore_before_reference(db, key)
                db.execute("""INSERT OR IGNORE INTO media_asset_refs
                    SELECT 'workflow-snapshot', ?, asset_key, ? FROM assets WHERE asset_key=?""",
                           (canonical([workflow_id, snapshot_id]), now // 1000000, key))
            if kind == 'auto_safety':
                old = db.execute("""SELECT id FROM workflow_snapshots WHERE workflow_id=? AND kind='auto_safety'
                    ORDER BY created_at DESC LIMIT -1 OFFSET 5""", (workflow_id,)).fetchall()
                for row in old:
                    self._delete(db, workflow_id, row['id'])
        return self._summary(record)

    @staticmethod
    def _summary(record, current=None):
        graph = record['document']
        result = {key: value for key, value in record.items() if key != 'document'}
        result['summary'] = {'nodeCount': len(graph['nodes']), 'connectionCount': len(graph['connections']),
                             'groupCount': len(graph.get('groups', [])), 'noteCount': len(graph.get('notes', []))}
        result['summary']['resultCount'] = sum(
            len(node.get('mediaAssetKeys') or (node.get('data') or {}).get('mediaAssetKeys') or [])
            for node in graph['nodes'] if node.get('type') != 'ImageImport'
        )
        if current is not None:
            result['diff'] = difference(current, graph)
        return result

    def list(self, workflow_id, current=None):
        self.storage.initialize()
        with self.storage._connect() as db:
            rows = db.execute('SELECT record FROM workflow_snapshots WHERE workflow_id=? ORDER BY created_at DESC',
                              (workflow_id,)).fetchall()
        records = [json.loads(row['record']) for row in rows]
        return {'snapshots': [self._summary(record, current) for record in records],
                'manualLimitReached': sum(record['kind'] == 'manual' for record in records) >= 50}

    def get(self, workflow_id, snapshot_id):
        self.storage.initialize()
        with self.storage._connect() as db:
            row = db.execute('SELECT record FROM workflow_snapshots WHERE workflow_id=? AND id=?',
                             (workflow_id, snapshot_id)).fetchone()
        if row is None:
            raise ValueError('找不到工作流快照。')
        return json.loads(row['record'])

    def derive(self, workflow_id, snapshot_id, name):
        from backend.services.canvas_mcp_storage import (
            create_saved_workflow, save_saved_workflow, _owner_manifest, workflow_media_exists
        )
        from backend.services.workflow_service import delete_workflow

        # Keep the source references alive until the independent workflow owns them.
        with self.storage._lock:
            record = self.get(workflow_id, snapshot_id)
            created = create_saved_workflow(name)
            document = {**record['document'], 'workflowId': created['workflowId']}
            try:
                owners, _ = _owner_manifest(document, None)
                for owner in owners:
                    owner['assetKeys'] = [key for key in owner['assetKeys'] if workflow_media_exists(key)]
                saved = save_saved_workflow(created['workflowId'], created['revision'], document, owner_lists=owners)
                if saved.get('ownershipPending'):
                    raise ValueError('副本媒体引用未能完成保存。')
            except Exception:
                delete_workflow(created['name'])
                self.storage.release_workflow_media_references(created['workflowId'])
                raise
            return {'workflowId': saved['workflowId'], 'name': saved['name']}

    @staticmethod
    def public_summary(record):
        # Metadata is user-supplied; avoid returning file paths or obvious secrets.
        def label(value, fallback=''):
            return value if isinstance(value, str) and not re.search(
                r'[\\/]|(?:basic|bearer)\s|sk-|api[_ -]?key|token|secret|pass(?:word|wd)|pwd|authorization|密钥|密码|令牌', value, re.I
            ) else fallback
        result = {key: record[key] for key in ('id', 'kind', 'createdAt', 'summary', 'diff') if key in record}
        result['name'] = label(record.get('name'), '工作流快照')
        result['description'] = label(record.get('description'))
        return result

    def automation(self, action, workflow_id, document, args):
        if action == 'list_snapshots':
            offset, limit = args.get('offset', 0), args.get('limit', 20)
            if type(offset) is not int or offset < 0 or type(limit) is not int or not 1 <= limit <= 50:
                raise ValueError('分页参数无效。')
            current = canvas_document(document)
            snapshot_id = args.get('snapshotId')
            if snapshot_id is not None:
                if not isinstance(snapshot_id, str) or not re.fullmatch(r'[0-9a-f]{32}', snapshot_id):
                    raise ValueError('请使用快照列表中的 ID。')
                rows = [self._summary(self.get(workflow_id, snapshot_id), current)]
            else:
                rows = self.list(workflow_id, current)['snapshots']
            page = rows[offset:offset + limit]
            return {'snapshots': [self.public_summary(row) for row in page], 'total': len(rows),
                    'currentHash': content_hash(current),
                    'nextOffset': offset + len(page) if offset + len(page) < len(rows) else None}
        name = args.get('name')
        if not isinstance(name, str) or not name.strip() or len(name) > (80 if action == 'create_snapshot' else 120):
            raise ValueError('请输入有效的名称。')
        if action == 'create_snapshot':
            description = args.get('description', '')
            if not isinstance(description, str) or len(description) > 500:
                raise ValueError('快照备注无效。')
            return self.public_summary(self.create(workflow_id, document, name, description))
        if action == 'derive_snapshot':
            if not isinstance(args.get('snapshotId'), str) or not re.fullmatch(r'[0-9a-f]{32}', args['snapshotId']):
                raise ValueError('请使用快照列表中的 ID。')
            return self.derive(workflow_id, args['snapshotId'], name)
        raise ValueError('未知的快照操作。')

    def update(self, workflow_id, snapshot_id, name=None, description=None, kind=None):
        self.storage.initialize()
        self.storage.assert_storage_writable()
        with self.storage._lock, self.storage._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT record FROM workflow_snapshots WHERE workflow_id=? AND id=?',
                             (workflow_id, snapshot_id)).fetchone()
            if row is None:
                raise ValueError('找不到工作流快照。')
            record = json.loads(row['record'])
            if name is not None:
                if not isinstance(name, str) or not name.strip():
                    raise ValueError('请输入快照名称。')
                record['name'] = name.strip()[:80]
            if description is not None:
                if not isinstance(description, str):
                    raise ValueError('备注无效。')
                record['description'] = description[:500]
            if kind is not None:
                if kind != 'manual':
                    raise ValueError('只能将保护快照转为手动快照。')
                record['kind'] = kind
            db.execute('UPDATE workflow_snapshots SET kind=?, record=? WHERE workflow_id=? AND id=?',
                       (record['kind'], canonical(record), workflow_id, snapshot_id))
        return self._summary(record)

    def delete(self, workflow_id, snapshot_id):
        self.storage.initialize()
        self.storage.assert_storage_writable()
        with self.storage._lock, self.storage._connect() as db:
            self._delete(db, workflow_id, snapshot_id)

    def clear(self, workflow_id, *, deleted=False):
        self.storage.initialize()
        self.storage.assert_storage_writable()
        with self.storage._lock, self.storage._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            if deleted:
                db.execute('INSERT OR IGNORE INTO meta(key, value) VALUES(?, ?)',
                           ('snapshot_workflow_tombstone:' + workflow_id, str(int(time.time() * 1000))))
            for row in db.execute('SELECT id FROM workflow_snapshots WHERE workflow_id=?', (workflow_id,)).fetchall():
                self._delete(db, workflow_id, row['id'])


snapshots = WorkflowSnapshots(storage_service)
