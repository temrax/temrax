using System;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Threading;

// Test-only peer. Both endpoints run this same witness from the fixture directory.
class PipeWitness
{
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetNamedPipeServerProcessId(IntPtr pipe, out uint pid);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool DuplicateHandle(IntPtr source, IntPtr writer, IntPtr receiver, out IntPtr received, uint access, bool inherit, uint options);
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int role);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    const int Timeout = 20000;

    static void Wait(string name) {
        var clock = Stopwatch.StartNew();
        while (!File.Exists(name) && !File.Exists("witness.stop") && clock.ElapsedMilliseconds < Timeout) Thread.Sleep(20);
        if (!File.Exists(name)) throw new TimeoutException();
    }
    static void Hold(string name) {
        using (var pipe = new NamedPipeServerStream(name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous)) {
            var connection = pipe.BeginWaitForConnection(null, null);
            File.WriteAllText("peer.ready", "");
            if (!connection.AsyncWaitHandle.WaitOne(Timeout)) throw new TimeoutException();
            pipe.EndWaitForConnection(connection);
            var received = new IntPtr(new BinaryReader(pipe).ReadInt64());
            try {
                File.WriteAllText("writer.held", "");
                Wait("release.writer");
            } finally { CloseHandle(received); }
        }
    }
    static void ShareOwnOutput(string name) {
        using (var pipe = new NamedPipeClientStream(".", name, PipeDirection.InOut)) {
            pipe.Connect(Timeout);
            uint pid;
            if (!GetNamedPipeServerProcessId(pipe.SafePipeHandle.DangerousGetHandle(), out pid)) throw new IOException();
            using (var self = Process.GetCurrentProcess())
            using (var receiver = Process.GetProcessById((int)pid)) {
                if (receiver.MainModule.FileName != self.MainModule.FileName) throw new IOException();
                IntPtr received;
                if (!DuplicateHandle(self.Handle, GetStdHandle(-11), receiver.Handle, out received, 0, false, 2)) throw new IOException();
                new BinaryWriter(pipe).Write(received.ToInt64());
            }
        }
    }
    static Process Child(string role) {
        return Process.Start(new ProcessStartInfo(Process.GetCurrentProcess().MainModule.FileName, role) { UseShellExecute = false });
    }
    static int Main(string[] args) {
        try {
            switch (args[0]) {
                case "hold": Hold(args[1]); break;
                case "share": ShareOwnOutput(args[1]); break;
                case "ordinary-root": using (Child("ordinary-branch")) Wait("grandchild.ready"); break;
                case "ordinary-branch": using (Child("ordinary-grandchild")) Wait("grandchild.ready"); break;
                case "ordinary-grandchild":
                    File.WriteAllText("grandchild.ready", Process.GetCurrentProcess().Id.ToString());
                    Wait("release.grandchild");
                    break;
                default: return 2;
            }
            return 0;
        } catch (Exception) { return 3; }
    }
}
