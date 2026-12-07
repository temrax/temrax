"""Test-only witnesses of the Windows proof, run by the signed python.exe of the keeper's runtime.

They state what the compiled witnesses stated before them; no executable is built. Every role works
in its current folder and talks to the proof through marker files there.

    leader | contained | member | sender <pid>   console group routing of CTRL_BREAK
    ordinary-root | ordinary-branch | ordinary-grandchild   a root whose grandchild outlives it
    hold <pipe>    (outside the job) keeps the output writer a job member hands over, until
                   release.writer
    share <pipe>   (in the job) hands its own output writer to the holder, then exits
    crash <slot> <generation> <token> <close|hold|wrong-type>   stops the helper of that job

A peer or helper counts as identified only when its image is this witness's own image, both read
through QueryFullProcessImageNameW: a path given on the command line can name the same file
differently. The crash witness is started with the python.exe the job recorded, so its own image is
the recorded version.
"""

import ctypes
import os
import subprocess
import sys
import time
import uuid
from ctypes import wintypes

kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
HANDLE = wintypes.HANDLE
DWORD = wintypes.DWORD
BOOL = wintypes.BOOL
INVALID_HANDLE = ctypes.c_void_p(-1).value


def declare(name, restype, *argtypes):
    function = getattr(kernel32, name)
    function.restype = restype
    function.argtypes = argtypes
    return function


AllocConsole = declare("AllocConsole", BOOL)
AttachConsole = declare("AttachConsole", BOOL, DWORD)
GenerateConsoleCtrlEvent = declare("GenerateConsoleCtrlEvent", BOOL, DWORD, DWORD)
HandlerRoutine = ctypes.WINFUNCTYPE(BOOL, DWORD)
SetConsoleCtrlHandler = declare("SetConsoleCtrlHandler", BOOL, HandlerRoutine, BOOL)
CloseHandle = declare("CloseHandle", BOOL, HANDLE)
OpenProcess = declare("OpenProcess", HANDLE, DWORD, BOOL, DWORD)
GetCurrentProcess = declare("GetCurrentProcess", HANDLE)
TerminateProcess = declare("TerminateProcess", BOOL, HANDLE, wintypes.UINT)
WaitForSingleObject = declare("WaitForSingleObject", DWORD, HANDLE, DWORD)
QueryFullProcessImageNameW = declare(
    "QueryFullProcessImageNameW", BOOL, HANDLE, DWORD, wintypes.LPWSTR, ctypes.POINTER(DWORD)
)
GetProcessTimes = declare(
    "GetProcessTimes", BOOL, HANDLE, *([ctypes.POINTER(ctypes.c_longlong)] * 4)
)
OpenJobObjectW = declare("OpenJobObjectW", HANDLE, DWORD, BOOL, wintypes.LPCWSTR)
CreateEventW = declare("CreateEventW", HANDLE, ctypes.c_void_p, BOOL, BOOL, wintypes.LPCWSTR)
CreateNamedPipeW = declare(
    "CreateNamedPipeW",
    HANDLE,
    wintypes.LPCWSTR,
    DWORD,
    DWORD,
    DWORD,
    DWORD,
    DWORD,
    DWORD,
    ctypes.c_void_p,
)
ConnectNamedPipe = declare("ConnectNamedPipe", BOOL, HANDLE, ctypes.c_void_p)
CreateFileW = declare(
    "CreateFileW", HANDLE, wintypes.LPCWSTR, DWORD, DWORD, ctypes.c_void_p, DWORD, DWORD, HANDLE
)
WaitNamedPipeW = declare("WaitNamedPipeW", BOOL, wintypes.LPCWSTR, DWORD)
GetNamedPipeServerProcessId = declare(
    "GetNamedPipeServerProcessId", BOOL, HANDLE, ctypes.POINTER(wintypes.ULONG)
)
DuplicateHandle = declare(
    "DuplicateHandle", BOOL, HANDLE, HANDLE, HANDLE, ctypes.POINTER(HANDLE), DWORD, BOOL, DWORD
)
GetStdHandle = declare("GetStdHandle", HANDLE, DWORD)
ReadFile = declare(
    "ReadFile", BOOL, HANDLE, ctypes.c_void_p, DWORD, ctypes.POINTER(DWORD), ctypes.c_void_p
)
WriteFile = declare(
    "WriteFile", BOOL, HANDLE, ctypes.c_void_p, DWORD, ctypes.POINTER(DWORD), ctypes.c_void_p
)

CTRL_BREAK = 1
QUERY_LIMITED = 0x1000


class Refused(Exception):
    """A witness step that failed; the role ends with the code it carries."""

    def __init__(self, code):
        super().__init__(code)
        self.code = code


def touch(name, text=""):
    with open(name, "w", encoding="utf-8") as file:
        file.write(text)


def until(ready, timeout):
    deadline = time.monotonic() + timeout
    while not ready() and time.monotonic() < deadline:
        time.sleep(0.02)
    return ready()


def child(*args):
    return subprocess.Popen([sys.executable, "-I", "-S", "-B", os.path.abspath(__file__), *args])


def image_and_birth(process):
    size = DWORD(32768)
    name = ctypes.create_unicode_buffer(size.value)
    if not QueryFullProcessImageNameW(process, 0, name, ctypes.byref(size)):
        raise Refused(30)
    times = [ctypes.c_longlong() for _ in range(4)]
    if not GetProcessTimes(process, *[ctypes.byref(value) for value in times]):
        raise Refused(31)
    return name.value, times[0].value


def same_image(process):
    image, _ = image_and_birth(process)
    own, _ = image_and_birth(GetCurrentProcess())
    return os.path.normcase(image) == os.path.normcase(own)


# Console group routing: only the addressed group's handlers run.
deliveries = 0


@HandlerRoutine
def on_event(kind):
    global deliveries
    if kind == CTRL_BREAK:
        deliveries += 1
    return True


GROUP_TIMEOUT = 15.0


def receive(role):
    touch(role + ".ready")
    if not until(lambda: deliveries > 0 or os.path.exists("group.stop"), GROUP_TIMEOUT):
        return 1
    touch(role + ".observed")
    if not until(lambda: os.path.exists("group.stop"), GROUP_TIMEOUT):
        return 2
    return 0 if deliveries == 1 else 3


def lead():
    member = child("member")
    result = receive("leader")
    try:
        code = member.wait(GROUP_TIMEOUT)
    except subprocess.TimeoutExpired:
        return 4
    return result if code == 0 else 4


def send(leader):
    if not GenerateConsoleCtrlEvent(CTRL_BREAK, leader):
        return 5
    if not until(
        lambda: os.path.exists("leader.observed") and os.path.exists("member.observed"),
        GROUP_TIMEOUT,
    ):
        return 6
    if deliveries != 0:
        return 7
    # A second event to the sender's own group proves this handler can receive events on the
    # same console.
    if not GenerateConsoleCtrlEvent(CTRL_BREAK, os.getpid()):
        return 8
    return 0 if until(lambda: deliveries == 1, GROUP_TIMEOUT) else 9


def group(role, args):
    if role == "leader" and not AllocConsole():
        return 10
    if role == "sender" and not AttachConsole(int(args[0])):
        return 11
    if not SetConsoleCtrlHandler(on_event, True):
        return 12
    if role in ("leader", "contained"):
        return lead()
    if role == "member":
        return receive(role)
    return send(int(args[0]))


# The output writer of a job member, held by a peer outside the job.
PIPE_TIMEOUT = 20.0


def wait_for(name):
    if not until(
        lambda: os.path.exists(name) or os.path.exists("witness.stop"), PIPE_TIMEOUT
    ) or not os.path.exists(name):
        raise Refused(3)


def hold(name):
    # Duplex, one instance, blocking: ConnectNamedPipe returns once the member connects.
    server = CreateNamedPipeW("\\\\.\\pipe\\" + name, 3, 0, 1, 512, 512, 0, None)
    if server == INVALID_HANDLE:
        raise Refused(3)
    try:
        touch("peer.ready")
        if not ConnectNamedPipe(server, None) and ctypes.get_last_error() != 535:
            raise Refused(3)
        value = ctypes.c_ulonglong()
        count = DWORD()
        if not ReadFile(server, ctypes.byref(value), 8, ctypes.byref(count), None) or count.value != 8:
            raise Refused(3)
        try:
            touch("writer.held")
            wait_for("release.writer")
        finally:
            CloseHandle(value.value)
    finally:
        CloseHandle(server)


def share(name):
    path = "\\\\.\\pipe\\" + name
    if not WaitNamedPipeW(path, int(PIPE_TIMEOUT * 1000)):
        raise Refused(3)
    client = CreateFileW(path, 0xC0000000, 0, None, 3, 0, None)
    if client == INVALID_HANDLE:
        raise Refused(3)
    try:
        pid = wintypes.ULONG()
        if not GetNamedPipeServerProcessId(client, ctypes.byref(pid)):
            raise Refused(3)
        receiver = OpenProcess(0x0040 | QUERY_LIMITED, False, pid.value)
        if not receiver:
            raise Refused(3)
        try:
            if not same_image(receiver):
                raise Refused(3)
            received = HANDLE()
            own = GetStdHandle(-11 & 0xFFFFFFFF)
            # DUPLICATE_SAME_ACCESS
            if not DuplicateHandle(
                GetCurrentProcess(), own, receiver, ctypes.byref(received), 0, False, 2
            ):
                raise Refused(3)
            value = ctypes.c_ulonglong(received.value or 0)
            count = DWORD()
            if not WriteFile(client, ctypes.byref(value), 8, ctypes.byref(count), None):
                raise Refused(3)
        finally:
            CloseHandle(receiver)
    finally:
        CloseHandle(client)


def ordinary(role):
    if role == "ordinary-root":
        child("ordinary-branch")
        wait_for("grandchild.ready")
    elif role == "ordinary-branch":
        child("ordinary-grandchild")
        wait_for("grandchild.ready")
    else:
        touch("grandchild.ready", str(os.getpid()))
        wait_for("release.grandchild")


# A crash of the helper: only the identified helper running the version the job recorded stops.
RELEASE_TIMEOUT = 45.0


def crash(slot, generation, token, mode):
    folder = os.path.join(os.path.abspath(slot), "generation-" + str(int(generation)))
    with open(os.path.join(folder, "keeper"), encoding="utf-8") as file:
        keeper = file.read().splitlines()
    token = str(uuid.UUID(token))
    if len(keeper) != 3 or keeper[0] != token:
        return 2
    # PROCESS_TERMINATE | SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION
    helper = OpenProcess(0x0001 | 0x00100000 | QUERY_LIMITED, False, int(keeper[1]))
    if not helper:
        return 3
    job = None
    try:
        image, born = image_and_birth(helper)
        if (
            not same_image(helper)
            or os.path.basename(image).lower() != "python.exe"
            or born != int(keeper[2])
        ):
            return 3
        name = "Global\\Temrax.Job." + token
        if mode == "hold":
            job = OpenJobObjectW(0x0004, False, name)
            if not job:
                return 4
        if not TerminateProcess(helper, 1) or WaitForSingleObject(helper, 5000) != 0:
            return 5
        if mode == "wrong-type":
            # The real job must be gone before this different type of test object can exist.
            deadline = time.monotonic() + 5
            while True:
                ctypes.set_last_error(0)
                event = CreateEventW(None, True, False, name)
                if event:
                    try:
                        if ctypes.get_last_error() == 183:
                            return 7
                        touch("helper.exited")
                        return 0 if until(lambda: os.path.exists("release.job"), RELEASE_TIMEOUT) else 8
                    finally:
                        CloseHandle(event)
                if time.monotonic() >= deadline:
                    return 9
                time.sleep(0.02)
        touch("helper.exited")
        if job and not until(lambda: os.path.exists("release.job"), RELEASE_TIMEOUT):
            return 6
        return 0
    finally:
        if job:
            CloseHandle(job)
        CloseHandle(helper)


def main(args):
    role = args[0]
    try:
        if role in ("leader", "contained", "member", "sender"):
            return group(role, args[1:])
        if role in ("ordinary-root", "ordinary-branch", "ordinary-grandchild"):
            ordinary(role)
            return 0
        if role == "hold":
            hold(args[1])
            return 0
        if role == "share":
            share(args[1])
            return 0
        if role == "crash":
            return crash(*args[1:5])
        return 2
    except Refused as refused:
        return refused.code


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
