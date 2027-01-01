import { once } from 'node:events';
import { lstatSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import { disposableFolder } from '../disposable.ts';
import type { Command } from '../posix/state.ts';

// The caller has validated the command. The frame ends before the first byte of stdin.
function frame(command: Command, environment: Readonly<Record<string, string>>) {
  const fields = [
    ...Object.entries(environment).map(([name, value]) => name + '=' + value),
    '',
    command.cwd,
    command.executable,
    ...command.args,
  ];
  const body = Buffer.from(fields.join('\0') + '\0');
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
}

/** Bind each descriptor once inside a user-only directory. Never store job contents on disk. */
export async function openChannel(
  token: string,
  command: Command,
  environment: Readonly<Record<string, string>>,
) {
  const request = frame(command, environment);
  const dir = disposableFolder('io');
  const path = join(dir, 'io');
  const sockets = new Set<Socket>();
  const pending = new Set<Socket>();
  const missing = new Set(command.capture ? [0, 1, 2] : [0]);
  const capture = command.capture;
  let outputs = 2;
  let closed = false;
  function done() {
    if (closed) return;
    closed = true;
    capture?.detach?.removeEventListener('abort', abort);
    capture?.closed();
  }
  const server = createServer((socket) => {
    if (stopped) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    pending.add(socket);
    // A workload may exit without consuming its input. Only the receipt proves job end.
    socket.on('error', () => socket.destroy());
    socket.once('close', () => {
      sockets.delete(socket);
      pending.delete(socket);
    });
    function identify() {
      const prefix = socket.read(37) as Buffer | null;
      if (!prefix) return;
      socket.off('readable', identify);
      pending.delete(socket);
      const fd = prefix[36]! - 48;
      if (!prefix.subarray(0, 36).equals(Buffer.from(token)) || !missing.delete(fd)) {
        socket.destroy();
        return;
      }
      if (fd === 0) {
        socket.write(request);
        socket.end(command.input ?? '');
        socket.resume();
      } else {
        socket.on('data', (bytes: Buffer) =>
          capture!.output(fd === 1 ? 'stdout' : 'stderr', bytes),
        );
        socket.once('close', () => {
          if (--outputs === 0) done();
        });
        socket.resume();
      }
      if (missing.size === 0) stopListening();
    }
    socket.on('readable', identify);
  });
  let stopped = false;
  function stopListening() {
    if (stopped) return;
    stopped = true;
    if (server.listening) server.close();
    for (const socket of pending) socket.destroy();
    rmSync(dir, { recursive: true, force: true });
  }
  function abort() {
    stopListening();
    for (const socket of sockets) socket.destroy();
    done();
  }
  try {
    const entry = lstatSync(dir);
    if (
      !entry.isDirectory() ||
      entry.uid !== process.getuid!() ||
      (entry.mode & 0o077) !== 0 ||
      Buffer.byteLength(path) >= 104
    )
      throw new Error('private-channel-unavailable');
    server.listen(path);
    await once(server, 'listening');
    server.on('error', abort);
    if (capture?.detach !== undefined) {
      if (capture.detach.aborted) abort();
      else capture.detach.addEventListener('abort', abort, { once: true });
    }
    return { path, abort };
  } catch (error) {
    abort();
    throw error;
  }
}
