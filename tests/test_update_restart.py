import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
import types
import zipfile
from pathlib import Path
from unittest import mock

from backend.services import update_service
from backend.services.runtime_workspace import owned_workspace
from backend.services.desktop_bridge import DesktopBridge


class UpdateRestartTests(unittest.TestCase):
    def test_download_status_keeps_unknown_total_indeterminate_until_transfer_finishes(self):
        snapshots = []

        def download(repo, progress_callback, **kwargs):
            started = time.monotonic() - 1
            for downloaded, total in ((42, 0), (42, 100), (100, 100)):
                progress_callback(downloaded, total, started)
                snapshots.append(update_service.get_update_download_status())
            return {'success': True, 'downloadedBytes': 100}

        with mock.patch.object(update_service, '_UPDATE_JOB', None), \
             mock.patch.object(update_service, 'cleanup_update_temp_files'), \
             mock.patch.object(update_service, 'download_and_prepare_latest_update', side_effect=download):
            update_service.start_update_download()
            update_service._UPDATE_JOB['thread'].join(timeout=5)
            self.assertEqual(len(snapshots), 3)
            self.assertEqual(snapshots[0]['downloadedBytes'], 42)
            self.assertEqual(snapshots[0]['totalBytes'], 0)
            self.assertIsNone(snapshots[0]['percent'])
            self.assertEqual(snapshots[1]['percent'], 42)
            self.assertEqual(snapshots[2]['percent'], 100)
            self.assertEqual(update_service.get_update_download_status()['status'], 'completed')

    def test_completed_update_arms_once_and_retry_reuses_the_waiting_helper(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory).resolve() / 'CainFlow.exe'
            target.write_bytes(b'controlled new program')
            result = {'success': True, 'applied': True, 'targetPath': str(target)}
            with mock.patch.object(update_service, '_UPDATE_JOB', None), \
                 mock.patch.object(update_service.config, 'MAIN_EXE_PATH', str(target)), \
                 mock.patch.object(update_service.config, 'EXE_DIR', directory), \
                 mock.patch.object(update_service.sys, 'executable', str(target)), \
                 mock.patch.object(update_service.sys, 'frozen', True, create=True), \
                 mock.patch.object(update_service, 'download_and_prepare_latest_update', return_value=result), \
                 mock.patch.object(update_service, '_launch_pending_replace_script', return_value=True) as launch:
                job = update_service.start_update_download()
                deadline = time.monotonic() + 3
                while update_service.get_update_download_status(job['id'])['status'] != 'completed':
                    self.assertLess(time.monotonic(), deadline)
                    time.sleep(0.01)
                with self.assertRaises(RuntimeError):
                    update_service.request_update_restart('stale-job')
                self.assertTrue(update_service.request_update_restart(job['id']))
                self.assertTrue(update_service.request_update_restart(job['id']))
                marker = update_service._get_restart_marker_path(target)
                self.assertEqual(marker.read_text(), job['id'])
                update_service.cancel_update_restart(job['id'])
                self.assertFalse(marker.exists())
                self.assertTrue(update_service.request_update_restart(job['id']))
                launch.assert_called_once()
                with self.assertRaises(RuntimeError):
                    update_service.start_update_download()

    def test_update_staging_is_private_and_preserves_previous_handoff(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            target = root / 'CainFlow.exe'
            pending = root / 'CainFlow.update.exe'
            neighbor = root / 'Cainflow_v4.3.5.zip'
            for path in (target, pending, neighbor):
                path.write_bytes(b'previous')
            staging = root / '.cainflow-update'
            stale = staging / ('run-' + 'a' * 32)
            stale.mkdir(parents=True)
            lease = stale / '.cainflow-owner'
            lease.write_bytes(b'1')
            os.utime(lease, (1, 1))
            unknown = staging / ('run-' + 'b' * 32)
            unknown.mkdir()
            with mock.patch.object(update_service.config, 'EXE_DIR', directory), owned_workspace(staging) as active:
                active_lease = active / '.cainflow-owner'
                os.utime(active_lease, (1, 1))
                update_service.cleanup_update_temp_files()
                self.assertTrue(active.exists())
                self.assertTrue(unknown.exists())
                self.assertFalse(stale.exists())
                temp = active / 'new'
                temp.write_bytes(b'next')
                with self.assertRaisesRegex(RuntimeError, '上一次更新'):
                    update_service._replace_main_program(temp, target)
            self.assertFalse(active.exists())
            for path in (target, pending, neighbor):
                self.assertEqual(b'previous', path.read_bytes())

    @unittest.skipUnless(os.name == 'nt', 'Windows open profile handle')
    def test_locked_profile_can_be_reclaimed_after_webview_exits(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with owned_workspace(root) as run:
                profile = run / 'profile'
                profile.mkdir()
                handle = self.enterContext((profile / 'cache').open('wb'))
            marker = run / '.cainflow-owner'
            self.assertTrue(marker.is_file())
            handle.close()
            os.utime(marker, (1, 1))
            update_service.reap_workspaces(root)
            self.assertFalse(run.exists())

    def test_new_download_preserves_same_named_user_zip_and_application_data(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            target = root / ('CainFlow' if sys.platform == 'darwin' else 'CainFlow.exe')
            name = 'Cainflow_next_macos.zip' if sys.platform == 'darwin' else 'Cainflow_next.zip'
            payload = b'#!next' if sys.platform == 'darwin' else b'MZnext'
            release = {'assets': [{'name': name, 'browser_download_url': 'https://github.com/example/releases/download/next/' + name}]}
            sentinels = [root / name] + [root / folder / 'saved' for folder in ('data', 'exports', 'workflows')]
            for path in sentinels:
                path.parent.mkdir(exist_ok=True)
                path.write_bytes(b'original')
            def download(url, path, **kwargs):
                self.assertEqual(root / '.cainflow-update', path.parent.parent)
                with zipfile.ZipFile(path, 'w') as archive:
                    archive.writestr(target.name, payload)
                return path.stat().st_size
            with mock.patch.object(update_service.config, 'MAIN_EXE_PATH', str(target)), \
                 mock.patch.object(update_service.config, 'EXE_DIR', directory), \
                 mock.patch.object(update_service, '_read_latest_release_data', return_value=release), \
                 mock.patch.object(update_service, '_download_release_zip', side_effect=download):
                self.assertTrue(update_service.download_and_prepare_latest_update()['applied'])
                def interrupt(url, path, **kwargs):
                    path.write_bytes(b'partial content')
                    raise update_service.UpdateCancelled('interrupted')
                with mock.patch.object(update_service, '_download_release_zip', side_effect=interrupt):
                    with self.assertRaises(update_service.UpdateCancelled):
                        update_service.download_and_prepare_latest_update()
            self.assertEqual(payload, target.read_bytes())
            self.assertEqual([], list((root / '.cainflow-update').iterdir()))
            for path in sentinels:
                self.assertEqual(b'original', path.read_bytes())

    def test_macos_frozen_update_stages_next_to_program_with_separate_user_data(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            program = root / 'Applications' / 'CainFlow'
            with mock.patch.object(update_service.sys, 'platform', 'darwin'), \
                 mock.patch.object(update_service.sys, 'executable', str(program)), \
                 mock.patch.object(update_service.sys, 'frozen', True, create=True), \
                 mock.patch.object(update_service.config, 'EXE_DIR', str(root / 'Application Support')):
                self.assertEqual(program.parent, update_service._update_program_directory())

    def test_rejects_restart_without_a_completed_update(self):
        with mock.patch.object(update_service, '_UPDATE_JOB', None):
            with self.assertRaises(RuntimeError):
                update_service.request_update_restart('missing')

    def test_bridge_does_not_close_when_restart_preparation_fails(self):
        bridge = DesktopBridge('test', mock.Mock())
        bridge._window = mock.Mock()
        with mock.patch.object(update_service, 'request_update_restart', side_effect=RuntimeError('not ready')):
            with self.assertRaises(RuntimeError):
                bridge.restart_after_update('job')
        bridge._window.destroy.assert_not_called()

    def test_bridge_disarms_restart_when_window_cannot_close(self):
        bridge = DesktopBridge('test', mock.Mock())
        bridge._window = mock.Mock()
        bridge._window.destroy.side_effect = RuntimeError('cannot close')
        with mock.patch.object(update_service, 'request_update_restart'), mock.patch.object(update_service, 'cancel_update_restart') as cancel:
            with self.assertRaises(RuntimeError):
                bridge.restart_after_update('job')
            cancel.assert_called_once_with('job')
        self.assertFalse(bridge._close_allowed)

    @unittest.skipUnless(os.name == 'nt', 'Windows helper integration')
    def test_helper_waits_for_exit_then_replaces_and_relaunches_only_when_armed(self):
        self.exercise_helper(update_service)

    def load_v434(self):
        try:
            source = subprocess.check_output(['git', 'show', 'v4.3.4:backend/services/update_service.py'],
                                             cwd=Path(__file__).resolve().parents[1], stderr=subprocess.DEVNULL)
        except (FileNotFoundError, subprocess.CalledProcessError):
            self.skipTest('v4.3.4 source tag unavailable')
        legacy = types.ModuleType('legacy_update')
        exec(compile(source, 'v4.3.4/update_service.py', 'exec'), legacy.__dict__)
        return legacy

    @unittest.skipUnless(os.name == 'nt', 'Windows upgrade integration')
    def test_v434_helper_survives_new_startup_cleanup(self):
        self.exercise_helper(self.load_v434())

    @unittest.skipUnless(os.name == 'nt' and os.getenv('CAINFLOW_TEST_UPGRADE_ZIP'), 'requires Windows release ZIP')
    def test_v434_updates_to_packaged_desktop(self):
        legacy = self.load_v434()
        package = Path(os.environ['CAINFLOW_TEST_UPGRADE_ZIP']).resolve(strict=True)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            target = root / 'CainFlow.exe'
            target.write_bytes(b'old executable')
            marker = root / 'desktop-ready'
            env = {'CAINFLOW_DESKTOP_SMOKE_MARKER': str(marker), 'TMP': directory, 'TEMP': directory}
            for name in ('data', 'workflows', 'exports', 'log'):
                folder = root / name
                folder.mkdir()
                (folder / 'keep').write_bytes(b'user data')
                env['CAINFLOW_' + name.upper() + '_DIR'] = str(folder)
            release = {'assets': [{'name': package.name, 'browser_download_url':
                       f'https://github.com/{legacy.config.GITHUB_REPO}/releases/download/test/{package.name}'}]}

            def download(url, path, **kwargs):
                shutil.copyfile(package, path)
                return path.stat().st_size

            old = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(90)'],
                                   creationflags=subprocess.CREATE_NO_WINDOW)
            popen = subprocess.Popen
            def launch_helper(*args, **kwargs):
                helper = popen(*args, **kwargs)
                self.addCleanup(helper.wait, 12)
                return helper
            try:
                with mock.patch.dict(os.environ, env), target.open('rb'), \
                     mock.patch.object(legacy.subprocess, 'Popen', side_effect=launch_helper), \
                     mock.patch.object(legacy.config, 'MAIN_EXE_PATH', str(target)), \
                     mock.patch.object(legacy.config, 'EXE_DIR', directory), \
                     mock.patch.object(legacy.os, 'getpid', return_value=old.pid), \
                     mock.patch.object(legacy.sys, 'executable', str(target)), \
                     mock.patch.object(legacy.sys, 'frozen', True, create=True), \
                     mock.patch.object(legacy, '_read_latest_release_data', return_value=release), \
                     mock.patch.object(legacy, '_download_release_zip', side_effect=download):
                    legacy.cleanup_update_temp_files()
                    result = legacy.download_and_prepare_latest_update()
                    self.assertTrue(result['replacementPending'])
                    job = dict(id='upgrade', status='completed', result=result)
                    with mock.patch.object(legacy, '_UPDATE_JOB', job):
                        self.assertTrue(legacy.request_update_restart('upgrade'))
                    update_service.cleanup_update_temp_files()
            finally:
                old.terminate()
                old.wait(timeout=5)
            deadline = time.monotonic() + 60
            while not marker.exists() and time.monotonic() < deadline:
                time.sleep(0.1)
            lines = marker.read_text(encoding='utf-8').splitlines()
            self.assertEqual(lines[0], 'READY', lines)
            self.assertEqual(Path(lines[2]), root / 'data' / 'cainflow.db')
            self.assertTrue(Path(lines[2]).is_file())
            with zipfile.ZipFile(package) as archive:
                self.assertEqual(target.read_bytes(), archive.read('CainFlow.exe'))
            for name in ('data', 'workflows', 'exports', 'log'):
                self.assertEqual((root / name / 'keep').read_bytes(), b'user data')
            # The smoke window exits just after signalling readiness. Wait for
            # the executable handle before TemporaryDirectory removes the tree.
            while True:
                try:
                    target.unlink()
                    break
                except PermissionError:
                    if time.monotonic() >= deadline:
                        raise
                    time.sleep(0.1)

    def exercise_helper(self, producer):
        for replace, armed in ((False, True), (True, False), (True, True)):
            with self.subTest(replace=replace, armed=armed), tempfile.TemporaryDirectory(prefix='cainflow restart ') as directory:
                root = Path(directory)
                target = root / 'app.cmd'
                pending = root / 'app.update.cmd'
                launched = root / 'launched.txt'
                target.write_text('@echo old\n', encoding='utf-8')
                program = f'@echo off\necho new>"{launched}"\n'
                (pending if replace else target).write_text(program, encoding='utf-8')
                sleeper = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'], creationflags=subprocess.CREATE_NO_WINDOW)
                helpers = []
                popen = subprocess.Popen
                def launch(*args, **kwargs):
                    process = popen(*args, **kwargs)
                    helpers.append(process)
                    return process
                try:
                    with mock.patch.object(update_service.os, 'getpid', return_value=sleeper.pid):
                        helper = producer._write_pending_replace_script(pending if replace else None, target)
                        marker = producer._get_restart_marker_path(target)
                    if armed:
                        marker.write_text('restart', encoding='utf-8')
                    with mock.patch.object(update_service.subprocess, 'Popen', side_effect=launch):
                        producer._launch_pending_replace_script(helper)
                    time.sleep(0.25)
                    self.assertEqual(pending.exists(), replace)
                    self.assertFalse(launched.exists())
                    with mock.patch.object(update_service.config, 'EXE_DIR', directory):
                        update_service.cleanup_update_temp_files()
                    self.assertEqual(marker.exists(), armed)
                    self.assertTrue(helper.exists())
                    sleeper.terminate()
                    sleeper.wait(timeout=5)
                    deadline = time.monotonic() + 10
                    while helper.exists() and time.monotonic() < deadline:
                        time.sleep(0.1)
                    self.assertFalse(helper.exists(), 'helper must finish')
                    self.assertFalse(pending.exists())
                    self.assertIn('echo new', target.read_text())
                    if armed:
                        while not launched.exists() and time.monotonic() < deadline:
                            time.sleep(0.1)
                    self.assertEqual(launched.exists(), armed)
                finally:
                    if sleeper.poll() is None:
                        sleeper.terminate()
                        sleeper.wait(timeout=5)
                    for process in helpers:
                        process.wait(timeout=12)


if __name__ == '__main__':
    unittest.main()
