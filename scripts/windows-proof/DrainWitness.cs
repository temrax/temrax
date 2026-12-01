using System;
using System.IO;
using Microsoft.Win32.SafeHandles;

class DrainWitness
{
    static int Main(string[] args) {
        IntPtr reader, writer;
        var input = Win32.InputAndPipe(out reader, out writer);
        Win32.CloseHandle(input);
        var drain = new Keeper.Drain();
        var pump = new System.Threading.Thread(() => drain.Run(reader, args[0]));
        pump.Start();
        var bytes = new byte[16384];
        using (var output = new FileStream(new SafeFileHandle(writer, true), FileAccess.Write)) {
            for (int i = 0; i < 16; i++) output.Write(bytes, 0, bytes.Length);
        }
        if (!pump.Join(5000)) return 1;
        return drain.eof && drain.incomplete && drain.lost == 16 * bytes.Length ? 0 : 2;
    }
}
