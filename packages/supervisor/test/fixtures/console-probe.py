"""Reports the console window of a supervised root and of a child it starts.

GetConsoleWindow returns zero only for a console that has no window at all; a classic console
window and a delegated terminal both return a handle. Run as `python -I -S -B console-probe.py` by
the signed python.exe of the keeper's pinned runtime; the leaf is the same script with `leaf`.
"""

import ctypes
import subprocess
import sys

kernel32 = ctypes.WinDLL("kernel32")
kernel32.GetConsoleWindow.restype = ctypes.c_void_p
kernel32.GetConsoleWindow.argtypes = ()
own = str(kernel32.GetConsoleWindow() or 0)

if sys.argv[1:] == ["leaf"]:
    sys.stdout.write(own)
    sys.exit(0)

# The child inherits the root's console like any descendant started without flags.
leaf = subprocess.run(
    [sys.executable, "-I", "-S", "-B", __file__, "leaf"], stdout=subprocess.PIPE, check=False
)
sys.stdout.write("root=" + own + " leaf=" + leaf.stdout.decode("ascii"))
sys.exit(leaf.returncode)
