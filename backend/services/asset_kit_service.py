"""Global asset collection backed by original-file and managed-media references."""
import json
import os
import time
import uuid
from pathlib import Path
from urllib.parse import urlencode, quote

from backend.services.file_import import FileImportError, file_imports
from backend.services.storage_service import storage_service


class AssetKit:
    scope = 'asset-kit'

    def __init__(self, storage, imports):
        self.storage = storage
        self.imports = imports

    def _reference(self, entry):
        return self.scope, entry['id'], entry['reference']['id']

    def _public(self, entry):
        result = {key: entry[key] for key in ('id', 'name', 'group', 'tags', 'pinned', 'kind', 'mime')}
        try:
            if 'reference' in entry:
                info = self.imports.info(*self._reference(entry))
                result.update(kind=info['kind'], mime=info['mime'], version=info['version'])
                result['available'] = True
            else:
                result['available'] = bool(self.storage.get_asset(entry['assetKey'], read_body=False))
        except FileImportError:
            result['available'] = False
        return result

    def list(self, query='', group=None):
        self.storage.initialize()
        with self.storage._connect() as db:
            entries = [json.loads(row['record']) for row in db.execute('SELECT record FROM asset_kit')]
        query = str(query).strip().casefold()
        return [self._public(entry) for entry in sorted(entries, key=lambda item: (not item['pinned'], item['name'].casefold(), item['id']))
                if (group is None or group == entry['group']) and query in ' '.join([entry['name'], *entry['tags']]).casefold()]

    def preview(self, entry_id):
        self.storage.initialize()
        with self.storage._connect() as db:
            entry = self._get(db, entry_id)
        if not self._public(entry)['available']:
            raise ValueError('素材不可用。')
        if 'reference' in entry:
            workflow, node, reference = self._reference(entry)
            info = self.imports.info(workflow, node, reference)
            return '/api/storage/file-imports/content?' + urlencode({'workflowId': workflow, 'nodeId': node, 'referenceId': reference, 'v': info['version']})
        return '/api/storage/assets/' + quote(entry['assetKey'], safe='')

    def _get(self, db, entry_id):
        row = db.execute('SELECT record FROM asset_kit WHERE id=?', (entry_id,)).fetchone()
        if not row:
            raise ValueError('素材夹条目不存在。')
        return json.loads(row['record'])

    @staticmethod
    def _metadata(entry, changes):
        for key in ('name', 'group'):
            if key in changes:
                value = changes[key]
                if not isinstance(value, str) or len(value) > 200 or (key == 'name' and not value.strip()):
                    raise ValueError('素材名称或分组无效。')
                entry[key] = value.strip()
        if 'tags' in changes:
            tags = changes['tags']
            if not isinstance(tags, list) or len(tags) > 50 or any(not isinstance(tag, str) or len(tag)>100 for tag in tags):
                raise ValueError('素材标签无效。')
            entry['tags'] = list(dict.fromkeys(tag.strip() for tag in tags if tag.strip()))
        if 'pinned' in changes:
            if not isinstance(changes['pinned'], bool):
                raise ValueError('收藏状态无效。')
            entry['pinned'] = changes['pinned']

    @staticmethod
    def _identity(path):
        return 'file:' + os.path.normcase(str(Path(path).absolute()))

    def add(self, *, path=None, asset_key=None, source=None, **metadata):
        if source is not None:
            path = str(self.imports._path(source['workflowId'], source['nodeId'], source['referenceId']))
        if bool(path) == bool(asset_key):
            raise ValueError('请选择原文件或受管媒体。')
        self.storage.initialize()
        self.storage.assert_storage_writable()
        identity = self._identity(path) if path else 'asset:' + asset_key
        entry_id = uuid.uuid4().hex
        with self.storage._lock, self.storage._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            existing = db.execute('SELECT record FROM asset_kit WHERE identity=?', (identity,)).fetchone()
            if existing:
                return {'entry': self._public(json.loads(existing['record'])), 'duplicate': True}
            if path:
                reference = self.imports.register(self.scope, entry_id, path)
                entry = {'reference': reference, 'name': reference['name'], 'kind': reference['kind'], 'mime': reference['mime']}
            else:
                self.storage._restore_before_reference(db, asset_key)
                asset = db.execute('SELECT * FROM assets WHERE asset_key=?', (asset_key,)).fetchone()
                if not asset or asset['kind'] != 'media':
                    raise ValueError('受管媒体不存在。')
                mime = asset['mime_type']
                kind = 'image' if mime.startswith('image/') else 'video' if mime.startswith('video/') else 'file'
                entry = {'assetKey': asset_key, 'name': '画布素材', 'kind': kind, 'mime': mime}
                db.execute('INSERT INTO media_asset_refs VALUES (?, ?, ?, ?)', (self.scope, entry_id, asset_key, int(time.time()*1000)))
            entry.update(id=entry_id, group='', tags=[], pinned=False)
            self._metadata(entry, metadata)
            db.execute('INSERT INTO asset_kit VALUES (?, ?, ?)', (entry_id, identity, json.dumps(entry, ensure_ascii=False)))
        return {'entry': self._public(entry), 'duplicate': False}

    def add_history(self, identifier, version, **metadata):
        from backend.services.media_library import MediaLibrary
        if not isinstance(identifier, int) or not isinstance(version, str) or not version:
            raise ValueError('请选择当前历史图片。')
        library = MediaLibrary(self.storage)
        with self.storage._lock:
            row = library._current_row(identifier, verify=True)
            if not row or not row['mime'].startswith('image/') or library._version(row) != version:
                raise ValueError('历史图片已变化，请重新选择。')
            path = library._path(row)
            self.storage.initialize()
            with self.storage._connect() as db:
                asset = db.execute("SELECT asset_key FROM assets WHERE kind='media' AND sha256=? LIMIT 1", (row['digest'],)).fetchone()
            if asset and self.storage.get_asset(asset['asset_key'], read_body=False):
                return self.add(asset_key=asset['asset_key'], **metadata)
            return self.add(path=path, **metadata)

    def update(self, entry_id, *, path=None, **metadata):
        self.storage.initialize()
        self.storage.assert_storage_writable()
        old_reference = None
        with self.storage._lock, self.storage._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            entry = self._get(db, entry_id)
            self._metadata(entry, metadata)
            if path is not None:
                if 'reference' not in entry:
                    raise ValueError('受管媒体无需重新定位。')
                identity = self._identity(path)
                if db.execute('SELECT 1 FROM asset_kit WHERE identity=? AND id<>?', (identity, entry_id)).fetchone():
                    raise ValueError('已在素材夹中。')
                old_reference = self._reference(entry)
                reference = self.imports.register(self.scope, entry_id, path)
                entry.update(reference=reference, kind=reference['kind'], mime=reference['mime'])
                db.execute('UPDATE asset_kit SET identity=? WHERE id=?', (identity, entry_id))
            db.execute('UPDATE asset_kit SET record=? WHERE id=?', (json.dumps(entry, ensure_ascii=False), entry_id))
        if old_reference:
            self.imports.release(*old_reference)
        return self._public(entry)

    def prepare(self, entry_id, workflow_id, node_id):
        self.storage.initialize()
        with self.storage._lock, self.storage._connect() as db:
            entry = self._get(db, entry_id)
            if 'reference' in entry:
                path = self.imports._path(*self._reference(entry))
                return {'fileImport': self.imports.register(workflow_id, node_id, path)}
            asset = self.storage.get_asset(entry['assetKey'], read_body=False)
            if not asset:
                raise ValueError('素材不可用。')
            path = Path(self.storage.assets_dir).joinpath(*asset[0]['relative_path'].split('/'))
            reference = self.imports.register(workflow_id, node_id, str(path))
            if '/' not in entry['name'] and '\\' not in entry['name']:
                reference['name'] = entry['name']
            return {'assetKey': entry['assetKey'], 'fileImport': reference}

    def delete(self, entry_id):
        self.storage.initialize()
        self.storage.assert_storage_writable()
        with self.storage._lock, self.storage._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            entry = self._get(db, entry_id)
            db.execute('DELETE FROM asset_kit WHERE id=?', (entry_id,))
            db.execute('DELETE FROM media_asset_refs WHERE owner_type=? AND owner_id=?', (self.scope, entry_id))
        if 'reference' in entry:
            self.imports.release(*self._reference(entry))
        self.storage.cleanup_unreferenced_media_assets()


def asset_kit():
    return AssetKit(storage_service, file_imports())


def is_managed_file_reference(workflow_id, node_id, reference_id):
    """Managed media may be read using the same file-import ports as original files."""
    try:
        path = file_imports()._path(workflow_id, node_id, reference_id)
        relative = path.relative_to(Path(storage_service.assets_dir).absolute()).as_posix()
    except (FileImportError, ValueError, OSError):
        return False
    storage_service.initialize()
    with storage_service._connect() as db:
        return bool(db.execute("SELECT 1 FROM assets WHERE relative_path=? AND kind='media'", (relative,)).fetchone())
