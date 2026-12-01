using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

// This fixture only stops the identified helper compiled in the current proof's private slot.
class CrashWitness
{
    [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr OpenJobObjectW(uint access, bool inherit, string name);
    [DllImport("kernel32")] static extern bool CloseHandle(IntPtr handle);

    static int Main(string[] args) {
        string slot = Path.GetFullPath(args[0]);
        string generation = Path.Combine(slot, "generation-" + Int32.Parse(args[1]));
        string[] keeper = File.ReadAllLines(Path.Combine(generation, "keeper"));
        Guid token = Guid.ParseExact(args[2], "D");
        if (keeper.Length != 3 || keeper[0] != token.ToString("D")) return 2;
        using (var helper = Process.GetProcessById(Int32.Parse(keeper[1]))) {
            string image = helper.MainModule.FileName;
            string cache = Path.GetDirectoryName(image);
            if (!String.Equals(Path.GetDirectoryName(cache), slot, StringComparison.OrdinalIgnoreCase) ||
                !Path.GetFileName(cache).StartsWith("compiler-") || Path.GetFileName(image) != "keeper.exe" ||
                helper.StartTime.ToFileTimeUtc() != Int64.Parse(keeper[2], CultureInfo.InvariantCulture)) return 3;
            IntPtr job = IntPtr.Zero;
            try {
                if (args[3] == "hold") {
                    job = OpenJobObjectW(4, false, @"Global\Temrax.Job." + token);
                    if (job == IntPtr.Zero) return 4;
                }
                helper.Kill();
                if (!helper.WaitForExit(5000)) return 5;
                if (args[3] == "wrong-type") {
                    // The real job must be gone before this different type of test object can exist.
                    var timer = Stopwatch.StartNew();
                    for (;;) {
                        try {
                            bool created;
                            using (var alternate = new EventWaitHandle(false, EventResetMode.ManualReset,
                                     @"Global\Temrax.Job." + token, out created)) {
                                if (!created) return 7;
                                File.WriteAllText("helper.exited", "");
                                while (!File.Exists("release.job") && timer.ElapsedMilliseconds < 45000) Thread.Sleep(25);
                                return File.Exists("release.job") ? 0 : 8;
                            }
                        } catch (WaitHandleCannotBeOpenedException) {
                            if (timer.ElapsedMilliseconds >= 5000) return 9;
                            Thread.Sleep(20);
                        }
                    }
                }
                File.WriteAllText("helper.exited", "");
                if (job != IntPtr.Zero) {
                    var clock = Stopwatch.StartNew();
                    while (!File.Exists("release.job") && clock.ElapsedMilliseconds < 45000) Thread.Sleep(25);
                    if (!File.Exists("release.job")) return 6;
                }
            } finally { if (job != IntPtr.Zero) CloseHandle(job); }
        }
        return 0;
    }
}
