import base64
import codecs
import hashlib
import mimetypes
import os
import sqlite3
import stat
import threading
import time
import uuid
from collections import OrderedDict
from contextlib import closing, contextmanager
from pathlib import Path

from backend import config
from backend.services.file_change_time import file_change_time


if os.name == 'nt':
    import ctypes
    import msvcrt
    from ctypes import wintypes

    _kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    _create_file = _kernel.CreateFileW
    _create_file.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p,
                             wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    _create_file.restype = wintypes.HANDLE
    _close_handle = _kernel.CloseHandle
    _close_handle.argtypes = [wintypes.HANDLE]
    _invalid_handle = wintypes.HANDLE(-1).value
    _generic_read = 0x80000000
    _share_read_write_delete = 7
    _open_existing = 3
    _normal_file = 0x80


def _open_original_bytes(path):
    if os.name != 'nt':
        return path.open('rb')
    # The Windows CRT drops the sharing-violation code from its Python exception.
    handle = _create_file(str(path), _generic_read, _share_read_write_delete, None, _open_existing, _normal_file, None)
    if handle == _invalid_handle:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        fd = msvcrt.open_osfhandle(handle, os.O_RDONLY | os.O_BINARY)
    except OSError:
        _close_handle(handle)
        raise
    try:
        return os.fdopen(fd, 'rb')
    except OSError:
        os.close(fd)
        raise


MAX_TEXT_BYTES = 4 * 1024 * 1024
TEXT_EXTENSIONS = {'.md', '.markdown', '.txt'}
IMAGE_MIME = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
    '.gif': 'image/gif', '.avif': 'image/avif', '.bmp': 'image/bmp', '.svg': 'image/svg+xml',
}
AUDIO_MIME = {'.mp3': 'audio/mpeg', '.wav': 'audio/wav'}
VIDEO_MIME = {'.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
              '.m4v': 'video/mp4', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo'}
MAX_IMAGE_BYTES = 24 * 1024 * 1024
WINDOWS_EXECUTABLE_EXTENSIONS = {
    '.exe', '.com', '.bat', '.cmd', '.ps1', '.psm1', '.vbs', '.vbe', '.js', '.jse',
    '.ws', '.wsf', '.wsh', '.msi', '.msp', '.msix', '.appinstaller', '.scr', '.pif', '.cpl',
    '.msc', '.hta', '.reg', '.lnk', '.url', '.appref-ms',
}


STREAM_BLOCK_SIZE = 128 * 1024
_DIGEST_BYTES = hashlib.sha256().digest_size
_versions = OrderedDict()
_MANIFEST_BUDGET = 32 * 1024 * 1024
_MAX_BLOCKS_PER_FILE = 32768  # At most 1 MiB of SHA-256 proofs per original.
_block_manifests = OrderedDict()
_fingerprint_lock = threading.Lock()


def _verification_block_size(size):
    blocks = max(1, (size + STREAM_BLOCK_SIZE - 1) // STREAM_BLOCK_SIZE)
    return STREAM_BLOCK_SIZE * ((blocks + _MAX_BLOCKS_PER_FILE - 1) // _MAX_BLOCKS_PER_FILE)


def _version_prefix(info):
    return f'{info.st_dev:x}-{info.st_ino:x}-{info.st_size:x}-{info.st_mtime_ns:x}-'


def _cache_key(source, info):
    changed = file_change_time(source, info)
    return (_version_prefix(info), changed) if changed and info.st_ino else None


def _forget_fingerprint(source):
    key = _cache_key(source, os.fstat(source.fileno()))
    with _fingerprint_lock:
        _versions.pop(key, None)
        _block_manifests.pop(key, None)


def file_import_version(source, info, block_digests=None, *, refresh=False):
    key = _cache_key(source, info)
    with _fingerprint_lock:
        version = _versions.get(key)
        if not refresh and version and (block_digests is None or key in _block_manifests):
            _versions.move_to_end(key)
            if block_digests is not None:
                block_digests.extend(_block_manifests[key])
                _block_manifests.move_to_end(key)
            return version

    digest = hashlib.sha256()
    block_size = _verification_block_size(info.st_size)
    hashes = bytearray() if block_digests is not None or key else None
    try:
        source.seek(0)
        remaining = info.st_size
        while remaining:
            size = min(remaining, block_size)
            block = source.read(size)
            if len(block) != size:
                raise FileImportError('原文件在读取期间发生变化，请重跑。', 'changed')
            digest.update(block)
            if hashes is not None:
                hashes.extend(hashlib.sha256(block).digest())
            remaining -= size
        after = os.fstat(source.fileno())
        if _version_prefix(info) != _version_prefix(after) or key != _cache_key(source, after):
            raise FileImportError('原文件在读取期间发生变化，请重跑。', 'changed')
    finally:
        source.seek(0)
    version = _version_prefix(info) + digest.hexdigest()
    # Cache settled files for preview polling and video ranges. Delivery still checks actual bytes.
    if key and time.time_ns() - key[1] > 2_000_000_000:
        with _fingerprint_lock:
            _versions[key] = version
            _versions.move_to_end(key)
            if len(_versions) > 4096:
                expired, _ = _versions.popitem(last=False)
                _block_manifests.pop(expired, None)
            _block_manifests[key] = bytes(hashes)
            _block_manifests.move_to_end(key)
            # A small video costs only a few digests. Bound their combined memory,
            # so opening another preview need not evict a useful manifest.
            used = sum(map(len, _block_manifests.values()))
            while used > _MANIFEST_BUDGET:
                _, evicted = _block_manifests.popitem(last=False)
                used -= len(evicted)
    if block_digests is not None:
        block_digests.extend(hashes)
    return version


def verified_stream_range(source, block_digests, first, last, original_size):
    block_size = _verification_block_size(original_size)
    position = first - first % block_size
    source.seek(position)
    while position <= last:
        block = source.read(block_size)
        offset = position // block_size * _DIGEST_BYTES
        if not block or hashlib.sha256(block).digest() != block_digests[offset:offset + _DIGEST_BYTES]:
            _forget_fingerprint(source)
            return
        yield block[max(0, first - position):last - position + 1]
        position += len(block)


class FileImportError(ValueError):
    def __init__(self, message, code='unavailable'):
        super().__init__(message)
        self.code = code


class FileImports:
    def __init__(self, directory):
        self.directory = Path(directory)
        self.database = self.directory / 'file-imports.db'

    def _connect(self):
        self.directory.mkdir(parents=True, exist_ok=True)
        connection = sqlite3.connect(self.database)
        connection.execute('''CREATE TABLE IF NOT EXISTS file_imports (
            id TEXT PRIMARY KEY, workflow TEXT NOT NULL, node TEXT NOT NULL, path TEXT NOT NULL
        )''')
        return connection

    def register(self, workflow, node, path):
        if not all(isinstance(value, str) and 0 < len(value) <= 200 for value in (workflow, node)):
            raise FileImportError('无法确定文件所关联的工作流或节点。')
        path, info = self.inspect(path)
        reference = uuid.uuid4().hex
        with closing(self._connect()) as connection, connection:
            connection.execute('INSERT INTO file_imports VALUES (?, ?, ?, ?)', (reference, workflow, node, str(path)))
        return {'id': reference, **info}

    def inspect(self, path):
        try:
            path = Path(path).absolute()
            if path.resolve() != path:
                raise FileImportError('请拖入原文件本身。')
        except (OSError, ValueError) as error:
            raise FileImportError('找不到原文件或无法访问。') from error
        if not path.is_file():
            raise FileImportError('请选择可读取的普通文件。')
        try:
            with _open_original_bytes(path) as source:
                snapshot = os.fstat(source.fileno())
                info = self._info(path, snapshot, file_import_version(source, snapshot, refresh=True))
        except OSError as error:
            raise FileImportError('无法读取所选文件。') from error
        return path, info

    def release(self, workflow, node, reference):
        if not self.database.is_file():
            return
        with closing(self._connect()) as connection, connection:
            connection.execute('DELETE FROM file_imports WHERE id=? AND workflow=? AND node=?',
                               (reference, workflow, node))

    @staticmethod
    def _info(path, info, version):
        suffix = path.suffix.lower()
        kind = ('text' if suffix in TEXT_EXTENSIONS else 'image' if suffix in IMAGE_MIME
                else 'video' if suffix in VIDEO_MIME else 'audio' if suffix in AUDIO_MIME else 'file')
        mime = IMAGE_MIME.get(suffix) or VIDEO_MIME.get(suffix) or AUDIO_MIME.get(suffix) or (
            'text/plain' if kind == 'text' else mimetypes.guess_type(path.name)[0] or 'application/octet-stream'
        )
        return {
            'name': path.name, 'kind': kind, 'mime': mime, 'size': info.st_size,
            'version': version,
        }

    def _path(self, workflow, node, reference):
        if not self.database.is_file():
            raise FileImportError('找不到文件关联。')
        with closing(self._connect()) as connection:
            row = connection.execute(
                'SELECT path FROM file_imports WHERE id = ? AND workflow = ? AND node = ?',
                (reference, workflow, node),
            ).fetchone()
        if row is None:
            raise FileImportError('找不到文件关联。')
        path = Path(row[0])
        try:
            if path.resolve() != path or not stat.S_ISREG(path.stat().st_mode):
                raise FileImportError('原文件位置需要重新确认。')
        except FileNotFoundError as error:
            raise FileImportError('找不到原文件。', 'missing') from error
        except PermissionError as error:
            raise FileImportError(
                '原文件正在被占用。' if getattr(error, 'winerror', None) in (32, 33) else '没有权限读取原文件。',
                'busy' if getattr(error, 'winerror', None) in (32, 33) else 'denied',
            ) from error
        except OSError as error:
            raise FileImportError('无法访问原文件。') from error
        return path

    @contextmanager
    def _open_source(self, workflow, node, reference):
        path = self._path(workflow, node, reference)
        try:
            with _open_original_bytes(path) as source:
                snapshot = os.fstat(source.fileno())
                if not stat.S_ISREG(snapshot.st_mode) or path.resolve() != path:
                    raise FileImportError('原文件位置需要重新确认。')
                yield path, source, snapshot
        except FileNotFoundError as error:
            raise FileImportError('找不到原文件。', 'missing') from error
        except PermissionError as error:
            busy = getattr(error, 'winerror', None) in (32, 33)
            raise FileImportError('原文件正在被占用。' if busy else '没有权限读取原文件。', 'busy' if busy else 'denied') from error
        except OSError as error:
            raise FileImportError('无法读取原文件。') from error

    @contextmanager
    def open_content(self, workflow, node, reference, version=None, *, block_digests=None):
        with self._open_source(workflow, node, reference) as (path, source, snapshot):
            current = file_import_version(source, snapshot, block_digests)
            if version and version != current:
                raise FileImportError('原文件已变更，请重新运行。', 'changed')
            yield source, self._info(path, snapshot, current)

    def info(self, workflow, node, reference, version=None):
        with self._open_source(workflow, node, reference) as (path, source, snapshot):
            current = file_import_version(source, snapshot, refresh=bool(version))
            if version and (current != version or not os.path.samestat(snapshot, path.stat())):
                raise FileImportError('原文件已变更，请重新运行。', 'changed')
            return self._info(path, snapshot, current)

    def read_value(self, workflow, node, reference, kind, version=None):
        if kind in ('original', 'file', 'video', 'audio'):
            with self.open_content(workflow, node, reference, version) as (_, info):
                if kind != 'original' and kind != info['kind']:
                    raise FileImportError('原文件类型与输出端口不兼容。', 'type_conflict')
                return info
        with self._open_source(workflow, node, reference) as (path, source, snapshot):
            info = self._info(path, snapshot, version)
            if kind != 'attachment' and kind != info['kind']:
                raise FileImportError('原文件类型与输出端口不兼容。', 'type_conflict')
            limit = {'text': MAX_TEXT_BYTES, 'image': MAX_IMAGE_BYTES}.get(kind)
            if limit is not None and snapshot.st_size > limit:
                raise FileImportError(f'原文件超过 {limit // (1024 * 1024)} MiB 的读取上限。')
            value = source.read(snapshot.st_size + 1)
            delivered = _version_prefix(snapshot) + hashlib.sha256(value).hexdigest()
            if len(value) != snapshot.st_size or version and delivered != version:
                _forget_fingerprint(source)
                raise FileImportError('原文件已变更，请重新运行。', 'changed')
        # Check the current path as well as the bytes already captured for delivery.
        with self._open_source(workflow, node, reference) as (_, source, snapshot):
            if file_import_version(source, snapshot, refresh=True) != delivered:
                raise FileImportError('原文件在读取期间发生变化，请重跑。', 'changed')
        if kind == 'attachment':
            return base64.b64encode(value).decode('ascii')
        if kind == 'image':
            return f"data:{info['mime']};base64,{base64.b64encode(value).decode('ascii')}"
        if value.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)):
            encodings = ('utf-16',)
        elif value.startswith(codecs.BOM_UTF8):
            encodings = ('utf-8-sig',)
        else:
            encodings = ('utf-8', 'gb18030')
        for encoding in encodings:
            try:
                return value.decode(encoding)
            except UnicodeError:
                continue
        raise FileImportError('无法读取文本编码。支持 UTF-8、带 BOM 的 UTF-16 和 GB18030（含 GBK）。', 'text_encoding')

    def read_text(self, workflow, node, reference):
        return self.read_value(workflow, node, reference, 'text')

    def open_original(self, workflow, node, reference):
        path = self._path(workflow, node, reference)
        if path.suffix.lower() in WINDOWS_EXECUTABLE_EXTENSIONS:
            raise FileImportError('此格式会由系统执行，请在资源管理器中处理。', 'executable')
        try:
            os.startfile(path)
        except OSError as error:
            raise FileImportError('系统无法打开原文件。') from error
        return True


def file_imports():
    return FileImports(Path(config.DATA_DIR) / '.file-imports')
