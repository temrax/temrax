export const keeperSource: string = String.raw`
internal static class Keeper
{
    static string generation, ticket;
    static readonly Encoding Utf8 = new UTF8Encoding(false, true);
    static void Publish(string file, string message) {
        string temp = file + "." + Guid.NewGuid().ToString("N") + ".tmp";
        using (var output = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
            var bytes = Utf8.GetBytes(message);
            output.Write(bytes, 0, bytes.Length);
            output.Flush(true);
        }
        Win32.Check(Win32.MoveFileExW(temp, file, 8));
    }
    static void Record(string name, params object[] fields) {
        Publish(Path.Combine(generation, name), String.Join("\n", new object[] { ticket }.Concat(fields)));
    }
    static void Receipt(params object[] fields) {
        for (int attempt = 0; ; attempt++) {
            try { Record("receipt", fields); return; }
            catch (IOException) { if (attempt == 3) throw; }
            catch (Win32Exception) { if (attempt == 3) throw; }
            System.Threading.Thread.Sleep(100);
        }
    }
    internal sealed class Drain {
        internal bool eof;
        internal long lost;
        internal bool incomplete;
        internal void Run(IntPtr reader, string destination) {
            FileStream output = null;
            try {
                try { output = new FileStream(destination, FileMode.CreateNew,
                                              FileAccess.Write, FileShare.ReadWrite, 1); }
                catch (IOException) { incomplete = true; }
                catch (UnauthorizedAccessException) { incomplete = true; }
                var bytes = new byte[32768];
                while (true) {
                    int count;
                    if (!Win32.ReadFile(reader, bytes, bytes.Length, out count, IntPtr.Zero)) {
                        eof = Marshal.GetLastWin32Error() == Win32.BrokenPipe;
                        break;
                    }
                    if (!incomplete) {
                        try { output.Write(bytes, 0, count); }
                        catch (IOException) { incomplete = true; }
                    }
                    if (incomplete) lost += count;
                }
            } finally {
                if (output != null) {
                    try { output.Flush(true); output.Dispose(); }
                    catch (IOException) { incomplete = true; }
                }
                Win32.CloseHandle(reader);
            }
        }
    }
    static void Supervise(string exe, string[] args, string cwd) {
        var job = Win32.NewJob();
        try {
            IntPtr reader, writer;
            var input = Win32.InputAndPipe(out reader, out writer);
            Record("intent", "launch");
            Win32.ProcessHandles root;
            try { root = Win32.LaunchRoot(exe, args, cwd, job, input, writer); }
            catch (Win32Exception) {
                var counts = Win32.Members(job);
                if (counts.total == 0 && counts.active == 0) Receipt("launch-failed");
                throw;
            } finally { Win32.CloseHandle(writer); Win32.CloseHandle(input); }
            Win32.CloseHandle(root.thread);
            long born = Win32.Birth(root.process);
            Record("root", root.pid, born);
            var drain = new Drain();
            var pump = new System.Threading.Thread(() => drain.Run(reader, Path.Combine(generation, "output")));
            pump.IsBackground = true;
            pump.Start();
            bool cancelled = false;
            while (Win32.Members(job).active != 0) {
                if (!cancelled && Directory.Exists(Path.Combine(generation, "cancel-" + ticket))) {
                    Win32.Check(Win32.TerminateJobObject(job, 1));
                    cancelled = true;
                }
                System.Threading.Thread.Sleep(25);
            }
            Record("empty", "zero-members");
            pump.Join();
            uint exit;
            Win32.Check(Win32.GetExitCodeProcess(root.process, out exit));
            Win32.CloseHandle(root.process);
            if (drain.eof) Receipt("confirmed-end", root.pid, born, exit, drain.incomplete ? "incomplete" : "complete", drain.lost);
        } finally { Win32.CloseHandle(job); }
    }
    static int Identity(string[] args) {
        var process = Win32.OpenProcess(0x1000, false, UInt32.Parse(args[1]));
        if (process == IntPtr.Zero) return Marshal.GetLastWin32Error() == 87 ? 3 : 4;
        try { return Win32.Birth(process).ToString() == args[2] ? 0 : 3; }
        finally { Win32.CloseHandle(process); }
    }
    static int Dispatch(string[] args) {
        if (args[0] == "identity" && args.Length == 3) return Identity(args);
        if (args.Length < 6 || (args[0] != "keeper" && args[0] != "independent")) return 2;
        string attempt = args[2];
        try {
            using (var self = Process.GetCurrentProcess()) {
                bool inside;
                Win32.Check(Win32.IsProcessInJob(self.Handle, IntPtr.Zero, out inside));
                if (inside) {
                    if (args[0] == "independent") { Publish(Path.Combine(attempt, "error"), "host-job-retained after permitted creation"); return 2; }
                    args[0] = "independent";
                    var start = new Win32.StartupEx();
                    start.start.size = Marshal.SizeOf(typeof(Win32.Startup));
                    start.start.flags = 1;
                    Win32.ProcessHandles child;
                    try { child = Win32.Create(self.MainModule.FileName, args, Environment.CurrentDirectory,
                                             Win32.Breakaway | Win32.NewConsole, ref start, false); }
                    catch (Win32Exception error) { Publish(Path.Combine(attempt, "error"), "host-job-retained creation error " + error.NativeErrorCode); return 2; }
                    Win32.CloseHandle(child.thread); Win32.CloseHandle(child.process);
                    return 0;
                }
                if (Win32.GetConsoleCP() == 0) Win32.Check(Win32.AllocConsole());
                generation = args[1];
                ticket = args[3];
                string staging = Path.Combine(attempt, "reservation");
                Directory.CreateDirectory(staging);
                Publish(Path.Combine(staging, "keeper"), ticket + "\n" + self.Id + "\n" + Win32.Birth(self.Handle));
                if (!Win32.MoveFileExW(staging, generation, 8)) {
                    if (Directory.Exists(generation)) { Publish(Path.Combine(attempt,"error"), "occupied"); return 2; }
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                }
                Supervise(args[4], args.Skip(6).ToArray(), args[5]);
            }
            return 0;
        } catch (Exception error) {
            Publish(Path.Combine(attempt, "error"), "setup-failed " + error.GetType().Name + " " + error.HResult);
            return 2;
        }
    }
    static int Main(string[] args) {
        try { return Dispatch(args); } catch (Exception) { return 2; }
    }
}
`;
