import os
import base64
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch
import subprocess
from pathlib import Path

from backend.services.storage_service import StorageError, StorageService
from backend.services.media_library import MediaLibrary
from backend.services.history_file_delete import delete_verified_file


class MediaLibraryTests(unittest.TestCase):
    def test_archive_rollback_removes_verified_original_and_preserves_replacement(self):
        with tempfile.TemporaryDirectory() as root:
            library = MediaLibrary(self.make_store(root))
            item = library.save({'mimeType': 'image/png'}, b'archived', rollback_on_error=True)
            folder = Path(item['directory'])
            library.delete(item['id'], item['fileVersion'], archive_rollback=True)
            self.assertEqual([], list(folder.iterdir()))
            item = library.save({'mimeType': 'image/png'}, b'archived', rollback_on_error=True)
            path = folder / item['relativePath']
            path.write_bytes(b'replaced')
            with self.assertRaises(ValueError):
                library.delete(item['id'], item['fileVersion'], archive_rollback=True)
            self.assertEqual(b'replaced', path.read_bytes())

    def test_hidden_replacement_keeps_adjacent_history_pages_stable(self):
        with tempfile.TemporaryDirectory() as root:
            library = MediaLibrary(self.make_store(root))
            first = library.save({'timestamp': 4_000_000_000_000, 'mimeType': 'image/png', 'prompt': '旧图'}, b'old')
            second = library.save({'timestamp': 3_000_000_000_000, 'mimeType': 'image/png'}, b'two')
            path = Path(first['directory'], first['relativePath'])
            before = path.stat()
            path.write_bytes(b'new')
            os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns))
            page = library.list_page(limit=1)
            following = library.list_page(limit=1, offset=page['nextOffset'])
            self.assertEqual([first['id'], second['id']], [p['items'][0]['id'] for p in (page, following)])
            self.assertIsNone(following['nextOffset'])
            self.assertNotEqual(first['fileVersion'], page['items'][0]['fileVersion'])
            self.assertFalse(page['items'][0].get('prompt'))

    def test_unavailable_entry_does_not_hide_healthy_history(self):
        with tempfile.TemporaryDirectory() as root:
            store = self.make_store(root)
            store.initialize()
            folder = Path(store.get_export_directory())
            for name in ('busy.png', 'healthy.png'):
                (folder / name).write_bytes(b'image')
            os.utime(folder / 'healthy.png', (1, 1))
            library = MediaLibrary(store)
            refresh = library._refresh_media
            for error in (PermissionError('busy'), ValueError('changed during read')):
                def refresh_available(db, row):
                    if row['path'] == 'busy.png':
                        raise error
                    return refresh(db, row)
                with self.subTest(error=error), patch.object(library, '_refresh_media', refresh_available):
                    self.assertEqual([item['relativePath'] for item in library.list()], ['healthy.png'])
                    first = library.list_page(limit=1)
                    self.assertEqual((first['items'], first['nextOffset']), ([], 1))
                    second = library.list_page(limit=1, offset=first['nextOffset'])
                    self.assertEqual([item['relativePath'] for item in second['items']], ['healthy.png'])
                    self.assertIsNone(second['nextOffset'])

    def test_static_svg_keeps_its_original_bytes_and_file_extension(self):
        original = ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8">'
                    '<defs><linearGradient id="sky"><stop offset="0" stop-color="blue"/></linearGradient></defs>'
                    '<path d="M0 0h8v8H0z" fill="url(#sky)"/><text x="1" y="5">夜色</text></svg>').encode()
        with tempfile.TemporaryDirectory() as root:
            store = self.make_store(root)
            library = MediaLibrary(store)
            item = library.save({'mimeType': 'image/svg+xml'}, original)
            filename = Path(item['directory'], item['relativePath'])
            self.assertEqual('.svg', filename.suffix)
            self.assertEqual(original, filename.read_bytes())
            restarted = MediaLibrary(self.make_store(root))
            self.assertEqual([item['id']], [entry['id'] for entry in restarted.list()])
            self.assertEqual(('image/svg+xml', original), restarted.read(item['id'], item['fileVersion']))

    def test_active_svg_is_rejected_by_original_and_both_cache_uploads(self):
        bad_elements = ['<script/>', '<foreignObject/>', '<image href="data:image/png;base64,AAAA"/>',
                        '<use href="elsewhere.svg#paint"/>', '<path onload="active"/>',
                        '<rect style="fill:url(other.svg#paint)"/>']
        with tempfile.TemporaryDirectory() as root:
            store = self.make_store(root)
            library = MediaLibrary(store)
            for element in bad_elements:
                with self.subTest(element=element):
                    original = f'<svg xmlns="http://www.w3.org/2000/svg">{element}</svg>'.encode()
                    with self.assertRaises(ValueError):
                        library.save({'mimeType': 'image/svg+xml'}, original)
                    with self.assertRaises(StorageError):
                        store.put_media_asset(original, 'image/svg+xml', 'test-owner', 'single')
                    data_url = 'data:image/svg+xml;base64,' + base64.b64encode(original).decode()
                    with self.assertRaises(StorageError):
                        store.put_media_asset_list([data_url], 'test-owner', 'batch')
            self.assertEqual([], library.list())

    def test_new_saves_allocate_distinct_ids_across_clients_and_clock_rollback(self):
        with tempfile.TemporaryDirectory() as root:
            stores = [self.make_store(root) for _ in range(3)]
            for store in stores:
                store.initialize()
            payloads = [f'original-{index}'.encode() for index in range(3)]
            with patch('backend.services.media_library.time.time', return_value=1793680000):
                with ThreadPoolExecutor(max_workers=3) as pool:
                    items = list(pool.map(lambda index: MediaLibrary(stores[index]).save(
                        {'mimeType': 'image/png'}, payloads[index]), range(3)))
            self.assertEqual(3, len({item['id'] for item in items}))
            library = MediaLibrary(self.make_store(root))
            with patch('backend.services.media_library.time.time', return_value=1793679999):
                later = library.save({'mimeType': 'image/png'}, b'after restart')
            self.assertNotIn(later['id'], [item['id'] for item in items])
            for item, payload in zip(items, payloads):
                self.assertLessEqual(item['id'], 2**53 - 1)
                self.assertEqual(payload, library.read(item['id'])[1])
                replay = library.save({'id': item['id'], 'mimeType': 'image/png'}, payload)
                self.assertEqual(item['id'], replay['id'])
                with self.assertRaisesRegex(ValueError, '保存请求已失效'):
                    library.save({'id': item['id'], 'mimeType': 'image/png'}, b'different')

    def test_directory_history_roundtrip_switch_and_physical_delete(self):
        with tempfile.TemporaryDirectory() as root:
            store = StorageService(database_path=os.path.join(root, 'db.sqlite'), assets_dir=os.path.join(root, 'assets'), temp_dir=os.path.join(root, 'tmp'), exports_dir=os.path.join(root, 'exports'))
            library = MediaLibrary(store)
            item = library.save({'id': 123, 'prompt': 'a cat', 'mimeType': 'image/png'}, b'original-image')
            self.assertEqual('a cat', library.get(123)['prompt'])
            self.assertEqual(b'original-image', library.read(123)[1])
            files = list(Path(root, 'exports').rglob('*.png'))
            self.assertEqual(1, len(files))
            external = Path(root, 'exports', 'nested', 'manual.jpg')
            external.parent.mkdir()
            external.write_bytes(b'manual-image')
            self.assertEqual(2, len(library.list()))
            store.set_export_directory(os.path.join(root, 'other'))
            self.assertEqual([], library.list())
            self.assertTrue(files[0].exists())
            store.set_export_directory(os.path.join(root, 'exports'))
            self.assertEqual(2, len(library.list()))
            self.assertTrue(library.delete(123, item['fileVersion']))
            self.assertFalse(files[0].exists())
            self.assertTrue(external.exists())
            self.assertIsNone(library.get(123))

    def test_image_note_roundtrip_clear_and_stale_original_are_scoped(self):
        with tempfile.TemporaryDirectory() as root:
            store = self.make_store(root)
            library = MediaLibrary(store)
            image = library.save({'mimeType': 'image/png', 'prompt': 'original prompt'}, b'original bytes')
            second = library.save({'mimeType': 'image/jpeg', 'prompt': 'second image'}, b'second bytes')
            video = library.save({'mimeType': 'video/mp4'}, b'video bytes')
            image_id, version = image['id'], image['fileVersion']
            self.assertEqual({'id': image_id, 'fileVersion': version, 'note': '成品 A'},
                             library.set_note(image_id, ' 成品 A ', version))
            restarted = MediaLibrary(self.make_store(root))
            first_page = restarted.list_page(1, image_only=True)
            second_page = restarted.list_page(1, image_only=True, offset=1)
            self.assertEqual({image_id, second['id']}, {page['items'][0]['id'] for page in (first_page, second_page)})
            noted = restarted.get(image_id)
            self.assertEqual('成品 A', noted['note'])
            self.assertEqual(image['relativePath'], noted['relativePath'])
            self.assertEqual('original prompt', noted['prompt'])
            self.assertEqual(b'original bytes', restarted.read(image_id, version)[1])
            self.assertEqual('', restarted.set_note(image_id, ' ', version)['note'])
            self.assertEqual('', restarted.get(image_id).get('note', ''))
            with self.assertRaisesRegex(ValueError, '80'):
                restarted.set_note(image_id, '标' * 81, version)
            with self.assertRaisesRegex(ValueError, '历史图片'):
                restarted.set_note(video['id'], '禁止写入视频', video['fileVersion'])
            with self.assertRaisesRegex(ValueError, '文件已变化'):
                Path(image['directory'], image['relativePath']).write_bytes(b'replaced original bytes')
                restarted.set_note(image_id, '过期备注', version)
            current = next(item for item in restarted.list() if item['id'] == image_id)
            self.assertFalse(current.get('note'))
            store.set_export_directory(os.path.join(root, 'another-history'))
            with self.assertRaisesRegex(ValueError, '历史图片'):
                library.set_note(image_id, '旧保存目录', current['fileVersion'])

    def make_store(self, root):
        return StorageService(database_path=os.path.join(root, 'db.sqlite'), assets_dir=os.path.join(root, 'assets'), temp_dir=os.path.join(root, 'tmp'), exports_dir=os.path.join(root, 'exports'))

    def test_upgrade_resumes_failed_write_without_overwrite_or_resurrection(self):
        with tempfile.TemporaryDirectory() as root:
            store = self.make_store(root)
            store.put_asset('legacy', b'video-original', 'video/mp4', 'history')
            store.save_history({'id': 7, 'videoAssetKey': 'legacy', 'mediaType': 'video', 'prompt': 'old movie'})
            library = MediaLibrary(store)
            collision = Path(root, 'exports', 'CainFlow-7.mp4')
            collision.write_bytes(b'user-file')
            with patch('backend.services.media_library.tempfile.mkstemp', side_effect=OSError('disk full')):
                self.assertEqual(1, len(library.migrate_legacy()))
            self.assertEqual(b'video-original', store.get_asset('legacy')[1])
            self.assertEqual(0, store.trim_history(max_entries=0))
            self.assertEqual([], MediaLibrary(store).migrate_legacy())
            item = library.get(7)
            self.assertEqual('old movie', item['prompt'])
            self.assertNotEqual(collision.name, item['relativePath'])
            self.assertEqual(b'user-file', collision.read_bytes())
            self.assertEqual(b'video-original', library.read(7)[1])
            self.assertEqual([], MediaLibrary(store).migrate_legacy())
            self.assertEqual(2, len(library.list()))
            library.delete(7, item['fileVersion'])
            self.assertEqual([], MediaLibrary(store).migrate_legacy())
            self.assertEqual(1, len(library.list()))

    def test_directory_links_are_excluded_and_replaced_files_cannot_be_deleted_stale(self):
        with tempfile.TemporaryDirectory() as root:
            store = self.make_store(root)
            library = MediaLibrary(store)
            item = library.save({'id': 8, 'mimeType': 'image/png'}, b'generated')
            output = Path(item['directory'], item['relativePath'])
            output.write_bytes(b'external replacement')
            with self.assertRaisesRegex(ValueError, '文件已变化'):
                library.delete(8, item['fileVersion'])
            self.assertEqual(b'external replacement', output.read_bytes())
            self.assertNotIn('prompt', library.list()[0])
            item = library.get(8)
            outside = Path(root, 'outside'); outside.mkdir(); (outside / 'untouched.png').write_bytes(b'private')
            link = Path(root, 'exports', 'link')
            try:
                if os.name == 'nt':
                    # Fixed test-owned paths; junction avoids requiring Windows symlink privileges.
                    subprocess.run(['cmd', '/c', 'mklink', '/J', str(link), str(outside)], check=True, capture_output=True)
                else:
                    link.symlink_to(outside, target_is_directory=True)
                self.assertEqual(1, len(library.list()))
                library.delete(8, item['fileVersion'])
                self.assertEqual(b'private', (outside / 'untouched.png').read_bytes())
            finally:
                if link.exists():
                    if os.name == 'nt': os.rmdir(link)
                    else: link.unlink()

    def test_stale_file_version_rejected_even_after_another_scan(self):
        with tempfile.TemporaryDirectory() as root:
            library = MediaLibrary(self.make_store(root))
            old = library.save({'id': 9, 'mimeType': 'image/png'}, b'old')
            path = Path(old['directory'], old['relativePath'])
            path.write_bytes(b'new replacement')
            current = library.list()[0]
            with self.assertRaisesRegex(ValueError, '文件已变化'):
                library.delete(9, old['fileVersion'])
            with self.assertRaisesRegex(ValueError, '文件已变化'):
                library.update_thumbnail(9, 'data:image/png;base64,b2xk', old['fileVersion'])
            self.assertEqual(b'new replacement', path.read_bytes())
            self.assertFalse(library.get(9)['thumb'])
            self.assertTrue(library.delete(9, current['fileVersion']))

    def test_versioned_original_read_rejects_a_replaced_file_before_and_after_scan(self):
        with tempfile.TemporaryDirectory() as root:
            library = MediaLibrary(self.make_store(root))
            item = library.save({'mimeType': 'image/png'}, b'old reference')
            path = Path(item['directory'], item['relativePath'])
            self.assertEqual(b'old reference', library.read(item['id'], item['fileVersion'])[1])
            path.write_bytes(b'new reference image')
            with self.assertRaisesRegex(ValueError, '文件已变化'):
                library.read(item['id'], item['fileVersion'])
            current = library.list()[0]
            with self.assertRaisesRegex(ValueError, '文件已变化'):
                library.read(item['id'], item['fileVersion'])
            self.assertEqual(b'new reference image', library.read(item['id'], current['fileVersion'])[1])

    def test_stale_video_confirmation_preserves_same_name_replacement(self):
        with tempfile.TemporaryDirectory() as root:
            library = MediaLibrary(self.make_store(root))
            old = library.save({'mimeType': 'video/mp4'}, b'AAA')
            path = Path(old['directory'], old['relativePath'])
            before = path.stat()
            incoming = path.with_suffix('.new')
            incoming.write_bytes(b'BBB')
            os.utime(incoming, ns=(before.st_atime_ns, before.st_mtime_ns))
            os.replace(incoming, path)
            with self.assertRaisesRegex(ValueError, '文件已变化'):
                library.delete(old['id'], old['fileVersion'])
            self.assertEqual(path.read_bytes(), b'BBB')
            new = library.list()[0]
            self.assertNotEqual(new['fileVersion'], old['fileVersion'])
            self.assertTrue(library.delete(new['id'], new['fileVersion']))

    def test_stale_history_delete_rechecks_bytes_even_when_change_stamp_collides(self):
        for read_first in (False, True):
            with self.subTest(read_first=read_first), tempfile.TemporaryDirectory() as root, patch(
                    'backend.services.media_library._change_stamp', return_value='same'):
                library = MediaLibrary(self.make_store(root))
                original = library.save({'mimeType': 'image/png'}, b'AAA')
                path = Path(original['directory'], original['relativePath'])
                info = path.stat()
                path.write_bytes(b'BBB')
                os.utime(path, ns=(info.st_atime_ns, info.st_mtime_ns))
                if read_first:
                    with self.assertRaisesRegex(ValueError, '文件已变化'):
                        library.read(original['id'], original['fileVersion'])
                    self.assertNotEqual(library.get(original['id'])['fileVersion'], original['fileVersion'])
                with self.assertRaisesRegex(ValueError, '文件已变化'):
                    library.delete(original['id'], original['fileVersion'])
                self.assertEqual(path.read_bytes(), b'BBB')
                current = library.get(original['id'])
                self.assertTrue(library.delete(current['id'], current['fileVersion']))

    def test_delete_does_not_unlink_file_rewritten_after_lookup(self):
        with tempfile.TemporaryDirectory() as root:
            library = MediaLibrary(self.make_store(root))
            item = library.save({'mimeType': 'image/png'}, b'AAA')
            path = Path(item['directory'], item['relativePath'])
            lookup = library._current_row

            def rewrite_after_lookup(*args, **kwargs):
                row = lookup(*args, **kwargs)
                info = path.stat()
                path.write_bytes(b'BBB')
                os.utime(path, ns=(info.st_atime_ns, info.st_mtime_ns))
                return row

            with patch.object(library, '_current_row', rewrite_after_lookup), self.assertRaisesRegex(ValueError, '文件已变化'):
                library.delete(item['id'], item['fileVersion'])
            self.assertEqual(path.read_bytes(), b'BBB')

    def test_delete_remains_bound_to_verified_original_until_removal(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root, 'history.png')
            path.write_bytes(b'AAA')

            def verify(source):
                self.assertEqual(source.read(), b'AAA')
                if os.name == 'nt':
                    with self.assertRaises(PermissionError):
                        path.write_bytes(b'BBB')
                    replacement = Path(root, 'replacement.png')
                    replacement.write_bytes(b'BBB')
                    with self.assertRaises(PermissionError):
                        os.replace(replacement, path)
                else:
                    path.write_bytes(b'BBB')

            delete_verified_file(str(path), verify)
            if os.name == 'nt':
                self.assertFalse(path.exists())
            else:
                self.assertEqual(path.read_bytes(), b'BBB')

    @unittest.skipUnless(os.name == 'posix', 'requires POSIX rename with an open writable descriptor')
    def test_posix_delete_preserves_preopened_writer_and_excludes_recovery_from_history(self):
        with tempfile.TemporaryDirectory() as root:
            library = MediaLibrary(self.make_store(root))
            item = library.save({'mimeType': 'image/png'}, b'AAA')
            path = Path(item['directory'], item['relativePath'])
            with path.open('r+b', buffering=0) as writer:
                self.assertTrue(library.delete(item['id'], item['fileVersion']))
                writer.write(b'BBB')
            self.assertFalse(path.exists())
            recovered, = path.parent.glob('.cainflow-delete-*/' + path.name)
            self.assertEqual(recovered.read_bytes(), b'BBB')
            self.assertEqual(library.list(), [])

    @unittest.skipUnless(os.name == 'posix', 'requires POSIX rename semantics')
    def test_delete_does_not_move_concurrently_substituted_directory(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root, 'history.png')
            path.write_bytes(b'old')
            rename = os.rename

            def replace_before_claim(source, destination):
                path.unlink()
                path.mkdir()
                (path / 'user-data').write_bytes(b'keep')
                rename(source, destination)

            with patch('backend.services.history_file_delete.os.rename', side_effect=replace_before_claim):
                with self.assertRaises(OSError):
                    delete_verified_file(str(path), lambda _: self.fail('directory must never be claimed'))
            self.assertEqual((path / 'user-data').read_bytes(), b'keep')
            self.assertEqual(list(Path(root).iterdir()), [path])

    def test_fingerprint_refresh_keeps_concurrently_saved_note_and_thumbnail(self):
        with tempfile.TemporaryDirectory() as root:
            library = MediaLibrary(self.make_store(root))
            other = MediaLibrary(library.storage)
            item = library.save({'mimeType': 'image/png'}, b'AAA')
            thumb = 'data:image/png;base64,QUFB'
            pending = True

            def refresh_stamp(*_):
                nonlocal pending
                if pending:
                    pending = False
                    other.set_note(item['id'], '保留', item['fileVersion'])
                    other.update_thumbnail(item['id'], thumb, item['fileVersion'])
                return 'new stamp'

            with patch('backend.services.media_library._change_stamp', side_effect=refresh_stamp):
                refreshed = library.get(item['id'], verify=True)
                self.assertEqual(refreshed['note'], '保留')
                self.assertEqual(refreshed['thumb'], thumb)
                self.assertEqual(other.get(item['id'])['note'], '保留')

    def test_note_and_thumbnail_reject_a_new_version_registered_before_update(self):
        for action in ('note', 'thumbnail'):
            with self.subTest(action=action), tempfile.TemporaryDirectory() as root:
                library = MediaLibrary(self.make_store(root))
                concurrent = MediaLibrary(library.storage)
                item = library.save({'mimeType': 'image/png'}, b'AAA')
                path = Path(item['directory'], item['relativePath'])
                current_row = library._current_row

                def register_replacement(*args, **kwargs):
                    row = current_row(*args, **kwargs)
                    before = path.stat()
                    path.write_bytes(b'BBB')
                    os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns))
                    newer = concurrent.get(item['id'], verify=True)
                    self.assertNotEqual(newer['fileVersion'], item['fileVersion'])
                    return row

                with patch.object(library, '_current_row', side_effect=register_replacement):
                    with self.assertRaisesRegex(ValueError, '文件已变化'):
                        if action == 'note':
                            library.set_note(item['id'], '旧图', item['fileVersion'])
                        else:
                            library.update_thumbnail(item['id'], 'data:image/png;base64,QUFB', item['fileVersion'])
                current = concurrent.get(item['id'])
                self.assertFalse(current.get('note'))
                self.assertFalse(current.get('thumb'))

    def test_stale_note_and_thumbnail_operations_verify_original_digest(self):
        thumb = 'data:image/png;base64,QUFB'
        for action in ('note', 'read_thumbnail', 'update_thumbnail'):
            with self.subTest(action=action), tempfile.TemporaryDirectory() as root, patch(
                    'backend.services.media_library._change_stamp', return_value='same'):
                library = MediaLibrary(self.make_store(root))
                item = library.save({'mimeType': 'image/png'}, b'AAA')
                identifier, version = item['id'], item['fileVersion']
                library.update_thumbnail(identifier, thumb, version)
                path = Path(item['directory'], item['relativePath'])
                info = path.stat()
                path.write_bytes(b'BBB')
                os.utime(path, ns=(info.st_atime_ns, info.st_mtime_ns))
                if action == 'read_thumbnail':
                    self.assertIsNone(library.read_thumbnail(identifier, version))
                else:
                    with self.assertRaisesRegex(ValueError, '文件已变化'):
                        if action == 'note':
                            library.set_note(identifier, 'old note', version)
                        else:
                            library.update_thumbnail(identifier, thumb, version)
                current = library.get(identifier)
                self.assertNotEqual(current['fileVersion'], version)
                self.assertFalse(current.get('note'))
                self.assertFalse(current.get('thumb'))

    def test_same_name_size_and_mtime_do_not_rebind_an_image_reference(self):
        for replace in (True, False):
            with self.subTest(replace=replace), tempfile.TemporaryDirectory() as root:
                library = MediaLibrary(self.make_store(root))
                item = library.save({'mimeType': 'image/png'}, b'AAA')
                path = Path(item['directory'], item['relativePath'])
                info = path.stat()
                library.get(item['id'])  # Warm the on-disk fingerprint cache.
                incoming = path.with_suffix('.new') if replace else path
                incoming.write_bytes(b'BBB')
                os.utime(incoming, ns=(info.st_atime_ns, info.st_mtime_ns))
                if replace:
                    os.replace(incoming, path)
                with self.assertRaisesRegex(ValueError, '文件已变化'):
                    library.read(item['id'], item['fileVersion'])
                current = library.list()[0]
                self.assertEqual(item['id'], current['id'])
                self.assertNotEqual(item['fileVersion'], current['fileVersion'])
                self.assertEqual(b'BBB', library.read(current['id'], current['fileVersion'])[1])

    def test_versioned_read_rechecks_the_open_file_after_reading_original_bytes(self):
        with tempfile.TemporaryDirectory() as root, patch('backend.services.media_library._change_stamp', return_value='same'):
            library = MediaLibrary(self.make_store(root))
            item = library.save({'mimeType': 'image/png'}, b'AAA')
            path = Path(item['directory'], item['relativePath'])
            info = path.stat()
            library.get(item['id'])
            class ChangeDuringRead:
                def __init__(self, *args):
                    self.file = open(*args)
                def __enter__(self):
                    return self
                def __exit__(self, *args):
                    self.file.close()
                def __getattr__(self, name):
                    return getattr(self.file, name)
                def read(self):
                    data = self.file.read()
                    path.write_bytes(b'BBB')
                    os.utime(path, ns=(info.st_atime_ns, info.st_mtime_ns))
                    return data
            with patch('backend.services.media_library.open', ChangeDuringRead):
                with self.assertRaisesRegex(ValueError, '文件已变化'):
                    library.read(item['id'], item['fileVersion'])

    def test_thumbnail_urls_preserve_search_metadata_and_serve_only_the_selected_file_version(self):
        with tempfile.TemporaryDirectory() as root:
            library = MediaLibrary(self.make_store(root))
            item = library.save({'mimeType': 'image/png', 'prompt': 'blue studio'}, b'original')
            version = item['fileVersion']
            thumbnail = 'data:image/webp;base64,dGh1bWJuYWls'
            library.update_thumbnail(item['id'], thumbnail, version)
            summary = library.list_page(thumbnail_urls=True)['items'][0]
            self.assertNotIn('thumb', summary)
            self.assertEqual(summary['prompt'], 'blue studio')
            self.assertEqual(summary['thumbUrl'], f"/api/storage/library/{item['id']}/thumbnail?v={version}")
            self.assertEqual(library.read_thumbnail(item['id'], version), ('image/webp', b'thumbnail'))
            self.assertEqual(library.list()[0]['thumb'], thumbnail)

            path = Path(item['directory'], item['relativePath'])
            path.write_bytes(b'changed original')
            self.assertIsNone(library.read_thumbnail(item['id'], version))
            self.assertNotIn('thumbUrl', library.list_page(thumbnail_urls=True)['items'][0])

    def test_archive_directory_cannot_overlap_cache_maintenance_roots(self):
        with tempfile.TemporaryDirectory() as root:
            store = self.make_store(root)
            for directory in (store.assets_dir, store.temp_dir, store.assets_dir + '.quarantine'):
                with self.assertRaisesRegex(Exception, '缓存'):
                    store.set_export_directory(str(Path(directory, 'saved')))
            store.put_document('export_settings', {'directory': str(Path(store.assets_dir, 'legacy-config'))})
            with self.assertRaisesRegex(Exception, '缓存'):
                MediaLibrary(store).save({'id': 1, 'mimeType': 'image/png'}, b'original')

    def test_paged_directory_history_tracks_external_changes_and_switches(self):
        with tempfile.TemporaryDirectory() as root:
            store = self.make_store(root)
            store.initialize()
            folder = Path(root, 'exports')
            for i in range(25):
                (folder / f'{i}.png').write_bytes(b'original')
            library = MediaLibrary(store)
            page = library.list_page(limit=10)
            self.assertEqual(25, page['count'])
            self.assertEqual(10, len(page['items']))
            item = page['items'][0]
            changed = folder / item['relativePath']
            changed.write_bytes(b'changed original')
            (folder / 'new.png').write_bytes(b'new')
            other = next(p for p in folder.iterdir() if p != changed and p.name != 'new.png')
            other.unlink()
            current = library.list_page()
            self.assertEqual(25, current['count'])
            updated = next(i for i in current['items'] if i['id'] == item['id'])
            self.assertNotEqual(item['fileVersion'], updated['fileVersion'])
            self.assertNotIn(other.name, [i['relativePath'] for i in current['items']])
            store.set_export_directory(str(Path(root, 'other')))
            self.assertEqual(0, library.list_page()['count'])
            store.set_export_directory(str(folder))
            self.assertEqual(25, library.list_page()['count'])

if __name__ == '__main__':
    unittest.main()
