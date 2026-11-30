using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

// A detached test payload. Only the kernel can deliver the addressed console event.
class GroupWitness
{
    [DllImport("kernel32.dll")] static extern bool AllocConsole();
    [DllImport("kernel32.dll")] static extern bool SetConsoleCtrlHandler(Handler handler, bool add);
    [DllImport("kernel32.dll")] static extern bool GenerateConsoleCtrlEvent(uint kind, uint group);
    delegate bool Handler(uint kind);

    static readonly ManualResetEvent received = new ManualResetEvent(false);
    static readonly Handler handler = OnEvent;
    const uint CtrlBreak = 1;

    static bool OnEvent(uint kind)
    {
        if (kind == CtrlBreak) received.Set();
        return true;
    }

    static int Main()
    {
        if (!AllocConsole() || !SetConsoleCtrlHandler(handler, true)) return 1;
        uint ownPid = (uint)Process.GetCurrentProcess().Id;
        if (!GenerateConsoleCtrlEvent(CtrlBreak, ownPid)) return 2;
        return received.WaitOne(5000) ? 0 : 3;
    }
}
