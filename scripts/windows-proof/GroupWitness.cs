using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

// Test payloads share a console, but only the addressed group's handlers should run.
class GroupWitness
{
    [DllImport("kernel32.dll")] static extern bool AllocConsole();
    [DllImport("kernel32.dll")] static extern bool AttachConsole(uint processId);
    [DllImport("kernel32.dll")] static extern bool SetConsoleCtrlHandler(Handler handler, bool add);
    [DllImport("kernel32.dll")] static extern bool GenerateConsoleCtrlEvent(uint kind, uint group);
    delegate bool Handler(uint kind);

    const uint CtrlBreak = 1;
    const int TimeoutMs = 15000;
    static int deliveries;
    static readonly Handler handler = OnEvent;

    static bool OnEvent(uint kind)
    {
        if (kind == CtrlBreak) Interlocked.Increment(ref deliveries);
        return true;
    }

    static bool WaitUntil(Func<bool> ready)
    {
        var clock = Stopwatch.StartNew();
        while (!ready() && clock.ElapsedMilliseconds < TimeoutMs) Thread.Sleep(20);
        return ready();
    }

    static int Receive(string role)
    {
        File.WriteAllText(role + ".ready", "");
        if (!WaitUntil(() => Volatile.Read(ref deliveries) > 0 || File.Exists("group.stop"))) return 1;
        File.WriteAllText(role + ".observed", "");
        if (!WaitUntil(() => File.Exists("group.stop"))) return 2;
        return Volatile.Read(ref deliveries) == 1 ? 0 : 3;
    }

    static int Lead()
    {
        var start = new ProcessStartInfo(Process.GetCurrentProcess().MainModule.FileName, "member");
        start.UseShellExecute = false;
        using (var member = Process.Start(start))
        {
            int result = Receive("leader");
            if (!member.WaitForExit(TimeoutMs) || member.ExitCode != 0) return 4;
            return result;
        }
    }

    static int Send(uint leader)
    {
        if (!GenerateConsoleCtrlEvent(CtrlBreak, leader)) return 5;
        if (!WaitUntil(() => File.Exists("leader.observed") && File.Exists("member.observed"))) return 6;
        if (Volatile.Read(ref deliveries) != 0) return 7;
        // A second event to our own group proves this handler can receive events on the same console.
        if (!GenerateConsoleCtrlEvent(CtrlBreak, (uint)Process.GetCurrentProcess().Id)) return 8;
        return WaitUntil(() => Volatile.Read(ref deliveries) == 1) ? 0 : 9;
    }

    static int Main(string[] args)
    {
        string role = args[0];
        if (role == "leader" && !AllocConsole()) return 10;
        if (role == "sender" && !AttachConsole(uint.Parse(args[1]))) return 11;
        if (!SetConsoleCtrlHandler(handler, true)) return 12;
        if (role == "leader" || role == "contained") return Lead();
        if (role == "member") return Receive(role);
        return Send(uint.Parse(args[1]));
    }
}
