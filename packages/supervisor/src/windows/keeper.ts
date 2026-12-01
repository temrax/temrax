export const keeperSource: string = String.raw`
internal static class Keeper
{
    static string generation, ticket;
    static bool streaming;
    static int timeout = 3600000;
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
    // Bounded forwarding applies backpressure while the reader makes progress.
    // After three seconds without progress, drain and count lost bytes instead.
    // Main exits after publishing an incomplete receipt; stalled background threads die with it.
    internal sealed class Forwarder {
        readonly System.Collections.Concurrent.BlockingCollection<byte[]> pending = new System.Collections.Concurrent.BlockingCollection<byte[]>(4);
        readonly IntPtr output;
        readonly System.Threading.Thread worker;
        long saved;
        bool stalled;
        internal Forwarder(IntPtr stream) {
            output = stream;
            worker = new System.Threading.Thread(() => {
                try {
                    foreach (var bytes in pending.GetConsumingEnumerable()) {
                        var remaining = bytes;
                        while (remaining.Length != 0) {
                            int written;
                            bool success = Win32.WriteFile(output, remaining, remaining.Length, out written, IntPtr.Zero);
                            System.Threading.Interlocked.Add(ref saved, written);
                            if (!success || written == 0) return;
                            remaining = remaining.Skip(written).ToArray();
                        }
                    }
                } catch (IOException) { }
            });
            worker.IsBackground = true;
            worker.Start();
        }
        bool WaitFor(Func<bool> ready) {
            var clock = Stopwatch.StartNew();
            long previous = System.Threading.Interlocked.Read(ref saved);
            while (!ready()) {
                long current = System.Threading.Interlocked.Read(ref saved);
                if (current != previous) { previous = current; clock.Restart(); }
                else if (!worker.IsAlive || clock.ElapsedMilliseconds >= 3000) return false;
            }
            return true;
        }
        internal void Offer(byte[] bytes, int count) {
            if (stalled) return;
            var copy = new byte[count]; Array.Copy(bytes, copy, count);
            stalled = !WaitFor(() => pending.TryAdd(copy, 50));
        }
        internal long Finish(long total) {
            pending.CompleteAdding();
            if (!stalled) WaitFor(() => worker.Join(50));
            return total - System.Threading.Interlocked.Read(ref saved);
        }
    }
    internal sealed class Drain {
        internal bool eof;
        internal long lost;
        internal bool incomplete;
        internal void Run(IntPtr reader, string destination, string folder, string token, IntPtr forwarded = default(IntPtr)) {
            FileStream output = null;
            Forwarder forwarder = forwarded == IntPtr.Zero ? null : new Forwarder(forwarded);
            long total = 0;
            try {
                try { if (forwarder == null) output = new FileStream(destination, FileMode.CreateNew,
                                              FileAccess.Write, FileShare.ReadWrite, 1); }
                catch (IOException) { incomplete = true; }
                catch (UnauthorizedAccessException) { incomplete = true; }
                var bytes = new byte[32768];
                while (true) {
                    int count;
                    if (!Win32.ReadFile(reader, bytes, bytes.Length, out count, IntPtr.Zero)) {
                        int error = Marshal.GetLastWin32Error();
                        eof = error == Win32.BrokenPipe;
                        if (!eof) {
                            for (;;) {
                                try { Publish(Path.Combine(folder, "read-error"), token + "\n" + error); break; }
                                catch (IOException) { }
                                catch (UnauthorizedAccessException) { }
                                catch (Win32Exception) { }
                                System.Threading.Thread.Sleep(100);
                            }
                        }
                        break;
                    }
                    total += count;
                    if (forwarder != null) forwarder.Offer(bytes, count);
                    else {
                        if (!incomplete) {
                            try { output.Write(bytes, 0, count); }
                            catch (IOException) { incomplete = true; }
                        }
                        if (incomplete) lost += count;
                    }
                }
            } finally {
                if (forwarder != null) {
                    lost = forwarder.Finish(total);
                    incomplete = lost != 0;
                }
                if (output != null) {
                    try { output.Flush(true); output.Dispose(); }
                    catch (IOException) { incomplete = true; }
                }
                Win32.CloseHandle(reader);
            }
        }
    }
    static void Supervise(string exe, string[] args, string cwd) {
        var job = Win32.NewJob(ticket);
        var port = Win32.CompletionPort(job);
        try {
            IntPtr reader, writer;
            var input = Win32.InputAndPipe(out reader, out writer, streaming);
            IntPtr errorReader = IntPtr.Zero, errorWriter = writer;
            if (streaming) {
                var unused = Win32.InputAndPipe(out errorReader, out errorWriter);
                Win32.CloseHandle(unused);
            }
            Record("intent", "launch");
            Win32.ProcessHandles root;
            try { root = Win32.LaunchRoot(exe, args, cwd, job, input, writer, errorWriter); }
            catch (Win32Exception) {
                var counts = Win32.Members(job);
                if (counts.total == 0 && counts.active == 0) Receipt("launch-failed");
                throw;
            } finally { Win32.CloseHandle(writer); if (streaming) Win32.CloseHandle(errorWriter); Win32.CloseHandle(input); }
            long born = Win32.Birth(root.process);
            Record("root", root.pid, born);
            string cancellation = Path.Combine(generation, "cancel-" + ticket);
            bool cancelled = Directory.Exists(cancellation);
            if (cancelled) Win32.Check(Win32.TerminateJobObject(job, 1));
            else Win32.Check(Win32.ResumeThread(root.thread) != UInt32.MaxValue);
            Win32.CloseHandle(root.thread);
            var drain = new Drain();
            var pump = new System.Threading.Thread(() => drain.Run(reader, Path.Combine(generation, "output"), generation, ticket, streaming ? Win32.GetStdHandle(-11) : IntPtr.Zero));
            pump.IsBackground = true;
            pump.Start();
            var errorDrain = new Drain();
            var errorPump = new System.Threading.Thread(() => errorDrain.Run(errorReader, null, generation, ticket, Win32.GetStdHandle(-12)));
            errorPump.IsBackground = true;
            if (streaming) errorPump.Start();
            var clock = Stopwatch.StartNew();
            while (!Win32.ObservedEmpty(port) || Win32.Members(job).active != 0) {
                if (!cancelled && (Directory.Exists(cancellation) || clock.ElapsedMilliseconds >= timeout)) {
                    Win32.Check(Win32.TerminateJobObject(job, 1));
                    cancelled = true;
                }
            }
            Record("empty", "zero-members");
            pump.Join();
            if (streaming) errorPump.Join();
            uint exit;
            Win32.Check(Win32.GetExitCodeProcess(root.process, out exit));
            Win32.CloseHandle(root.process);
            if (drain.eof && (!streaming || errorDrain.eof)) Receipt("confirmed-end", root.pid, born, exit, drain.incomplete || errorDrain.incomplete ? "incomplete" : "complete", drain.lost + errorDrain.lost);
        } finally { Win32.CloseHandle(port); Win32.CloseHandle(job); }
    }
    // Identity probes distinguish a reused PID, a terminated process and a failed OS query.
    static int Identity(string[] args) {
        var process = Win32.OpenProcess(0x101000, false, UInt32.Parse(args[1]));
        if (process == IntPtr.Zero) return Marshal.GetLastWin32Error() == 87 ? 3 : 4;
        try {
            long birth = Win32.Birth(process);
            if (args[0] == "birth") { Console.Write(birth); return 0; }
            if (birth.ToString() != args[2]) return 3;
            uint wait = Win32.WaitForSingleObject(process, 0);
            return wait == 0 ? 3 : wait == 258 ? 0 : 4;
        } finally { Win32.CloseHandle(process); }
    }
    static int Cleanup(string token) {
        var job = Win32.OpenJobObjectW(0x0004 | 0x0008, false, Win32.JobName(token));
        if (job == IntPtr.Zero) return Marshal.GetLastWin32Error() == 2 ? 0 : 4;
        try {
            if (Win32.Members(job).active == 0) return 0;
            Win32.Check(Win32.TerminateJobObject(job, 1));
            return Win32.Members(job).active == 0 ? 0 : 4;
        } finally { Win32.CloseHandle(job); }
    }
    static int Dispatch(string[] args) {
        if ((args[0] == "identity" && args.Length == 3) || (args[0] == "birth" && args.Length == 2)) return Identity(args);
        if (args[0] == "seal" && args.Length == 3) { Publish(Path.Combine(args[1], "keeper"), args[2] + "\nretired"); return 0; }
        if (args[0] == "cleanup" && args.Length == 2) return Cleanup(args[1]);
        if (args.Length < 6 || (args[0] != "keeper" && args[0] != "stream" && args[0] != "file")) return 2;
        streaming = args[0] == "stream";
        if (args[0] != "keeper") timeout = Int32.Parse(args[6]);
        generation = args[1];
        string attempt = args[2];
        ticket = args[3];
        try {
            using (var self = Process.GetCurrentProcess()) {
                Record("keeper", self.Id, Win32.Birth(self.Handle));
                if (!streaming && Win32.GetConsoleCP() == 0) Win32.Check(Win32.AllocConsole());
                Supervise(args[4], args.Skip(args[0] == "keeper" ? 6 : 7).ToArray(), args[5]);
            }
            return 0;
        } catch (Exception error) {
            Publish(Path.Combine(attempt, "error"), "setup-failed " + error.GetType().Name + " " + error.HResult);
            return 2;
        }
    }
    static int Main(string[] args) {
        try { return Dispatch(args); } catch (Exception) { return 4; }
    }
}
`;
