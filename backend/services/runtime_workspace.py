"""Short-lived private directories. A kernel lock survives until its owner exits."""
import os
import re
import shutil
import stat
import time
import uuid
from contextlib import contextmanager
from pathlib import Path


def _plain(path, directory):
    info = path.lstat()
    return (stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode)) and not (
        getattr(info, 'st_file_attributes', 0) & 0x400)


def _lock(stream):
    stream.seek(0)
    if os.name == 'nt':
        import msvcrt
        msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
    else:
        import fcntl
        fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)


def _remove_run(run):
    # Keep the marker until the contents are gone so locked WebView files
    # remain eligible for cleanup after Chromium releases them.
    lease = run / '.cainflow-owner'
    for entry in run.iterdir():
        if entry != lease:
            if _plain(entry, True):
                shutil.rmtree(entry)
            elif entry.is_dir() and not entry.is_symlink():
                entry.rmdir()  # Windows junction
            else:
                entry.unlink()
    lease.unlink(missing_ok=True)
    run.rmdir()


def reap_workspaces(root):
    root = Path(root)
    try:
        if not _plain(root, True):
            return
        runs = list(root.iterdir())
    except OSError:
        return
    for run in runs:
        if not re.fullmatch(r'run-[0-9a-f]{32}', run.name):
            continue
        try:
            lease = run / '.cainflow-owner'
            if not _plain(run, True) or not _plain(lease, False) or time.time() - lease.stat().st_mtime < 60:
                continue
            with lease.open('r+b') as stream:
                _lock(stream)
            _remove_run(run)
        except OSError:
            continue  # Active owner, open WebView handle, or another scavenger.


@contextmanager
def owned_workspace(root):
    root = Path(root)
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    if not _plain(root, True):
        raise OSError('临时目录不能是目录链接')
    reap_workspaces(root)
    run = root / ('run-' + uuid.uuid4().hex)
    run.mkdir(mode=0o700)
    try:
        with (run / '.cainflow-owner').open('xb+') as stream:
            stream.write(b'1')
            stream.flush()
            _lock(stream)
            yield run
    finally:
        try:
            _remove_run(run)
        except OSError:
            pass  # Retry on a later startup after all OS handles close.
