// Reports the console window of a supervised root and of a child it starts.
// GetConsoleWindow returns zero only for a console that has no window at all;
// a classic console window and a delegated terminal both return a handle.
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;

static class ConsoleProbe
{
    [DllImport("kernel32")] static extern IntPtr GetConsoleWindow();

    static int Main(string[] args)
    {
        string own = GetConsoleWindow().ToInt64().ToString();
        if (args.Length == 1 && args[0] == "leaf")
        {
            Console.Write(own);
            return 0;
        }
        // The child inherits the root's console like any descendant started without flags.
        var start = new ProcessStartInfo(Process.GetCurrentProcess().MainModule.FileName, "leaf")
        {
            UseShellExecute = false,
            RedirectStandardOutput = true,
        };
        using (var leaf = Process.Start(start))
        {
            string reported = leaf.StandardOutput.ReadToEnd();
            leaf.WaitForExit();
            Console.Write("root=" + own + " leaf=" + reported);
            return leaf.ExitCode;
        }
    }
}
