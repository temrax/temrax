"""Test-only witnesses of the Python keeper proof, run by the same pinned python.exe.

They replace the compiled C# witnesses of scripts/windows-proof: no executable is built. Every
role works in its current folder and communicates through marker files there.

    ordinary-root|ordinary-branch|ordinary-grandchild <run>   a root whose grandchild outlives it
    share <pipe> <run>   (in the job) hands its own output writer to the holder, then exits
    hold <pipe>          (outside the job) keeps that writer until release.writer
    crash <generation> <token> <mode>   stops the identified helper: close|hold|wrong-type
    suspend|resume <generation> <token>  suspends or resumes the identified helper
    contained <run> | member <run> | sender <pid>  console group routing of CTRL_BREAK

A helper or peer counts as identified only when its image is this witness's own image, both read
through QueryFullProcessImageNameW: a path given on the command line or sys.executable can name
the same file differently (a packaged parent's file system virtualization redirects the folder).
"""

import ctypes
import os
import subprocess
import sys
import time
from ctypes import wintypes

kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
ntdll = ctypes.WinDLL("ntdll")
HANDLE = wintypes.HANDLE
DWORD = wintypes.DWORD
BOOL = wintypes.BOOL
TIMEOUT = 60.0


def declare(library, name, restype, *argtypes):
    function = getattr(library, name)
    function.restype = restype
    function.argtypes = argtypes
    return function


CloseHandle = declare(kernel32, "CloseHandle", BOOL, HANDLE)
OpenProcess = declare(kernel32, "OpenProcess", HANDLE, DWORD, BOOL, DWORD)
OpenJobObjectW = declare(kernel32, "OpenJobObjectW", HANDLE, DWORD, BOOL, wintypes.LPCWSTR)
CreateEventW = declare(kernel32, "CreateEventW", HANDLE, ctypes.c_void_p, BOOL, BOOL, wintypes.LPCWSTR)
TerminateProcess = declare(kernel32, "TerminateProcess", BOOL, HANDLE, wintypes.UINT)
WaitForSingleObject = declare(kernel32, "WaitForSingleObject", DWORD, HANDLE, DWORD)
QueryFullProcessImageNameW = declare(
    kernel32, "QueryFullProcessImageNameW", BOOL, HANDLE, DWORD, wintypes.LPWSTR, ctypes.POINTER(DWORD)
)
GetProcessTimes = declare(
    kernel32, "GetProcessTimes", BOOL, HANDLE, *([ctypes.POINTER(ctypes.c_longlong)] * 4)
)
CreateNamedPipeW = declare(
    kernel32, "CreateNamedPipeW", HANDLE, wintypes.LPCWSTR, DWORD, DWORD, DWORD, DWORD, DWORD, DWORD, ctypes.c_void_p
)
ConnectNamedPipe = declare(kernel32, "ConnectNamedPipe", BOOL, HANDLE, ctypes.c_void_p)
CreateFileW = declare(
    kernel32, "CreateFileW", HANDLE, wintypes.LPCWSTR, DWORD, DWORD, ctypes.c_void_p, DWORD, DWORD, HANDLE
)
GetNamedPipeServerProcessId = declare(
    kernel32, "GetNamedPipeServerProcessId", BOOL, HANDLE, ctypes.POINTER(wintypes.ULONG)
)
DuplicateHandle = declare(
    kernel32, "DuplicateHandle", BOOL, HANDLE, HANDLE, HANDLE, ctypes.POINTER(HANDLE), DWORD, BOOL, DWORD
)
GetCurrentProcess = declare(kernel32, "GetCurrentProcess", HANDLE)
GetStdHandle = declare(kernel32, "GetStdHandle", HANDLE, DWORD)
ReadFile = declare(kernel32, "ReadFile", BOOL, HANDLE, ctypes.c_void_p, DWORD, ctypes.POINTER(DWORD), ctypes.c_void_p)
WriteFile = declare(kernel32, "WriteFile", BOOL, HANDLE, ctypes.c_char_p, DWORD, ctypes.POINTER(DWORD), ctypes.c_void_p)
AttachConsole = declare(kernel32, "AttachConsole", BOOL, DWORD)
GenerateConsoleCtrlEvent = declare(kernel32, "GenerateConsoleCtrlEvent", BOOL, DWORD, DWORD)
HandlerRoutine = ctypes.WINFUNCTYPE(BOOL, DWORD)
SetConsoleCtrlHandler = declare(kernel32, "SetConsoleCtrlHandler", BOOL, HandlerRoutine, BOOL)
NtSuspendProcess = declare(ntdll, "NtSuspendProcess", ctypes.c_long, HANDLE)
NtResumeProcess = declare(ntdll, "NtResumeProcess", ctypes.c_long, HANDLE)


def fail(code):
    sys.exit(code)


def touch(name, text=""):
    with open(name, "w", encoding="utf-8") as file:
        file.write(text)


def wait_for(name, timeout=TIMEOUT):
    deadline = time.monotonic() + timeout
    while not os.path.exists(name) and not os.path.exists("witness.stop"):
        if time.monotonic() >= deadline:
            fail(20)
        time.sleep(0.02)
    if not os.path.exists(name):
        fail(21)


def child(*args):
    return subprocess.Popen([sys.executable, "-I", "-S", "-B", os.path.abspath(__file__), *args])


def image_and_birth(process):
    size = DWORD(32768)
    name = ctypes.create_unicode_buffer(size.value)
    if not QueryFullProcessImageNameW(process, 0, name, ctypes.byref(size)):
        fail(30)
    times = [ctypes.c_longlong() for _ in range(4)]
    if not GetProcessTimes(process, *times):
        fail(31)
    return name.value, times[0].value


def same_image(process):
    image, _ = image_and_birth(process)
    own, _ = image_and_birth(GetCurrentProcess())
    return os.path.normcase(image) == os.path.normcase(own)


def helper(generation, token, access):
    """Opens the helper that bound this job, checked by its image and its birth time."""
    with open(os.path.join(generation, "keeper"), encoding="utf-8") as file:
        lines = file.read().split("\n")
    if len(lines) != 3 or lines[0] != token:
        fail(2)
    process = OpenProcess(access | 0x1000, False, int(lines[1]))
    if not process:
        fail(3)
    _, born = image_and_birth(process)
    if not same_image(process) or born != int(lines[2]):
        fail(3)
    return process


def crash(generation, token, mode):
    name = "Global\\Temrax.Job." + token
    process = helper(generation, token, 0x0001 | 0x00100000)
    job = None
    try:
        if mode == "hold":
            job = OpenJobObjectW(0x0004, False, name)
            if not job:
                fail(4)
        if not TerminateProcess(process, 1) or WaitForSingleObject(process, 5000) != 0:
            fail(5)
        if mode == "wrong-type":
            # The real job must be gone before an event of the same name can exist.
            deadline = time.monotonic() + 5
            while True:
                ctypes.set_last_error(0)
                event = CreateEventW(None, True, False, name)
                created = event and ctypes.get_last_error() != 183
                if event and not created:
                    fail(7)
                if created:
                    break
                if time.monotonic() >= deadline:
                    fail(9)
                time.sleep(0.02)
            try:
                touch("helper.exited")
                wait_for("release.job", 45)
            finally:
                CloseHandle(event)
            return
        touch("helper.exited")
        if job:
            wait_for("release.job", 45)
    finally:
        if job:
            CloseHandle(job)
        CloseHandle(process)


def suspend(generation, token, resume):
    process = helper(generation, token, 0x0800)
    try:
        status = (NtResumeProcess if resume else NtSuspendProcess)(process)
        if status != 0:
            fail(6)
    finally:
        CloseHandle(process)


def hold(pipe):
    server = CreateNamedPipeW("\\\\.\\pipe\\" + pipe, 3, 0, 1, 512, 512, 0, None)
    if server == ctypes.c_void_p(-1).value:
        fail(10)
    try:
        touch("peer.ready")
        if not ConnectNamedPipe(server, None) and ctypes.get_last_error() != 535:
            fail(11)
        value = ctypes.c_ulonglong()
        count = DWORD()
        if not ReadFile(server, ctypes.byref(value), 8, ctypes.byref(count), None) or count.value != 8:
            fail(12)
        try:
            touch("writer.held")
            wait_for("release.writer")
        finally:
            CloseHandle(value.value)
    finally:
        CloseHandle(server)


def share(pipe):
    client = CreateFileW("\\\\.\\pipe\\" + pipe, 0xC0000000, 0, None, 3, 0, None)
    if client == ctypes.c_void_p(-1).value:
        fail(13)
    try:
        pid = wintypes.ULONG()
        if not GetNamedPipeServerProcessId(client, ctypes.byref(pid)):
            fail(14)
        receiver = OpenProcess(0x0040 | 0x1000, False, pid.value)
        if not receiver:
            fail(15)
        try:
            if not same_image(receiver):
                fail(16)
            received = HANDLE()
            own = GetStdHandle(-11 & 0xFFFFFFFF)
            if not DuplicateHandle(GetCurrentProcess(), own, receiver, ctypes.byref(received), 0, False, 2):
                fail(17)
            value = ctypes.c_ulonglong(received.value)
            count = DWORD()
            if not WriteFile(client, ctypes.string_at(ctypes.addressof(value), 8), 8, ctypes.byref(count), None):
                fail(18)
        finally:
            CloseHandle(receiver)
    finally:
        CloseHandle(client)


deliveries = 0


@HandlerRoutine
def on_event(kind):
    global deliveries
    if kind == 1:
        deliveries += 1
    return True


def until(ready, timeout=15.0):
    deadline = time.monotonic() + timeout
    while not ready() and time.monotonic() < deadline:
        time.sleep(0.02)
    return ready()


def receive(role):
    touch(role + ".ready")
    if not until(lambda: deliveries > 0 or os.path.exists("group.stop")):
        return 1
    touch(role + ".observed")
    if not until(lambda: os.path.exists("group.stop")):
        return 2
    return 0 if deliveries == 1 else 3


def group(role, argument):
    if role == "sender" and not AttachConsole(int(argument)):
        return 11
    if not SetConsoleCtrlHandler(on_event, True):
        return 12
    if role == "contained":
        member = child("member", argument)
        result = receive("leader")
        try:
            code = member.wait(15)
        except subprocess.TimeoutExpired:
            return 4
        return result if code == 0 else 4
    if role == "member":
        return receive(role)
    if not GenerateConsoleCtrlEvent(1, int(argument)):
        return 5
    if not until(lambda: os.path.exists("leader.observed") and os.path.exists("member.observed")):
        return 6
    if deliveries != 0:
        return 7
    # A second event to the sender's own group proves it can receive events on this console.
    if not GenerateConsoleCtrlEvent(1, os.getpid()):
        return 8
    return 0 if until(lambda: deliveries == 1) else 9


def main(args):
    role = args[0]
    if role == "ordinary-root":
        branch = child("ordinary-branch", args[1])
        wait_for("grandchild.ready")
        branch.wait()
    elif role == "ordinary-branch":
        child("ordinary-grandchild", args[1])
        wait_for("grandchild.ready")
    elif role == "ordinary-grandchild":
        touch("grandchild.ready", str(os.getpid()))
        wait_for("release.grandchild")
    elif role == "share":
        share(args[1])
    elif role == "hold":
        hold(args[1])
    elif role == "crash":
        crash(args[1], args[2], args[3])
    elif role in ("suspend", "resume"):
        suspend(args[1], args[2], role == "resume")
    elif role in ("contained", "member", "sender"):
        return group(role, args[1])
    else:
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
