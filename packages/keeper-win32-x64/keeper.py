"""The Windows keeper: a Python script run by the unchanged, signed python.exe of the pinned
CPython embeddable runtime (record 0017, amendment of 2026-12-06).

It holds a supervised job's Job Object, pipes and records for the Windows adapter
(packages/supervisor/src/windows/index.ts), which runs it as:

    python.exe -I -S -B keeper.py keeper|file|stream <generation> <attempt> <ticket> <exe> <cwd> ...
    python.exe -I -S -B keeper.py identity <pid> <birth>  |  birth <pid>
    python.exe -I -S -B keeper.py seal <generation> <ticket>  |  cleanup <ticket>

Exit codes, record files and their lines are those of the C# keeper it replaces, verb for verb.
Windows calls go through ctypes with use_last_error=True: ctypes saves the thread's last error
right after each foreign call, so get_last_error() reads the code of that call and never one of a
later call. Standard library only.
"""

import ctypes
import os
import queue
import re
import sys
import threading
import time
import uuid
from ctypes import wintypes

kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

HANDLE = wintypes.HANDLE
DWORD = wintypes.DWORD
BOOL = wintypes.BOOL
SIZE_T = ctypes.c_size_t
ULONG_PTR = ctypes.c_size_t
LONGLONG = ctypes.c_longlong

NEW_GROUP = 0x200
SUSPENDED = 0x4
EXTENDED_STARTUP = 0x80000
# NoWindow: the root gets a console without a window, which its descendants inherit.
NO_WINDOW = 0x8000000
USE_STD_HANDLES = 0x100
KILL_ON_CLOSE = 0x2000
BASIC_ACCOUNTING = 1
PROCESS_LIST = 3
EXTENDED_LIMITS = 9
ASSOCIATE_COMPLETION_PORT = 7
ACTIVE_PROCESS_ZERO = 4
HANDLE_LIST = 0x20002
JOB_LIST = 0x2000D
BROKEN_PIPE = 109
ALREADY_EXISTS = 183
FILE_NOT_FOUND = 2
INVALID_PARAMETER = 87
WAIT_TIMEOUT = 258
MOVE_WRITE_THROUGH = 8
TERMINATE = 0x1
QUERY_LIMITED = 0x1000
INVALID_HANDLE = ctypes.c_void_p(-1).value

# The Microsoft compiler starts these two and leaves them running: one sends usage data, the other
# writes debug information and waits for the next compilation.
COMPILER_HELPERS = ("vctip.exe", "mspdbsrv.exe")


class SecurityAttributes(ctypes.Structure):
    _fields_ = [("length", DWORD), ("descriptor", ctypes.c_void_p), ("inherit", BOOL)]


class Startup(ctypes.Structure):
    _fields_ = [
        ("size", DWORD),
        ("reserved", wintypes.LPWSTR),
        ("desktop", wintypes.LPWSTR),
        ("title", wintypes.LPWSTR),
        ("x", DWORD),
        ("y", DWORD),
        ("width", DWORD),
        ("height", DWORD),
        ("columns", DWORD),
        ("rows", DWORD),
        ("fill", DWORD),
        ("flags", DWORD),
        ("show", wintypes.WORD),
        ("reserved_bytes", wintypes.WORD),
        ("reserved_data", ctypes.c_void_p),
        ("input", HANDLE),
        ("output", HANDLE),
        ("error", HANDLE),
    ]


class StartupEx(ctypes.Structure):
    _fields_ = [("start", Startup), ("attributes", ctypes.c_void_p)]


class ProcessHandles(ctypes.Structure):
    _fields_ = [("process", HANDLE), ("thread", HANDLE), ("pid", DWORD), ("tid", DWORD)]


class BasicLimits(ctypes.Structure):
    _fields_ = [
        ("process_time", LONGLONG),
        ("job_time", LONGLONG),
        ("flags", DWORD),
        ("min_working", SIZE_T),
        ("max_working", SIZE_T),
        ("limit", DWORD),
        ("affinity", ULONG_PTR),
        ("priority", DWORD),
        ("scheduling", DWORD),
    ]


class Limits(ctypes.Structure):
    _fields_ = [
        ("basic", BasicLimits),
        ("read_ops", ctypes.c_ulonglong),
        ("write_ops", ctypes.c_ulonglong),
        ("other_ops", ctypes.c_ulonglong),
        ("read_bytes", ctypes.c_ulonglong),
        ("write_bytes", ctypes.c_ulonglong),
        ("other_bytes", ctypes.c_ulonglong),
        ("process_memory", SIZE_T),
        ("job_memory", SIZE_T),
        ("peak_process", SIZE_T),
        ("peak_job", SIZE_T),
    ]


class Counts(ctypes.Structure):
    _fields_ = [
        ("user", LONGLONG),
        ("kernel", LONGLONG),
        ("period_user", LONGLONG),
        ("period_kernel", LONGLONG),
        ("faults", DWORD),
        ("total", DWORD),
        ("active", DWORD),
        ("terminated", DWORD),
    ]


class ProcessList(ctypes.Structure):
    _fields_ = [("assigned", DWORD), ("listed", DWORD), ("pids", ULONG_PTR * 64)]


class PortAssociation(ctypes.Structure):
    _fields_ = [("key", ctypes.c_void_p), ("port", HANDLE)]


def _declare(name, restype, *argtypes):
    function = getattr(kernel32, name)
    function.restype = restype
    function.argtypes = argtypes
    return function


P = ctypes.POINTER
CloseHandle = _declare("CloseHandle", BOOL, HANDLE)
CreateJobObjectW = _declare("CreateJobObjectW", HANDLE, ctypes.c_void_p, wintypes.LPCWSTR)
OpenJobObjectW = _declare("OpenJobObjectW", HANDLE, DWORD, BOOL, wintypes.LPCWSTR)
CreateIoCompletionPort = _declare("CreateIoCompletionPort", HANDLE, HANDLE, HANDLE, ULONG_PTR, DWORD)
SetInformationJobObject = _declare(
    "SetInformationJobObject", BOOL, HANDLE, ctypes.c_int, ctypes.c_void_p, DWORD
)
GetQueuedCompletionStatus = _declare(
    "GetQueuedCompletionStatus", BOOL, HANDLE, P(DWORD), P(ULONG_PTR), P(ctypes.c_void_p), DWORD
)
ResumeThread = _declare("ResumeThread", DWORD, HANDLE)
WaitForSingleObject = _declare("WaitForSingleObject", DWORD, HANDLE, DWORD)
QueryInformationJobObject = _declare(
    "QueryInformationJobObject", BOOL, HANDLE, ctypes.c_int, ctypes.c_void_p, DWORD, P(DWORD)
)
TerminateJobObject = _declare("TerminateJobObject", BOOL, HANDLE, wintypes.UINT)
CreatePipe = _declare("CreatePipe", BOOL, P(HANDLE), P(HANDLE), P(SecurityAttributes), DWORD)
SetHandleInformation = _declare("SetHandleInformation", BOOL, HANDLE, DWORD, DWORD)
CreateFileW = _declare(
    "CreateFileW", HANDLE, wintypes.LPCWSTR, DWORD, DWORD, P(SecurityAttributes), DWORD, DWORD, HANDLE
)
InitializeProcThreadAttributeList = _declare(
    "InitializeProcThreadAttributeList", BOOL, ctypes.c_void_p, DWORD, DWORD, P(SIZE_T)
)
UpdateProcThreadAttribute = _declare(
    "UpdateProcThreadAttribute",
    BOOL,
    ctypes.c_void_p,
    DWORD,
    ULONG_PTR,
    ctypes.c_void_p,
    SIZE_T,
    ctypes.c_void_p,
    P(SIZE_T),
)
DeleteProcThreadAttributeList = _declare("DeleteProcThreadAttributeList", None, ctypes.c_void_p)
CreateProcessW = _declare(
    "CreateProcessW",
    BOOL,
    wintypes.LPCWSTR,
    wintypes.LPWSTR,
    ctypes.c_void_p,
    ctypes.c_void_p,
    BOOL,
    DWORD,
    ctypes.c_void_p,
    wintypes.LPCWSTR,
    P(StartupEx),
    P(ProcessHandles),
)
GetProcessTimes = _declare(
    "GetProcessTimes", BOOL, HANDLE, P(LONGLONG), P(LONGLONG), P(LONGLONG), P(LONGLONG)
)
GetExitCodeProcess = _declare("GetExitCodeProcess", BOOL, HANDLE, P(DWORD))
OpenProcess = _declare("OpenProcess", HANDLE, DWORD, BOOL, DWORD)
IsProcessInJob = _declare("IsProcessInJob", BOOL, HANDLE, HANDLE, P(BOOL))
QueryFullProcessImageNameW = _declare(
    "QueryFullProcessImageNameW", BOOL, HANDLE, DWORD, wintypes.LPWSTR, P(DWORD)
)
TerminateProcess = _declare("TerminateProcess", BOOL, HANDLE, wintypes.UINT)
WriteFile = _declare("WriteFile", BOOL, HANDLE, ctypes.c_char_p, DWORD, P(DWORD), ctypes.c_void_p)
ReadFile = _declare("ReadFile", BOOL, HANDLE, ctypes.c_void_p, DWORD, P(DWORD), ctypes.c_void_p)
MoveFileExW = _declare("MoveFileExW", BOOL, wintypes.LPCWSTR, wintypes.LPCWSTR, DWORD)
AllocConsole = _declare("AllocConsole", BOOL)
GetConsoleCP = _declare("GetConsoleCP", wintypes.UINT)
GetStdHandle = _declare("GetStdHandle", HANDLE, DWORD)
GetCurrentProcess = _declare("GetCurrentProcess", HANDLE)
GetCurrentProcessId = _declare("GetCurrentProcessId", DWORD)


class Win32Error(OSError):
    """A failed Windows call with the code ctypes saved right after it."""

    def __init__(self, code):
        super().__init__(code, ctypes.FormatError(code))
        self.code = code


def check(success):
    if not success:
        raise Win32Error(ctypes.get_last_error())


def std_handle(role):
    # GetStdHandle takes a DWORD; the roles are the negative constants -10, -11 and -12.
    return GetStdHandle(role & 0xFFFFFFFF)


def birth(process):
    created, ended, kernel, user = LONGLONG(), LONGLONG(), LONGLONG(), LONGLONG()
    check(GetProcessTimes(process, created, ended, kernel, user))
    return created.value


NONCE = re.compile(r"[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}")


def job_name(ticket):
    # Guid.ParseExact(ticket, "D").ToString("D"): only the hyphenated form, written in lower case.
    if not NONCE.fullmatch(ticket):
        raise ValueError("invalid ticket")
    return "Global\\Temrax.Job." + str(uuid.UUID(ticket))


def parse_int(text, low, high):
    # Int32.Parse and UInt32.Parse: optional surrounding white space and sign, decimal digits only.
    match = re.fullmatch(r"\s*([+-]?)([0-9]+)\s*", text, re.ASCII)
    if not match:
        raise ValueError("invalid number")
    value = int(match.group(2)) * (-1 if match.group(1) == "-" else 1)
    if not low <= value <= high:
        raise OverflowError("number out of range")
    return value


def new_job(ticket):
    # The job must be new: a name that already exists is refused. The code is read even on success.
    ctypes.set_last_error(0)
    job = CreateJobObjectW(None, job_name(ticket))
    error = ctypes.get_last_error()
    if job and error == ALREADY_EXISTS:
        CloseHandle(job)
        raise OSError("job-name-occupied")
    if not job:
        raise Win32Error(error)
    limits = Limits()
    limits.basic.flags = KILL_ON_CLOSE
    check(SetInformationJobObject(job, EXTENDED_LIMITS, ctypes.byref(limits), ctypes.sizeof(limits)))
    return job


def completion_port(job):
    port = CreateIoCompletionPort(INVALID_HANDLE, None, 0, 1)
    check(port)
    binding = PortAssociation(1, port)
    check(
        SetInformationJobObject(
            job, ASSOCIATE_COMPLETION_PORT, ctypes.byref(binding), ctypes.sizeof(binding)
        )
    )
    return port


def observed_empty(port):
    message, key, overlapped = DWORD(), ULONG_PTR(), ctypes.c_void_p()
    if GetQueuedCompletionStatus(port, message, key, overlapped, 50):
        return key.value == 1 and message.value == ACTIVE_PROCESS_ZERO
    error = ctypes.get_last_error()
    if error == WAIT_TIMEOUT:
        return False
    raise Win32Error(error)


def members(job):
    counts = Counts()
    check(
        QueryInformationJobObject(
            job, BASIC_ACCOUNTING, ctypes.byref(counts), ctypes.sizeof(counts), None
        )
    )
    return counts


def is_compiler_helper(process, job):
    member, size = BOOL(), DWORD(32768)
    image = ctypes.create_unicode_buffer(size.value)
    return (
        IsProcessInJob(process, job, ctypes.byref(member))
        and member.value
        and QueryFullProcessImageNameW(process, 0, image, ctypes.byref(size))
        and os.path.basename(image.value).lower() in COMPILER_HELPERS
    )


def end_compiler_helpers(job):
    """Ends the members of the job once nothing but helpers of the Microsoft compiler is left.

    Any other member, or one that cannot be read, leaves all of them alone. An open handle keeps
    its PID from being reused, so the process that is checked is the process that is ended.
    """
    found, handles = ProcessList(), []
    # Leave a large or incomplete group alone.
    if not QueryInformationJobObject(
        job, PROCESS_LIST, ctypes.byref(found), ctypes.sizeof(found), None
    ):
        return
    if found.listed != found.assigned or found.listed > len(found.pids):
        return
    try:
        for pid in found.pids[: found.listed]:
            process = OpenProcess(TERMINATE | QUERY_LIMITED, False, pid)
            if not process:
                return
            handles.append(process)
            if not is_compiler_helper(process, job):
                return
        for process in handles:
            TerminateProcess(process, 0)
    finally:
        for process in handles:
            CloseHandle(process)


def input_and_pipe(streaming=False):
    security = SecurityAttributes(ctypes.sizeof(SecurityAttributes), None, 1)
    reader, writer = HANDLE(), HANDLE()
    check(CreatePipe(ctypes.byref(reader), ctypes.byref(writer), ctypes.byref(security), 0))
    check(SetHandleInformation(reader, 1, 0))
    if streaming:
        source = std_handle(-10)
    else:
        source = CreateFileW("NUL", 0x80000000, 3, ctypes.byref(security), 3, 0, None)
    check(source)
    if streaming:
        check(SetHandleInformation(source, 1, 1))
    check(source != INVALID_HANDLE)
    return source, reader.value, writer.value


def quote(value):
    quoted = ['"']
    slashes = 0
    for c in value:
        if c == "\\":
            slashes += 1
            continue
        quoted.append("\\" * (2 * slashes + 1 if c == '"' else slashes))
        quoted.append(c)
        slashes = 0
    quoted.append("\\" * (2 * slashes))
    quoted.append('"')
    return "".join(quoted)


def launch_root(exe, args, cwd, job, source, writer, errors):
    size = SIZE_T(0)
    InitializeProcThreadAttributeList(None, 2, 0, ctypes.byref(size))
    check(size.value != 0)
    attributes = ctypes.create_string_buffer(size.value)
    values = (HANDLE * 4)(source, writer, errors, job)
    check(InitializeProcThreadAttributeList(attributes, 2, 0, ctypes.byref(size)))
    try:
        width = ctypes.sizeof(HANDLE)
        count = 2 if errors == writer else 3
        check(
            UpdateProcThreadAttribute(
                attributes, 0, HANDLE_LIST, ctypes.addressof(values), count * width, None, None
            )
        )
        check(
            UpdateProcThreadAttribute(
                attributes, 0, JOB_LIST, ctypes.addressof(values) + 3 * width, width, None, None
            )
        )
        start = StartupEx()
        start.attributes = ctypes.addressof(attributes)
        start.start.size = ctypes.sizeof(start)
        start.start.flags = USE_STD_HANDLES
        start.start.input = source
        start.start.output = writer
        start.start.error = errors
        line = ctypes.create_unicode_buffer(" ".join(quote(part) for part in [exe, *args]))
        handles = ProcessHandles()
        flags = EXTENDED_STARTUP | NO_WINDOW | NEW_GROUP | SUSPENDED
        check(CreateProcessW(exe, line, None, None, True, flags, None, cwd, start, handles))
        return handles
    finally:
        DeleteProcThreadAttributeList(attributes)


class Keeper:
    def __init__(self):
        self.generation = None
        self.ticket = None
        self.streaming = False
        self.timeout = 3600000

    @staticmethod
    def publish(file, message):
        temp = file + "." + uuid.uuid4().hex + ".tmp"
        data = message.encode("utf-8")
        handle = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_BINARY)
        try:
            view = memoryview(data)
            while view:
                view = view[os.write(handle, view) :]
            os.fsync(handle)
        finally:
            os.close(handle)
        # Without MOVEFILE_REPLACE_EXISTING: a record that exists is never replaced, which makes
        # the keeper file the exclusive binding that the adapter's seal competes for.
        check(MoveFileExW(temp, file, MOVE_WRITE_THROUGH))

    def record(self, name, *fields):
        lines = [self.ticket, *(str(field) for field in fields)]
        self.publish(os.path.join(self.generation, name), "\n".join(lines))

    def receipt(self, *fields):
        attempt = 0
        while True:
            try:
                self.record("receipt", *fields)
                return
            except OSError:
                if attempt == 3:
                    raise
            attempt += 1
            time.sleep(0.1)

    def supervise(self, exe, args, cwd):
        job = new_job(self.ticket)
        port = completion_port(job)
        try:
            source, reader, writer = input_and_pipe(self.streaming)
            error_reader, error_writer = None, writer
            if self.streaming:
                unused, error_reader, error_writer = input_and_pipe()
                CloseHandle(unused)
            # A debug server of its own, so that no build outside this job uses the one ended with it.
            os.environ["_MSPDBSRV_ENDPOINT_"] = uuid.uuid4().hex
            self.record("intent", "launch")
            try:
                root = launch_root(exe, args, cwd, job, source, writer, error_writer)
            except Win32Error:
                counts = members(job)
                if counts.total == 0 and counts.active == 0:
                    self.receipt("launch-failed")
                raise
            finally:
                CloseHandle(writer)
                if self.streaming:
                    CloseHandle(error_writer)
                CloseHandle(source)
            born = birth(root.process)
            self.record("root", root.pid, born)
            cancellation = os.path.join(self.generation, "cancel-" + self.ticket)
            cancelled = os.path.isdir(cancellation)
            if cancelled:
                check(TerminateJobObject(job, 1))
            else:
                check(ResumeThread(root.thread) != 0xFFFFFFFF)
            CloseHandle(root.thread)
            drain = Drain()
            output = os.path.join(self.generation, "output")
            forwarded = std_handle(-11) if self.streaming else None
            pump = threading.Thread(
                target=drain.run,
                args=(reader, output, self.generation, self.ticket, forwarded),
                daemon=True,
            )
            pump.start()
            error_drain = Drain()
            error_pump = threading.Thread(
                target=error_drain.run,
                args=(error_reader, None, self.generation, self.ticket, std_handle(-12)),
                daemon=True,
            )
            if self.streaming:
                error_pump.start()
            started = time.monotonic()
            while not observed_empty(port) or members(job).active != 0:
                if not cancelled and (
                    os.path.isdir(cancellation)
                    or (time.monotonic() - started) * 1000 >= self.timeout
                ):
                    check(TerminateJobObject(job, 1))
                    cancelled = True
                elif WaitForSingleObject(root.process, 0) == 0:
                    end_compiler_helpers(job)
            self.record("empty", "zero-members")
            pump.join()
            if self.streaming:
                error_pump.join()
            code = DWORD()
            check(GetExitCodeProcess(root.process, ctypes.byref(code)))
            CloseHandle(root.process)
            if drain.eof and (not self.streaming or error_drain.eof):
                incomplete = drain.incomplete or error_drain.incomplete
                self.receipt(
                    "confirmed-end",
                    root.pid,
                    born,
                    code.value,
                    "incomplete" if incomplete else "complete",
                    drain.lost + error_drain.lost,
                )
        finally:
            CloseHandle(port)
            CloseHandle(job)

    def dispatch(self, args):
        if (len(args) == 3 and args[0] == "identity") or (len(args) == 2 and args[0] == "birth"):
            return identity(args)
        if len(args) == 3 and args[0] == "seal":
            self.publish(os.path.join(args[1], "keeper"), args[2] + "\nretired")
            return 0
        if len(args) == 2 and args[0] == "cleanup":
            return cleanup(args[1])
        if len(args) < 6 or args[0] not in ("keeper", "stream", "file"):
            return 2
        self.streaming = args[0] == "stream"
        if args[0] != "keeper":
            self.timeout = parse_int(args[6], -(2**31), 2**31 - 1)
        self.generation = args[1]
        attempt = args[2]
        self.ticket = args[3]
        try:
            self.record("keeper", GetCurrentProcessId(), birth(GetCurrentProcess()))
            if not self.streaming and GetConsoleCP() == 0:
                check(AllocConsole())
            rest = args[6:] if args[0] == "keeper" else args[7:]
            self.supervise(args[4], rest, args[5])
            return 0
        except Exception as error:
            code = getattr(error, "winerror", None) or 0
            self.publish(
                os.path.join(attempt, "error"),
                "setup-failed " + type(error).__name__ + " " + str(code),
            )
            return 2


# Bounded forwarding applies backpressure while the reader makes progress.
# After three seconds without progress, drain and count lost bytes instead.
# The keeper exits after publishing an incomplete receipt; stalled daemon threads die with it.
class Forwarder:
    def __init__(self, stream):
        self.pending = queue.Queue(4)
        self.output = stream
        self.saved = 0
        self.lock = threading.Lock()
        self.stalled = False
        self.closed = False
        self.worker = threading.Thread(target=self._forward, daemon=True)
        self.worker.start()

    def _forward(self):
        written = DWORD()
        while True:
            try:
                data = self.pending.get(timeout=0.05)
            except queue.Empty:
                if self.closed:
                    return
                continue
            remaining = data
            while remaining:
                success = WriteFile(self.output, remaining, len(remaining), written, None)
                with self.lock:
                    self.saved += written.value
                if not success or written.value == 0:
                    return
                remaining = remaining[written.value :]

    def _saved(self):
        with self.lock:
            return self.saved

    def _wait_for(self, ready):
        started = time.monotonic()
        previous = self._saved()
        while not ready():
            current = self._saved()
            if current != previous:
                previous = current
                started = time.monotonic()
            elif not self.worker.is_alive() or time.monotonic() - started >= 3:
                return False
        return True

    def offer(self, data):
        if self.stalled:
            return

        def added():
            try:
                self.pending.put(data, timeout=0.05)
                return True
            except queue.Full:
                return False

        self.stalled = not self._wait_for(added)

    def finish(self, total):
        self.closed = True
        if not self.stalled:

            def joined():
                self.worker.join(0.05)
                return not self.worker.is_alive()

            self._wait_for(joined)
        return total - self._saved()


class Drain:
    def __init__(self):
        self.eof = False
        self.lost = 0
        self.incomplete = False

    def run(self, reader, destination, folder, token, forwarded=None):
        output = None
        forwarder = Forwarder(forwarded) if forwarded else None
        total = 0
        try:
            try:
                if forwarder is None:
                    output = open(destination, "xb", buffering=0)
            except OSError:
                self.incomplete = True
            buffer = ctypes.create_string_buffer(32768)
            count = DWORD()
            while True:
                if not ReadFile(reader, buffer, len(buffer), count, None):
                    error = ctypes.get_last_error()
                    self.eof = error == BROKEN_PIPE
                    if not self.eof:
                        while True:
                            try:
                                Keeper.publish(
                                    os.path.join(folder, "read-error"), token + "\n" + str(error)
                                )
                                break
                            except OSError:
                                pass
                            time.sleep(0.1)
                    break
                total += count.value
                data = buffer.raw[: count.value]
                if forwarder is not None:
                    forwarder.offer(data)
                else:
                    if not self.incomplete:
                        try:
                            output.write(data)
                        except OSError:
                            self.incomplete = True
                    if self.incomplete:
                        self.lost += count.value
        finally:
            if forwarder is not None:
                self.lost = forwarder.finish(total)
                self.incomplete = self.lost != 0
            if output is not None:
                try:
                    output.flush()
                    os.fsync(output.fileno())
                    output.close()
                except OSError:
                    self.incomplete = True
            CloseHandle(reader)


# Identity probes distinguish a reused PID, a terminated process and a failed OS query.
def identity(args):
    process = OpenProcess(0x101000, False, parse_int(args[1], 0, 0xFFFFFFFF))
    if not process:
        return 3 if ctypes.get_last_error() == INVALID_PARAMETER else 4
    try:
        born = birth(process)
        if args[0] == "birth":
            sys.stdout.write(str(born))
            sys.stdout.flush()
            return 0
        if str(born) != args[2]:
            return 3
        wait = WaitForSingleObject(process, 0)
        return 3 if wait == 0 else 0 if wait == WAIT_TIMEOUT else 4
    finally:
        CloseHandle(process)


# Only ERROR_FILE_NOT_FOUND counts as an absent job; every other failure leaves cleanup open.
def cleanup(token):
    job = OpenJobObjectW(0x0004 | 0x0008, False, job_name(token))
    if not job:
        return 0 if ctypes.get_last_error() == FILE_NOT_FOUND else 4
    try:
        if members(job).active == 0:
            return 0
        check(TerminateJobObject(job, 1))
        return 0 if members(job).active == 0 else 4
    finally:
        CloseHandle(job)


def main():
    try:
        code = Keeper().dispatch(sys.argv[1:])
    except BaseException:
        code = 4
    # Leave without interpreter finalization: daemon threads may still block in a foreign call.
    os._exit(code)


if __name__ == "__main__":
    main()
