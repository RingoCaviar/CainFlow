"""Unix change time in nanoseconds for an open file, including older Windows Python runtimes."""
import os

if os.name == 'nt':
    import ctypes
    import msvcrt
    from ctypes import wintypes

    class _FileBasicInfo(ctypes.Structure):
        _fields_ = [(name, ctypes.c_int64) for name in ('created', 'accessed', 'written', 'changed')] + [('attributes', wintypes.DWORD)]

    _get_basic_info = ctypes.WinDLL('kernel32', use_last_error=True).GetFileInformationByHandleEx
    _get_basic_info.argtypes = (wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD)
    _get_basic_info.restype = wintypes.BOOL


def file_change_time(file, info):
    if os.name != 'nt':
        return info.st_ctime_ns
    basic = _FileBasicInfo()
    if _get_basic_info(msvcrt.get_osfhandle(file.fileno()), 0, ctypes.byref(basic), ctypes.sizeof(basic)) and basic.changed:
        # FILETIME uses 100 ns ticks since 1601. Match the POSIX timestamps used in saved versions.
        return (basic.changed - 116444736000000000) * 100
    return None
