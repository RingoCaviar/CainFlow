"""Read the clipboard as a second Windows application, outside the interactive desktop."""

import ctypes
import os
from pathlib import Path
import struct
import subprocess
import sys
import unittest


ROOT = Path(__file__).resolve().parents[1]
ORIGINAL = ROOT / 'tests/fixtures/reference-orange.png'


def use_test_clipboard():
    from ctypes import wintypes

    user = ctypes.WinDLL('user32', use_last_error=True)
    user.CreateWindowStationW.argtypes = (wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p)
    user.CreateWindowStationW.restype = wintypes.HANDLE
    user.SetProcessWindowStation.argtypes = (wintypes.HANDLE,)
    # An unnamed station belongs to this logon session and has a separate clipboard from WinSta0.
    station = user.CreateWindowStationW(None, 0, 0x02000000, None)  # MAXIMUM_ALLOWED
    if not station:
        raise ctypes.WinError(ctypes.get_last_error())
    name = ctypes.create_unicode_buffer(256)
    user.GetUserObjectInformationW.argtypes = (wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD, ctypes.c_void_p)
    if not user.GetUserObjectInformationW(station, 2, name, ctypes.sizeof(name), None):
        raise ctypes.WinError(ctypes.get_last_error())
    if name.value.lower() == 'winsta0':
        raise RuntimeError('Refusing to use the interactive clipboard in this test')
    if not user.SetProcessWindowStation(station):
        raise ctypes.WinError(ctypes.get_last_error())
    user.CreateDesktopW.argtypes = (wintypes.LPCWSTR, ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p)
    user.CreateDesktopW.restype = wintypes.HANDLE
    user.SetThreadDesktop.argtypes = (wintypes.HANDLE,)
    desktop = user.CreateDesktopW('CainFlowCopy' + str(os.getpid()), None, None, 0, 0x02000000, None)
    if not desktop or not user.SetThreadDesktop(desktop):
        raise ctypes.WinError(ctypes.get_last_error())
    return user


def read_format(user, format_id, size):
    from ctypes import wintypes

    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.GlobalLock.argtypes = (wintypes.HGLOBAL,)
    kernel.GlobalLock.restype = ctypes.c_void_p
    kernel.GlobalSize.argtypes = (wintypes.HGLOBAL,)
    kernel.GlobalSize.restype = ctypes.c_size_t
    kernel.GlobalUnlock.argtypes = (wintypes.HGLOBAL,)
    user.GetClipboardData.argtypes = (wintypes.UINT,)
    user.GetClipboardData.restype = wintypes.HANDLE
    handle = user.GetClipboardData(format_id)
    assert handle and kernel.GlobalSize(handle) >= size, 'clipboard format missing or truncated'
    address = kernel.GlobalLock(handle)
    assert address, ctypes.WinError(ctypes.get_last_error())
    try:
        return ctypes.string_at(address, size)
    finally:
        kernel.GlobalUnlock(handle)


def check_paste_after_writer_exits():
    user = use_test_clipboard()
    subprocess.run([sys.executable, __file__, 'write'], cwd=ROOT, check=True, timeout=20)
    if not user.OpenClipboard(None):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        png = ORIGINAL.read_bytes()
        assert read_format(user, user.RegisterClipboardFormatW('PNG'), len(png)) == png
        dib = read_format(user, 8, 128)  # CF_DIB
        header, width, height, planes, bits, compression = struct.unpack_from('<IiiHHI', dib)
        assert (width, abs(height), planes) == (1024, 768, 1)
        assert bits in (24, 32)
        pixels = header + (12 if header == 40 and compression == 3 else 0)
        assert dib[pixels:pixels + 3] == bytes((0, 165, 255))
    finally:
        user.CloseClipboard()


@unittest.skipUnless(sys.platform == 'win32', 'Windows system clipboard')
class WindowsImageClipboardTests(unittest.TestCase):
    def test_pasteable_bitmap_and_original_png_survive_writer_exit(self):
        subprocess.run([sys.executable, __file__, 'read'], cwd=ROOT, check=True, timeout=30)


if __name__ == '__main__':
    if sys.argv[1:] == ['read']:
        check_paste_after_writer_exits()
    elif sys.argv[1:] == ['write']:
        use_test_clipboard()
        sys.path.insert(0, str(ROOT))
        from backend.services.image_clipboard import copy_png_to_clipboard
        if not copy_png_to_clipboard(ORIGINAL.read_bytes()):
            raise RuntimeError('Writing the image to the clipboard failed')
    else:
        unittest.main()
