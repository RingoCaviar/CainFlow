"""Delete the directory entry whose original bytes were verified."""
import os
import tempfile


RECOVERY_DIR_PREFIX = '.cainflow-delete-'


if os.name == 'nt':
    import ctypes
    import msvcrt
    from ctypes import wintypes

    _kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    _open = _kernel.CreateFileW
    _open.argtypes = (wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p,
                      wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE)
    _open.restype = wintypes.HANDLE
    _dispose = _kernel.SetFileInformationByHandle
    _dispose.argtypes = (wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD)
    _dispose.restype = wintypes.BOOL
    _kernel.CloseHandle.argtypes = (wintypes.HANDLE,)


def _delete_windows(path, verify):
    # GENERIC_READ | DELETE, share read only, OPEN_EXISTING, OPEN_REPARSE_POINT.
    # Conflicting writers and renames fail until this verified handle closes.
    handle = _open(path, 0x80010000, 1, None, 3, 0x00200000, None)
    if handle == wintypes.HANDLE(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        fd = msvcrt.open_osfhandle(handle, os.O_RDONLY | os.O_BINARY)
    except OSError:
        _kernel.CloseHandle(handle)
        raise
    with os.fdopen(fd, 'rb') as source:
        verify(source)
        disposition = ctypes.c_ubyte(1)
        if not _dispose(handle, 4, ctypes.byref(disposition), ctypes.sizeof(disposition)):  # FileDispositionInfo
            raise ctypes.WinError(ctypes.get_last_error())


def _delete_posix(path, verify, retain):
    # POSIX unlink takes a name. Claim the entry with one atomic rename before
    # inspecting it, so a replacement at the public name is never unlinked.
    directory = tempfile.mkdtemp(prefix=RECOVERY_DIR_PREFIX, dir=os.path.dirname(path))
    claimed = os.path.join(directory, os.path.basename(path))
    try:
        # rename cannot replace a regular file with a directory. A directory
        # substituted at the public path stays there, including its children.
        with open(claimed, 'xb'):
            pass
        try:
            os.rename(path, claimed)
        except OSError:
            os.unlink(claimed)
            raise
        try:
            fd = os.open(claimed, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            with os.fdopen(fd, 'rb') as source:
                verify(source)
            if not retain:
                os.unlink(claimed)  # Only verified originals from an aborted publication.
            # A writer opened before the rename may still be saving this inode.
            # Retain its directory entry for manual recovery, including later writes.
        except BaseException:
            # Never overwrite a concurrently created entry. Keep both originals
            # and report the recovery location when the public name is occupied.
            try:
                os.link(claimed, path, follow_symlinks=False)
            except OSError as error:
                raise ValueError(f'文件已变化，已保留原文件：{claimed}') from error
            os.unlink(claimed)
            raise
    finally:
        if not os.path.lexists(claimed):
            os.rmdir(directory)


def delete_verified_file(path, verify, *, retain=True):
    if os.name == 'nt':
        _delete_windows(path, verify)
    else:
        _delete_posix(path, verify, retain)
