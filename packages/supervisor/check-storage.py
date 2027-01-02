"""Read one Windows directory descriptor per numbered request on private pipes."""
import ctypes as c
import ntpath
import re
import sys
from ctypes.wintypes import BOOL, DWORD, HANDLE, LPCWSTR, LPWSTR

kernel = c.WinDLL("kernel32", use_last_error=True)
security = c.WinDLL("advapi32", use_last_error=True)
ptr = c.c_void_p
out = c.POINTER(ptr)


def api(library, name, result, *args):
    proc = getattr(library, name)
    proc.argtypes = args
    proc.restype = result
    return proc


drive_type = api(kernel, "GetDriveTypeW", c.c_uint, LPCWSTR)
attributes = api(kernel, "GetFileAttributesW", DWORD, LPCWSTR)
open_file = api(kernel, "CreateFileW", HANDLE, LPCWSTR, DWORD, DWORD, ptr, DWORD, DWORD, HANDLE)
close = api(kernel, "CloseHandle", BOOL, HANDLE)
file_info = api(kernel, "GetFileInformationByHandleEx", BOOL, HANDLE, c.c_int, ptr, DWORD)
final_path = api(kernel, "GetFinalPathNameByHandleW", DWORD, HANDLE, LPWSTR, DWORD, DWORD)
free = api(kernel, "LocalFree", ptr, ptr)
descriptor = api(security, "GetSecurityInfo", DWORD, HANDLE, DWORD, DWORD, out, out, out, out, out)
sid_text = api(security, "ConvertSidToStringSidW", BOOL, ptr, out)
acl_info = api(security, "GetAclInformation", BOOL, ptr, ptr, DWORD, c.c_int)
get_ace = api(security, "GetAce", BOOL, ptr, DWORD, out)
control = api(security, "GetSecurityDescriptorControl", BOOL, ptr, ptr, ptr)
valid_sid = api(security, "IsValidSid", BOOL, ptr)
valid_acl = api(security, "IsValidAcl", BOOL, ptr)


def sid(address):
    text = ptr()
    if not address or not valid_sid(address) or not sid_text(address, c.byref(text)):
        raise OSError("unreadable SID")
    try:
        return c.wstring_at(text)
    finally:
        free(text)


def allowed(handle, user, owner_only):
    owner, acl, data = ptr(), ptr(), ptr()
    # SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION.
    if descriptor(handle, 1, 5, c.byref(owner), None, c.byref(acl), None, c.byref(data)):
        return False
    try:
        if not data or sid(owner) != user:
            return False
        if owner_only:
            return True
        flags, revision = c.c_ushort(), DWORD()
        if not control(data, c.byref(flags), c.byref(revision)) or not flags.value & 4:
            return False
        size = (DWORD * 3)()  # ACL_SIZE_INFORMATION, starting with AceCount.
        if not acl or not valid_acl(acl) or not acl_info(acl, size, c.sizeof(size), 2) or not size[0]:
            return False
        for index in range(size[0]):
            entry = ptr()
            if not get_ace(acl, index, c.byref(entry)) or not entry:
                return False
            # Only ordinary ACCESS_ALLOWED_ACE and ACCESS_DENIED_ACE are understood.
            kind = c.c_ubyte.from_address(entry.value).value
            length = c.c_ushort.from_address(entry.value + 2).value
            if length < 16 or 16 + 4 * c.c_ubyte.from_address(entry.value + 9).value > length:
                return False
            if kind == 1:
                continue
            if kind != 0:
                return False
            mask = DWORD.from_address(entry.value + 4).value
            if mask & 0x500D0156 and sid(entry.value + 8) not in (user, "S-1-5-18", "S-1-5-32-544"):
                return False
        return True
    finally:
        free(data)


def check(path, user, operation):
    if not re.match(r"^[a-zA-Z]:\\", path) or "\0" in path or drive_type(path[:3]) != 3:
        return False
    if operation == b"drive":
        return True
    current = path
    while True:
        if attributes(current) & 0x410 != 0x10:  # directory, no reparse point
            return False
        parent = ntpath.dirname(current)
        if parent == current:
            break
        current = parent
    # READ_CONTROL | FILE_READ_ATTRIBUTES, all three shares, OPEN_EXISTING, BACKUP_SEMANTICS | OPEN_REPARSE_POINT.
    handle = open_file(path, 0x20080, 7, None, 3, 0x02200000, None)
    if handle == ptr(-1).value:
        return False
    try:
        info = (DWORD * 2)()  # FileAttributeTagInfo
        if not file_info(handle, 9, info, c.sizeof(info)) or info[0] & 0x410 != 0x10:
            return False
        actual = c.create_unicode_buffer(32768)
        length = final_path(handle, actual, len(actual), 0)
        if not 0 < length < len(actual) or actual.value.lower() != "\\\\?\\" + path.lower():
            return False
        return allowed(handle, user, operation == b"owner")
    finally:
        close(handle)


def serve(user):
    number = 0
    while line := sys.stdin.buffer.readline(131104):
        number += 1
        match = re.fullmatch(rb"(\d{1,15}) (check|owner|drive) ([a-f0-9]{4,131068})\n", line)
        if not match or match[1] != str(number).encode():
            return 2
        path = bytes.fromhex(match[3].decode("ascii")).decode("utf-16le")
        result = 0 if check(path, user, match[2]) else 1
        sys.stdout.buffer.write(f"{number} {result}\n".encode("ascii"))
        sys.stdout.buffer.flush()
    return 0


if __name__ == "__main__":
    sys.exit(serve(sys.argv[1]))
