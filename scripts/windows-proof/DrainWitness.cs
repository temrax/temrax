using System;
using System.IO;
using Microsoft.Win32.SafeHandles;

class DrainWitness
{
    static int Main(string[] args) {
        using (var caller = System.Diagnostics.Process.GetProcessById(Int32.Parse(args[1]))) {
            bool member;
            Win32.Check(Win32.IsProcessInJob(caller.Handle, IntPtr.Zero, out member));
            Console.WriteLine("Node monitor in enclosing job: " + member);
        }
        IntPtr reader, writer;
        var input = Win32.InputAndPipe(out reader, out writer);
        Win32.CloseHandle(input);
        var drain = new Keeper.Drain();
        var pump = new System.Threading.Thread(() => drain.Run(reader, args[0], args[0], args[2]));
        pump.Start();
        var bytes = new byte[16384];
        using (var output = new FileStream(new SafeFileHandle(writer, true), FileAccess.Write)) {
            for (int i = 0; i < 16; i++) output.Write(bytes, 0, bytes.Length);
        }
        if (!pump.Join(5000)) return 1;
        if (!drain.eof || !drain.incomplete || drain.lost != 16 * bytes.Length) return 2;
        // Reading from our write-only handle produces a real non-EOF OS error.
        input = Win32.InputAndPipe(out reader, out writer);
        Win32.CloseHandle(input); Win32.CloseHandle(reader);
        var failed = new Keeper.Drain();
        failed.Run(writer, Path.Combine(args[0], "test-output"), args[0], args[2]);
        return !failed.eof && File.Exists(Path.Combine(args[0], "read-error")) ? 0 : 3;
    }
}
