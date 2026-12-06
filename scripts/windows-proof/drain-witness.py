"""Witness of the keeper's output drain, run by the keeper's own python.exe:

    python.exe -I -S -B drain-witness.py <keeper folder> <generation> <ticket>

It loads keeper.py from <keeper folder> and drives its Drain directly. A pipe whose destination
cannot be opened counts every byte as lost and still ends at EOF; a read that fails with a real
operating-system error (reading from a write-only handle) publishes a read-error record and is no
EOF. Exit 0 when both hold.
"""

import os
import sys
import threading

sys.path.insert(0, sys.argv[1])
import keeper  # noqa: E402


def write_all(handle, data):
    written = keeper.DWORD()
    while data:
        keeper.check(keeper.WriteFile(handle, data, len(data), written, None))
        data = data[written.value :]


def main(args):
    generation, token = args[2], args[3]
    source, reader, writer = keeper.input_and_pipe()
    keeper.CloseHandle(source)
    drain = keeper.Drain()
    # The destination is the existing generation folder: it cannot be opened as a file.
    pump = threading.Thread(target=drain.run, args=(reader, generation, generation, token))
    pump.start()
    block = bytes(16384)
    for _ in range(16):
        write_all(writer, block)
    keeper.CloseHandle(writer)
    pump.join(5)
    if pump.is_alive():
        return 1
    if not drain.eof or not drain.incomplete or drain.lost != 16 * len(block):
        return 2
    source, reader, writer = keeper.input_and_pipe()
    keeper.CloseHandle(source)
    keeper.CloseHandle(reader)
    failed = keeper.Drain()
    failed.run(writer, os.path.join(generation, "test-output"), generation, token)
    recorded = os.path.exists(os.path.join(generation, "read-error"))
    return 0 if not failed.eof and recorded else 3


if __name__ == "__main__":
    code = main(sys.argv)
    sys.stdout.flush()
    os._exit(code)
