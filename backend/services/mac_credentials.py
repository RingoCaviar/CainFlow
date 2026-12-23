"""Keep one wrapping key in the user's Keychain. SQLite owns all grant transactions."""
import ctypes as ct

from cryptography.fernet import Fernet, InvalidToken


SERVICE = b'io.github.RingoCaviar.CainFlow.model-credentials'
ACCOUNT = b'local-v1'
NOT_FOUND = -25300
DUPLICATE = -25299


def _key(create):
    security = ct.CDLL('/System/Library/Frameworks/Security.framework/Security')
    identity = (None, len(SERVICE), SERVICE, len(ACCOUNT), ACCOUNT)
    signature = [ct.c_void_p, ct.c_uint32, ct.c_char_p, ct.c_uint32, ct.c_char_p]
    find = security.SecKeychainFindGenericPassword
    find.argtypes = signature + [ct.POINTER(ct.c_uint32), ct.POINTER(ct.c_void_p), ct.c_void_p]
    size, pointer = ct.c_uint32(), ct.c_void_p()
    status = find(*identity, ct.byref(size), ct.byref(pointer), None)
    if status == NOT_FOUND and create:
        key = Fernet.generate_key()
        add = security.SecKeychainAddGenericPassword
        add.argtypes = signature + [ct.c_uint32, ct.c_char_p, ct.c_void_p]
        status = add(*identity, len(key), key, None)
        # A concurrent first launch may have created the item. Never overwrite it.
        if status in (0, DUPLICATE):
            return _key(False)
    if status:
        raise OSError('Keychain unavailable')
    try:
        return ct.string_at(pointer, size.value)
    finally:
        security.SecKeychainItemFreeContent(None, pointer)


def protect(data, decrypt):
    cipher = Fernet(_key(create=not decrypt))
    try:
        return cipher.decrypt(data) if decrypt else cipher.encrypt(data)
    except InvalidToken:
        raise ValueError('Invalid protected data') from None
