import os
import re
import tempfile
from pathlib import Path

from backend import config
from backend.services.history_file_delete import delete_verified_file


def belongs_to_canvas(data):
    profile = re.escape(str(Path(tempfile.gettempdir()) / "cainflow-canvas-browser-"))
    pattern = rf'--user-data-dir=(?:"{profile}[A-Za-z0-9]{{6}}"|{profile}[A-Za-z0-9]{{6}}(?=[\s\x00]))'
    # Shell Link strings may start on either byte boundary.
    return any(
        re.search(pattern, data[offset:].decode("utf-16-le", errors="replace"), re.I)
        for offset in (0, 1)
    )


def _backup_and_remove(file, destination):
    def save_snapshot(source):
        # Windows holds this entry against writes and renames until disposition.
        data = source.read()
        if not belongs_to_canvas(data):
            raise OSError('跳转列表已变化，请重新检查')
        with destination.open('xb') as backup:
            try:
                backup.write(data)
                backup.flush()
                os.fsync(backup.fileno())
            except OSError:
                backup.close()
                destination.unlink(missing_ok=True)
                raise
    delete_verified_file(str(file), save_snapshot)


def recover_canvas_jumplists(apply=False, source=None):
    if os.name != "nt":
        raise OSError("此功能仅适用于 Windows")
    source = source or Path(os.environ["APPDATA"]) / "Microsoft/Windows/Recent/CustomDestinations"
    scanned = matched = moved = errors = 0
    backup = None
    try:
        files = list(source.iterdir())
    except FileNotFoundError:
        files = []
    for file in files:
        if file.suffix.lower() != ".customdestinations-ms":
            continue
        scanned += 1
        try:
            if file.is_symlink() or not belongs_to_canvas(file.read_bytes()):
                continue
            matched += 1
            if apply:
                if backup is None:
                    recovery = Path(config.DATA_DIR) / "recovery" / "jumplists"
                    recovery.mkdir(parents=True, exist_ok=True)
                    backup = Path(tempfile.mkdtemp(prefix="CainFlow-JumpLists-", dir=recovery))
                _backup_and_remove(file, backup / file.name)
                moved += 1
        except OSError:
            errors += 1
    return dict(scanned=scanned, matched=matched, moved=moved, errors=errors, backup=str(backup or ""))
