"""Directory-backed history. Originals are independent of the disposable media cache."""
import base64
import hashlib
import json
import mimetypes
import os
import re
import sqlite3
import stat
import tempfile
import time
import uuid
from contextlib import ExitStack, contextmanager

from backend.services.file_change_time import file_change_time
from backend.services.history_file_delete import RECOVERY_DIR_PREFIX, delete_verified_file
from backend.services.storage_service import StorageError
from backend.services.svg_image import SVG_MIME, validate_static_svg


IMAGE_EXTENSIONS = {'.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif', '.svg'}
VIDEO_EXTENSIONS = {'.mp4', '.webm', '.mov', '.m4v', '.mkv', '.avi'}
MIME_EXTENSIONS = {'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif',
                   'image/bmp': '.bmp', 'image/avif': '.avif', SVG_MIME: '.svg', 'video/mp4': '.mp4', 'video/webm': '.webm',
                   'video/quicktime': '.mov', 'video/x-matroska': '.mkv', 'video/x-msvideo': '.avi'}


def _file_id(info):
    return f"{info.st_dev}:{info.st_ino}:{getattr(info, 'st_birthtime_ns', 0)}"


def _change_stamp(file, info):
    changed = file_change_time(file, info)
    if not changed or not info.st_ino:
        return None
    return f'{info.st_dev}:{info.st_ino}:{info.st_size}:{info.st_mtime_ns}:{changed}'


class MediaLibrary:
    def __init__(self, storage):
        self.storage = storage
        self.database = storage.database_path + '.library'

    @contextmanager
    def _db(self):
        self.storage.initialize()
        db = sqlite3.connect(self.database, timeout=30)
        db.row_factory = sqlite3.Row
        try:
            db.execute('CREATE TABLE IF NOT EXISTS files (id INTEGER PRIMARY KEY, root TEXT NOT NULL, path TEXT NOT NULL, metadata TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER, mtime INTEGER, digest TEXT, status TEXT NOT NULL, UNIQUE(root,path))')
            yield db
            db.commit()
        except Exception:
            db.rollback()
            raise
        finally:
            db.close()

    def _root(self):
        return os.path.normcase(os.path.realpath(self.storage.get_export_directory()))

    @staticmethod
    def _linked(path):
        info = os.lstat(path)
        return stat.S_ISLNK(info.st_mode) or bool(getattr(info, 'st_file_attributes', 0) & 0x400)

    def _path(self, row):
        root = row['root']
        path = os.path.abspath(os.path.join(root, row['path']))
        if os.path.commonpath([root, path]) != root or path == root:
            raise ValueError('文件路径超出保存目录')
        current = path
        while current != root:
            if self._linked(current):
                raise ValueError('不读取或删除目录链接中的文件')
            current = os.path.dirname(current)
        if not os.path.isfile(path):
            raise FileNotFoundError(path)
        return path

    def _discard_uncommitted_file(self, destination, published, digest):
        def verify(file):
            if (_file_id(published) != _file_id(os.fstat(file.fileno()))
                    or hashlib.file_digest(file, 'sha256').hexdigest() != digest):
                raise ValueError('归档文件已被替换，保留当前文件')
        try:
            delete_verified_file(destination, verify, retain=False)
        except (OSError, ValueError):
            pass  # Leave externally replaced files alone.

    def save(self, entry, body, *, rollback_on_error=False):
        self.storage.assert_storage_writable()
        if not body:
            raise ValueError('媒体内容为空，未保存')
        mime = str(entry.get('mimeType') or '').split(';')[0].lower()
        extension = MIME_EXTENSIONS.get(mime)
        if not extension:
            raise ValueError('不支持的媒体文件格式')
        if mime == SVG_MIME:
            validate_static_svg(body)
        identifier = int(entry.get('id') or 0)
        digest = hashlib.sha256(body).hexdigest()
        metadata = {key: value for key, value in entry.items() if key not in {
            'image', 'video', 'videoBlob', 'thumb', 'fileUrl', 'directory', 'relativePath', '_imageDigest', '_imageStamp', '_imageFileId'}}
        metadata.update(timestamp=entry.get('timestamp') or int(time.time() * 1000), mediaType='video' if mime.startswith('video/') else 'image')
        with self.storage._lock, ExitStack() as rollback:
            root = self._root()
            os.makedirs(root, exist_ok=True)
            with self._db() as db:
                # Reserve new identities atomically across clients/processes. Keep
                # explicit IDs for legacy migration and idempotent replay checks.
                db.execute('BEGIN IMMEDIATE')
                if not identifier:
                    highest = db.execute('SELECT COALESCE(MAX(id), 0) FROM files').fetchone()[0]
                    identifier = max(int(time.time() * 1000000), highest + 1)
                metadata['id'] = identifier
                row = db.execute('SELECT * FROM files WHERE id=?', (identifier,)).fetchone()
                if row:
                    if row['digest'] != digest or row['status'] == 'deleted':
                        raise ValueError('保存请求已失效，请重试')
                    if row['status'] == 'ready':
                        path = self._path(row)
                        with open(path, 'rb') as file:
                            if hashlib.sha256(file.read()).hexdigest() != digest:
                                raise ValueError('已保存文件发生变化')
                        return self._item(self._refresh_media(db, row))
                    root = row['root']
                    filename = row['path']
                else:
                    prefix = re.sub(r'[<>:"/\\|?*\x00-\x1f]', '_', str(entry.get('prompt') or '')).strip(' .')[:60] if entry.get('usePromptFilename') else ''
                    filename = f'{prefix or "CainFlow"}-{identifier}{extension}'
                    while os.path.lexists(os.path.join(root, filename)):
                        filename = f'CainFlow-{identifier}-{uuid.uuid4().hex[:8]}{extension}'
                    db.execute('INSERT INTO files(id,root,path,metadata,mime,digest,status) VALUES(?,?,?,?,?,?,?)',
                               (identifier, root, filename, json.dumps(metadata, ensure_ascii=False), mime, digest, 'pending'))
            destination = os.path.join(root, filename)
            published = None
            if os.path.lexists(destination):
                self._path({'root': root, 'path': filename})
                with open(destination, 'rb') as file:
                    if hashlib.sha256(file.read()).hexdigest() != digest:
                        raise ValueError('迁移目标已被其他文件占用，原文件保留')
            else:
                descriptor, temporary = tempfile.mkstemp(prefix='.cainflow-', suffix='.part', dir=root)
                try:
                    with os.fdopen(descriptor, 'wb') as file:
                        file.write(body)
                        file.flush()
                        os.fsync(file.fileno())
                    with open(temporary, 'rb') as file:
                        if hashlib.sha256(file.read()).hexdigest() != digest:
                            raise OSError('写入校验失败')
                        published = os.fstat(file.fileno())
                    # Same-directory hard link publishes atomically and never overwrites an existing file.
                    if os.name == 'nt':
                        # Windows rename is atomic, refuses existing destinations and works on FAT/exFAT.
                        os.rename(temporary, destination)
                    else:
                        os.link(temporary, destination)
                    if rollback_on_error:
                        rollback.callback(self._discard_uncommitted_file, destination, published, digest)
                finally:
                    if os.path.exists(temporary):
                        os.unlink(temporary)
            info = os.stat(destination)
            with self._db() as db:
                db.execute("UPDATE files SET status='ready',size=?,mtime=? WHERE id=?", (info.st_size, info.st_mtime_ns, identifier))
                row = db.execute('SELECT * FROM files WHERE id=?', (identifier,)).fetchone()
                row = self._refresh_media(db, row)
                fingerprint = json.loads(row['metadata'])
                if fingerprint['_imageDigest'] != digest or (published is not None
                        and fingerprint['_imageFileId'] != _file_id(published)):
                    raise ValueError('生成结果写入期间原文件已变化')
            item = self._item(row)
            rollback.pop_all()
            return item

    def migrate_legacy(self):
        failures = []
        with self._db() as db:
            completed = {row['id'] for row in db.execute("SELECT id FROM files WHERE status != 'pending'")}
        for entry in self.storage.list_history():
            if entry['id'] in completed:
                continue
            try:
                asset = self.storage.get_asset(entry.get('videoAssetKey') or entry.get('imageAssetKey'))
                if not asset:
                    raise FileNotFoundError('旧历史原文件缺失')
                info, body = asset
                self.save({**entry, 'mimeType': info['mime_type']}, body)
            except (OSError, ValueError, StorageError) as error:
                failures.append({'id': entry['id'], 'message': str(error)})
        return failures

    @staticmethod
    def _version(row, metadata=None):
        version = f"{row['size']}:{row['mtime']}"
        data = metadata if metadata is not None else json.loads(row['metadata'])
        identity = f"{data['_imageFileId']}:{data['_imageDigest']}".encode('ascii')
        return f'{version}:{hashlib.sha256(identity).hexdigest()}'

    def _refresh_media(self, db, row, *, verify=False):
        path = self._path(row)
        metadata = json.loads(row['metadata'])
        with open(path, 'rb') as file:
            before = os.fstat(file.fileno())
            file_id = _file_id(before)
            stamp = _change_stamp(file, before)
            cached = not verify and stamp and metadata.get('_imageStamp') == stamp and metadata.get('_imageDigest')
            digest = cached or hashlib.file_digest(file, 'sha256').hexdigest()
            info = os.stat(path)
            if (not os.path.samestat(before, info) or (before.st_size, before.st_mtime_ns) != (info.st_size, info.st_mtime_ns)
                    or stamp != _change_stamp(file, os.fstat(file.fileno()))):
                raise ValueError('文件已变化，请重新选择历史图片')
        old_digest = metadata.get('_imageDigest') or row['digest']
        changed = ((row['size'], row['mtime']) != (info.st_size, info.st_mtime_ns)
                   or old_digest is not None and old_digest != digest
                   or metadata.get('_imageFileId', file_id) != file_id)
        if (not changed and metadata.get('_imageDigest') == digest and metadata.get('_imageStamp') == stamp
                and metadata.get('_imageFileId') == file_id):
            return row
        if changed:
            # A replacement detected only by fingerprint must keep the sort key used to select this page.
            same_stat = (row['size'], row['mtime']) == (info.st_size, info.st_mtime_ns)
            metadata = {'timestamp': metadata['timestamp']} if same_stat and metadata.get('timestamp') else {}
        metadata.update(_imageDigest=digest, _imageStamp=stamp, _imageFileId=file_id)
        updated = db.execute("UPDATE files SET metadata=?, size=?, mtime=?, digest=? "
                             "WHERE id=? AND status='ready' AND metadata=? AND size=? AND mtime=?",
                             (json.dumps(metadata, ensure_ascii=False), info.st_size, info.st_mtime_ns,
                              None if changed else row['digest'], row['id'], row['metadata'], row['size'], row['mtime']))
        latest = db.execute("SELECT * FROM files WHERE id=? AND status='ready'", (row['id'],)).fetchone()
        if latest is None:
            raise FileNotFoundError(path)
        if not updated.rowcount:
            # The UPDATE has acquired the SQLite write lock. Recompute with the
            # concurrent writer's note/thumbnail and current file identity.
            return self._refresh_media(db, latest, verify=verify)
        return latest

    def _item(self, row, thumbnail_urls=False):
        metadata = json.loads(row['metadata'])
        media_type = 'video' if row['mime'].startswith('video/') else 'image'
        url = f"/api/storage/library/{row['id']}/file"
        version = self._version(row, metadata)
        metadata.pop('_imageDigest', None)
        metadata.pop('_imageStamp', None)
        metadata.pop('_imageFileId', None)
        metadata.update(fileVersion=version, id=row['id'], mediaType=media_type, fileUrl=url, directory=row['root'], relativePath=row['path'],
                        timestamp=metadata.get('timestamp') or row['mtime'] // 1000000,
                        videoMimeType=row['mime'] if media_type == 'video' else '', videoSizeBytes=row['size'] if media_type == 'video' else 0)
        # Directory originals are authoritative; cached media identities never replace them.
        if thumbnail_urls:
            if metadata.pop('thumb', ''):
                metadata['thumbUrl'] = f"/api/storage/library/{row['id']}/thumbnail?v={version}"
        else:
            metadata['thumb'] = metadata.get('thumb', '')
        metadata['hasImage'] = media_type == 'image'
        metadata['hasVideo'] = media_type == 'video'
        metadata['imageAssetKey'] = ''
        metadata['videoAssetKey'] = ''
        metadata['videoUrl'] = url if media_type == 'video' else ''
        metadata['thumbAssetKey'] = ''
        return metadata

    def list(self, limit=0):
        return self.list_page(limit)['items']

    def _scan_files(self, root):
        # DirEntry reuses filesystem metadata, including on Windows, without
        # separate lstat/stat calls for every entry. Never follow reparse points.
        pending = [root]
        while pending:
            directory = pending.pop()
            with os.scandir(directory) as entries:
                for entry in entries:
                    info = entry.stat(follow_symlinks=False)
                    if stat.S_ISLNK(info.st_mode) or getattr(info, 'st_file_attributes', 0) & 0x400:
                        continue
                    if stat.S_ISDIR(info.st_mode):
                        if not entry.name.startswith(RECOVERY_DIR_PREFIX):
                            pending.append(entry.path)
                    elif stat.S_ISREG(info.st_mode) and os.path.splitext(entry.name)[1].lower() in IMAGE_EXTENSIONS | VIDEO_EXTENSIONS:
                        yield os.path.relpath(entry.path, root), info

    def list_page(self, limit=0, thumbnail_urls=False, *, offset=0, image_only=False, filter_id=None):
        root = self._root()
        if not os.path.isdir(root):
            raise FileNotFoundError('保存目录不存在或暂时不可访问')
        with self.storage._lock, self._db() as db:
            known = {row['path']: row for row in db.execute(
                "SELECT id,path,status,size,mtime,mime,json_extract(metadata,'$.timestamp') AS timestamp FROM files WHERE root=?", (root,))}
            inserts, updates, tombstones, visible = [], [], [], []
            for relative, info in self._scan_files(root):
                row = known.get(relative)
                if row and row['status'] == 'pending':
                    continue
                if not row or row['status'] == 'deleted':
                    identifier = -int(uuid.uuid4().hex[:13], 16)
                    extension = os.path.splitext(relative)[1].lower()
                    mime = SVG_MIME if extension == '.svg' else mimetypes.guess_type(relative)[0]
                    mime = mime or ('video/mp4' if extension in VIDEO_EXTENSIONS else 'image/png')
                    if row:
                        tombstones.append((relative + '.deleted-' + str(row['id']), row['id']))
                    inserts.append((identifier, root, relative, '{}', mime, info.st_size, info.st_mtime_ns))
                    timestamp = info.st_mtime_ns // 1000000
                else:
                    identifier = row['id']
                    mime = row['mime']
                    changed = row['size'] != info.st_size or row['mtime'] != info.st_mtime_ns
                    if changed:
                        updates.append(('{}', info.st_size, info.st_mtime_ns, identifier))
                    timestamp = (row['timestamp'] if not changed else None) or info.st_mtime_ns // 1000000
                if (not image_only or mime.startswith('image/')) and (filter_id is None or identifier == filter_id):
                    visible.append((timestamp, identifier))
            db.executemany('UPDATE files SET path=? WHERE id=?', tombstones)
            db.executemany("INSERT INTO files(id,root,path,metadata,mime,size,mtime,status) VALUES(?,?,?,?,?,?,?,'ready')", inserts)
            db.executemany('UPDATE files SET metadata=?,size=?,mtime=?,digest=NULL WHERE id=?', updates)
            visible.sort(reverse=True)
            selected = visible[offset:offset + limit] if limit > 0 else visible[offset:]
            ids = [identifier for _, identifier in selected]
            rows = {}
            for start in range(0, len(ids), 500):
                batch = ids[start:start + 500]
                rows.update((row['id'], row) for row in db.execute(
                    'SELECT * FROM files WHERE id IN (' + ','.join('?' for _ in batch) + ')', batch))
            items = []
            for identifier in ids:
                try:
                    items.append(self._item(self._refresh_media(db, rows[identifier]), thumbnail_urls))
                except (OSError, ValueError):
                    continue  # An unavailable original must not hide other entries.
            end = offset + len(ids)
            return {'items': items, 'count': len(visible) if limit else len(visible) - (len(ids) - len(items)),
                    'nextOffset': end if end < len(visible) else None}

    def _current_row(self, identifier, *, verify=False):
        with self._db() as db:
            row = db.execute("SELECT * FROM files WHERE id=? AND status='ready'", (int(identifier),)).fetchone()
            if not row or row['root'] != self._root():
                return None
            try:
                self._path(row)
                return self._refresh_media(db, row, verify=verify)
            except FileNotFoundError:
                return None

    def get(self, identifier, *, verify=False):
        with self.storage._lock:
            row = self._current_row(identifier, verify=verify)
            return self._item(row) if row else None

    def read(self, identifier, version=None):
        with self.storage._lock:
            row = self._current_row(identifier)
            if not row:
                return None
            if version is not None and version != self._version(row):
                raise ValueError('文件已变化，请重新选择历史图片')
            path = self._path(row)
            with open(path, 'rb') as file:
                before = os.fstat(file.fileno())
                metadata = json.loads(row['metadata'])
                if version and row['mime'].startswith('image/') and metadata['_imageFileId'] != _file_id(before):
                    raise ValueError('文件已变化，请重新选择历史图片')
                stamp = _change_stamp(file, before)

                def check_version():
                    if version is None:
                        return
                    info = os.fstat(file.fileno())
                    if ((info.st_size, info.st_mtime_ns) != (row['size'], row['mtime'])
                            or not os.path.samestat(info, os.stat(path)) or stamp != _change_stamp(file, info)):
                        raise ValueError('文件已变化，请重新选择历史图片')
                check_version()
                body = file.read()
                check_version()
                if version and row['mime'].startswith('image/'):
                    digest = hashlib.sha256(body).hexdigest()
                    if digest != metadata['_imageDigest']:
                        self._current_row(identifier, verify=True)
                        raise ValueError('文件已变化，请重新选择历史图片')
                    file.seek(0)
                    if hashlib.file_digest(file, 'sha256').hexdigest() != digest:
                        self._current_row(identifier, verify=True)
                        raise ValueError('文件已变化，请重新选择历史图片')
                    check_version()
                if row['mime'] == SVG_MIME:
                    validate_static_svg(body)
                return row['mime'], body

    def read_thumbnail(self, identifier, version):
        with self.storage._lock:
            row = self._current_row(identifier, verify=True)
            if not row or version != self._version(row):
                return None
            info = os.stat(self._path(row))
            if (info.st_size, info.st_mtime_ns) != (row['size'], row['mtime']):
                return None
            source = json.loads(row['metadata']).get('thumb') or ''
            match = re.fullmatch(r'data:(image/(?:webp|jpeg|png));base64,(.+)', source)
            if match:
                return match.group(1), base64.b64decode(match.group(2), validate=True)
            return None

    def _update_versioned_metadata(self, row, fields):
        metadata = json.loads(row['metadata'])
        paths = ','.join('?,?' for _ in fields)
        values = []
        for name, value in fields.items():
            values.extend(('$.' + name, value))
        with self._db() as db:
            result = db.execute(f"UPDATE files SET metadata=json_set(metadata,{paths}) "
                                "WHERE id=? AND root=? AND status='ready' AND size=? AND mtime=? "
                                "AND json_extract(metadata,'$._imageFileId') IS ? "
                                "AND json_extract(metadata,'$._imageDigest') IS ?",
                                (*values, row['id'], row['root'], row['size'], row['mtime'],
                                 metadata.get('_imageFileId'), metadata.get('_imageDigest')))
            if result.rowcount != 1:
                raise ValueError('文件已变化，请刷新历史后重新选择图片')

    def update_thumbnail(self, identifier, thumb, version=None):
        if not isinstance(thumb, str) or len(thumb) > 700000 or not thumb.startswith(('data:image/webp;base64,', 'data:image/jpeg;base64,', 'data:image/png;base64,')):
            raise ValueError('缩略图格式无效')
        body = base64.b64decode(thumb.split(',', 1)[1], validate=True)
        with self.storage._lock:
            row = self._current_row(identifier, verify=True)
            if not row:
                raise ValueError('文件不存在，请刷新历史')
            info = os.stat(self._path(row))
            if version != self._version(row) or (info.st_size, info.st_mtime_ns) != (row['size'], row['mtime']):
                raise ValueError('文件已变化，请刷新历史')
            self._update_versioned_metadata(row, {'thumb': thumb, 'thumbSizeBytes': len(body)})

    def set_note(self, identifier, note, version):
        self.storage.assert_storage_writable()
        if type(identifier) is not int or not 0 < abs(identifier) <= 2**53 - 1:
            raise ValueError('历史图片 ID 无效')
        if not isinstance(note, str) or len(note.strip()) > 80 or any(ord(char) < 32 or ord(char) == 127 for char in note):
            raise ValueError('备注必须是 80 字以内的单行文字')
        note = note.strip()
        if not isinstance(version, str) or not re.fullmatch(r'[0-9]{1,20}:-?[0-9]{1,20}(?::[0-9a-f]{64})?', version):
            raise ValueError('请提供本次读取的历史图片版本')
        with self.storage._lock:
            row = self._current_row(identifier, verify=True)
            if not row or not row['mime'].startswith('image/'):
                raise ValueError('当前保存目录中找不到这张历史图片')
            try:
                info = os.stat(self._path(row))
            except OSError as error:
                raise ValueError('历史图片不可用，请刷新历史后重试') from error
            if version != self._version(row) or (info.st_size, info.st_mtime_ns) != (row['size'], row['mtime']):
                raise ValueError('文件已变化，请刷新历史后重新选择图片')
            self._update_versioned_metadata(row, {'note': note})
            return {'id': identifier, 'fileVersion': version, 'note': note}

    def delete(self, identifier, version=None, *, archive_rollback=False):
        with self.storage._lock:
            row = self._current_row(identifier, verify=True)
            if not row:
                return False
            path = self._path(row)
            if version != self._version(row):
                raise ValueError('文件已变化，请刷新历史后重新确认删除')
            metadata = json.loads(row['metadata'])

            def verify(file):
                info = os.fstat(file.fileno())
                if (not stat.S_ISREG(info.st_mode) or getattr(info, 'st_file_attributes', 0) & 0x400
                        or (info.st_size, info.st_mtime_ns) != (row['size'], row['mtime'])):
                    raise ValueError('文件已变化，请刷新历史后重新确认删除')
                if (_file_id(info) != metadata['_imageFileId']
                        or hashlib.file_digest(file, 'sha256').hexdigest() != metadata['_imageDigest']):
                    raise ValueError('文件已变化，请刷新历史后重新确认删除')

            delete_verified_file(path, verify, retain=not archive_rollback)
            with self._db() as db:
                db.execute("UPDATE files SET status='deleted' WHERE id=?", (int(identifier),))
            # Only release the history cache owner. Other workflow/undo owners remain valid.
            self.storage.delete_history(identifier)
            return True
