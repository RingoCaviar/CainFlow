"""Named canvas milestones and their durable media references."""
import hashlib
import json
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

    def create(self, workflow_id, document, name='', description='', kind='manual', target_id=None):
        if kind not in ('manual', 'auto_safety') or not isinstance(name, str) or not isinstance(description, str):
            raise ValueError('快照参数无效。')
        graph = canvas_document(document)
        if document.get('workflowId') != workflow_id:
            raise ValueError('工作流已切换。')
        digest = content_hash(graph)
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
