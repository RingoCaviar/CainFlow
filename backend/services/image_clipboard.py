"""Publish immediately readable PNG and bitmap data to the Windows clipboard."""

import ctypes
from contextlib import contextmanager
import sys
import time


if sys.platform == 'win32':
    from ctypes import wintypes

    _user = ctypes.WinDLL('user32', use_last_error=True)
    _kernel = ctypes.WinDLL('kernel32', use_last_error=True)

    def _bind(library, name, result, *arguments):
        function = getattr(library, name)
        function.argtypes = arguments
        function.restype = result
        return function

    _alloc = _bind(_kernel, 'GlobalAlloc', wintypes.HGLOBAL, wintypes.UINT, ctypes.c_size_t)
    _lock = _bind(_kernel, 'GlobalLock', ctypes.c_void_p, wintypes.HGLOBAL)
    _unlock = _bind(_kernel, 'GlobalUnlock', wintypes.BOOL, wintypes.HGLOBAL)
    _free = _bind(_kernel, 'GlobalFree', wintypes.HGLOBAL, wintypes.HGLOBAL)
    _create_window = _bind(
        _user, 'CreateWindowExW', wintypes.HWND, wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR,
        wintypes.DWORD, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
        wintypes.HWND, wintypes.HMENU, wintypes.HINSTANCE, ctypes.c_void_p,
    )
    _destroy_window = _bind(_user, 'DestroyWindow', wintypes.BOOL, wintypes.HWND)
    _open = _bind(_user, 'OpenClipboard', wintypes.BOOL, wintypes.HWND)
    _empty = _bind(_user, 'EmptyClipboard', wintypes.BOOL)
    _close = _bind(_user, 'CloseClipboard', wintypes.BOOL)
    _publish = _bind(_user, 'SetClipboardData', wintypes.HANDLE, wintypes.UINT, wintypes.HANDLE)
    _register = _bind(_user, 'RegisterClipboardFormatW', wintypes.UINT, wintypes.LPCWSTR)


def _png_to_dib(png_bytes):
    import clr
    clr.AddReference('System.Drawing')
    from System import Array, Byte
    from System.Drawing import Bitmap
    from System.Drawing.Imaging import ImageFormat
    from System.IO import MemoryStream

    with MemoryStream(Array[Byte](png_bytes)) as source, Bitmap(source) as bitmap, MemoryStream() as encoded:
        bitmap.Save(encoded, ImageFormat.Bmp)
        # CF_DIB starts at the bitmap info header, after the 14-byte BMP file header.
        return bytes(memoryview(encoded.GetBuffer())[14:encoded.Length])


def _clipboard_memory(data):
    handle = _alloc(0x0002, len(data))  # GMEM_MOVEABLE is required by SetClipboardData.
    if not handle:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        address = _lock(handle)
        if not address:
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            ctypes.memmove(address, data, len(data))
        finally:
            _unlock(handle)
        return handle
    except BaseException:
        _free(handle)
        raise


@contextmanager
def _open_clipboard():
    # A message-only window owns the clipboard for this write, including in a WebView worker thread.
    hwnd = _create_window(0, 'STATIC', None, 0, 0, 0, 0, 0, -3, None, None, None)  # HWND_MESSAGE
    if not hwnd:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        for attempt in range(21):
            if _open(hwnd):
                break
            if attempt == 20:
                raise ctypes.WinError(ctypes.get_last_error())
            time.sleep(0.1)
        try:
            yield
        finally:
            _close()
    finally:
        _destroy_window(hwnd)


def copy_png_to_clipboard(png_bytes):
    if sys.platform != 'win32':
        raise RuntimeError('Native image clipboard is available only on Windows')
    if not png_bytes.startswith(b'\x89PNG\r\n\x1a\n'):
        raise ValueError('Expected PNG image data')

    png_format = _register('PNG')
    if not png_format:
        raise ctypes.WinError(ctypes.get_last_error())
    dib = _png_to_dib(png_bytes)
    pending = {}
    try:
        # Finish decoding and allocating both formats before replacing the previous clipboard.
        pending[png_format] = _clipboard_memory(png_bytes)
        pending[8] = _clipboard_memory(dib)  # CF_DIB for Photoshop and other bitmap consumers.
        with _open_clipboard():
            if not _empty():
                raise ctypes.WinError(ctypes.get_last_error())
            for format_id, handle in list(pending.items()):
                if not _publish(format_id, handle):
                    raise ctypes.WinError(ctypes.get_last_error())
                del pending[format_id]  # Windows now owns this block, even after our process exits.
    finally:
        for handle in pending.values():
            _free(handle)
    return True
