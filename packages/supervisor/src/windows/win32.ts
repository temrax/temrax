export const win32Source: string = String.raw`
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

internal static class Win32
{
    internal const uint NewGroup = 0x200, Suspended = 4;
    // NoWindow: the root gets a console without a window, which its descendants inherit.
    const uint ExtendedStartup = 0x80000, NoWindow = 0x8000000, UseStdHandles = 0x100, KillOnClose = 0x2000;
    const int BasicAccounting = 1, ExtendedLimits = 9;
    internal const int BrokenPipe = 109;
    internal static readonly IntPtr InvalidHandle = new IntPtr(-1);

    [StructLayout(LayoutKind.Sequential)] internal struct Startup {
        public int size; public IntPtr reserved, desktop, title;
        public uint x, y, width, height, columns, rows, fill, flags;
        public short show, reservedBytes; public IntPtr reservedData, input, output, error;
    }
    [StructLayout(LayoutKind.Sequential)] internal struct StartupEx { public Startup start; public IntPtr attributes; }
    [StructLayout(LayoutKind.Sequential)] internal struct ProcessHandles { public IntPtr process, thread; public uint pid, tid; }
    [StructLayout(LayoutKind.Sequential)] struct Inheritable { public int size; public IntPtr descriptor; public int inherit; }
    [StructLayout(LayoutKind.Sequential)] struct BasicLimits {
        public long processTime, jobTime; public uint flags; public UIntPtr minWorking, maxWorking;
        public uint limit; public UIntPtr affinity; public uint priority, scheduling;
    }
    [StructLayout(LayoutKind.Sequential)] struct Limits {
        public BasicLimits basic; public ulong readOps, writeOps, otherOps, readBytes, writeBytes, otherBytes;
        public UIntPtr processMemory, jobMemory, peakProcess, peakJob;
    }
    [StructLayout(LayoutKind.Sequential)] internal struct Counts {
        public long user, kernel, periodUser, periodKernel;
        public uint faults, total, active, terminated;
    }

    [DllImport("kernel32", SetLastError=true)] internal static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32", SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr CreateJobObjectW(IntPtr security, string name);
    [DllImport("kernel32", SetLastError=true, CharSet=CharSet.Unicode)] internal static extern IntPtr OpenJobObjectW(uint access, bool inherit, string name);
    [StructLayout(LayoutKind.Sequential)] struct PortAssociation { public IntPtr key, port; }
    [DllImport("kernel32", SetLastError=true)] static extern IntPtr CreateIoCompletionPort(IntPtr file, IntPtr existing, IntPtr key, uint threads);
    [DllImport("kernel32", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref PortAssociation value, int length);
    [DllImport("kernel32", SetLastError=true)] static extern bool GetQueuedCompletionStatus(IntPtr port, out uint message, out IntPtr key, out IntPtr process, uint timeout);
    [DllImport("kernel32", SetLastError=true)] internal static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32", SetLastError=true)] internal static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref Limits value, int length);
    [DllImport("kernel32", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job, int kind, out Counts value, int length, IntPtr returned);
    [DllImport("kernel32", SetLastError=true)] internal static extern bool TerminateJobObject(IntPtr job, uint exit);
    [DllImport("kernel32", SetLastError=true)] internal static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool inside);
    [DllImport("kernel32", SetLastError=true)] static extern bool CreatePipe(out IntPtr reader, out IntPtr writer, ref Inheritable security, uint size);
    [DllImport("kernel32", SetLastError=true)] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    [DllImport("kernel32", SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr CreateFileW(string name, uint access, uint share, ref Inheritable security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32", SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, uint flags, ref IntPtr bytes);
    [DllImport("kernel32", SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, UIntPtr attribute, IntPtr value, UIntPtr bytes, IntPtr previous, IntPtr returned);
    [DllImport("kernel32")] static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool CreateProcessW(string application, StringBuilder command, IntPtr processSecurity, IntPtr threadSecurity, bool inherit, uint flags, IntPtr env, string cwd, ref StartupEx start, out ProcessHandles handles);
    [DllImport("kernel32", SetLastError=true)] static extern bool GetProcessTimes(IntPtr process, out long created, out long ended, out long kernel, out long user);
    [DllImport("kernel32", SetLastError=true)] internal static extern bool GetExitCodeProcess(IntPtr process, out uint exit);
    [DllImport("kernel32", SetLastError=true)] internal static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32", SetLastError=true)] internal static extern bool WriteFile(IntPtr pipe, byte[] bytes, int length, out int count, IntPtr overlapped);
    [DllImport("kernel32", SetLastError=true)] internal static extern bool ReadFile(IntPtr pipe, byte[] bytes, int length, out int count, IntPtr overlapped);
    [DllImport("kernel32", SetLastError=true, CharSet=CharSet.Unicode)] internal static extern bool MoveFileExW(string source, string target, uint flags);
    [DllImport("kernel32", SetLastError=true)] internal static extern bool AllocConsole();
    [DllImport("kernel32")] internal static extern uint GetConsoleCP();
    [DllImport("kernel32", SetLastError=true)] internal static extern IntPtr GetStdHandle(int id);

    internal static void Check(bool success) { if (!success) throw new Win32Exception(Marshal.GetLastWin32Error()); }
    internal static long Birth(IntPtr process) {
        long created, ended, kernel, user;
        Check(GetProcessTimes(process, out created, out ended, out kernel, out user));
        return created;
    }
    internal static string JobName(string ticket) { return @"Global\Temrax.Job." + Guid.ParseExact(ticket, "D").ToString("D"); }
    internal static IntPtr NewJob(string ticket) {
        var job = CreateJobObjectW(IntPtr.Zero, JobName(ticket));
        int error = Marshal.GetLastWin32Error();
        if (job != IntPtr.Zero && error == 183) { CloseHandle(job); throw new IOException("job-name-occupied"); }
        Check(job != IntPtr.Zero);
        var limits = new Limits();
        limits.basic.flags = KillOnClose;
        Check(SetInformationJobObject(job, ExtendedLimits, ref limits, Marshal.SizeOf(limits)));
        return job;
    }
    internal static IntPtr CompletionPort(IntPtr job) {
        var port = CreateIoCompletionPort(InvalidHandle, IntPtr.Zero, IntPtr.Zero, 1);
        Check(port != IntPtr.Zero);
        var binding = new PortAssociation { key = new IntPtr(1), port = port };
        Check(SetInformationJobObject(job, 7, ref binding, Marshal.SizeOf(binding)));
        return port;
    }
    internal static bool ObservedEmpty(IntPtr port) {
        uint message; IntPtr key, process;
        if (GetQueuedCompletionStatus(port, out message, out key, out process, 50))
            return key == new IntPtr(1) && message == 4;
        int error = Marshal.GetLastWin32Error();
        if (error == 258) return false;
        throw new Win32Exception(error);
    }
    internal static Counts Members(IntPtr job) {
        Counts counts;
        Check(QueryInformationJobObject(job, BasicAccounting, out counts, Marshal.SizeOf(typeof(Counts)), IntPtr.Zero));
        return counts;
    }
    internal static IntPtr InputAndPipe(out IntPtr reader, out IntPtr writer, bool streaming = false) {
        var security = new Inheritable { size = Marshal.SizeOf(typeof(Inheritable)), inherit = 1 };
        Check(CreatePipe(out reader, out writer, ref security, 0));
        Check(SetHandleInformation(reader, 1, 0));
        var input = streaming ? GetStdHandle(-10) : CreateFileW("NUL", 0x80000000, 3, ref security, 3, 0, IntPtr.Zero);
        Check(input != IntPtr.Zero);
        if (streaming) Check(SetHandleInformation(input, 1, 1));
        Check(input != InvalidHandle);
        return input;
    }
    static string Quote(string value) {
        var quoted = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in value) {
            if (c == '\\') { slashes++; continue; }
            quoted.Append('\\', c == '"' ? 2 * slashes + 1 : slashes);
            quoted.Append(c);
            slashes = 0;
        }
        return quoted.Append('\\', 2 * slashes).Append('"').ToString();
    }
    internal static ProcessHandles Create(string exe, string[] args, string cwd, uint flags, ref StartupEx startup, bool inherit) {
        var line = new StringBuilder(String.Join(" ", new [] { exe }.Concat(args).Select(Quote)));
        ProcessHandles handles;
        Check(CreateProcessW(exe, line, IntPtr.Zero, IntPtr.Zero, inherit, flags, IntPtr.Zero, cwd, ref startup, out handles));
        return handles;
    }
    internal static ProcessHandles LaunchRoot(string exe, string[] args, string cwd, IntPtr job, IntPtr input, IntPtr writer, IntPtr errors) {
        IntPtr bytes = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref bytes);
        Check(bytes != IntPtr.Zero);
        var list = Marshal.AllocHGlobal(bytes);
        var values = Marshal.AllocHGlobal(4 * IntPtr.Size);
        try {
            Check(InitializeProcThreadAttributeList(list, 2, 0, ref bytes));
            try {
                Marshal.WriteIntPtr(values, input);
                Marshal.WriteIntPtr(values, IntPtr.Size, writer);
                Marshal.WriteIntPtr(values, 2 * IntPtr.Size, errors);
                Marshal.WriteIntPtr(values, 3 * IntPtr.Size, job);
                Check(UpdateProcThreadAttribute(list, 0, (UIntPtr)0x20002, values, (UIntPtr)((errors == writer ? 2 : 3) * IntPtr.Size), IntPtr.Zero, IntPtr.Zero));
                Check(UpdateProcThreadAttribute(list, 0, (UIntPtr)0x2000D, IntPtr.Add(values, 3 * IntPtr.Size), (UIntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero));
                var start = new StartupEx { attributes = list };
                start.start.size = Marshal.SizeOf(start);
                start.start.flags = UseStdHandles;
                start.start.input = input;
                start.start.output = writer;
                start.start.error = errors;
                return Create(exe, args, cwd, ExtendedStartup | NoWindow | NewGroup | Suspended, ref start, true);
            } finally { DeleteProcThreadAttributeList(list); }
        } finally { Marshal.FreeHGlobal(list); Marshal.FreeHGlobal(values); }
    }
}
`;
