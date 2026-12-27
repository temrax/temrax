// The synchronous supervisor waits on a worker so Node can drain both private pipes.
import { spawn } from 'node:child_process';
import { parentPort, workerData, type MessagePort } from 'node:worker_threads';
import type { CallReport } from '../helper.ts';

interface Request {
  readonly line: string;
  readonly number: number;
  readonly port: MessagePort;
  readonly ready: Int32Array;
}

const { executable, source, user, windows } = workerData;
const child = spawn(executable, ['-I', '-S', '-B', '-c', source, user], {
  windowsHide: true,
  env: { SystemRoot: windows },
});
let pending: Request | undefined;
let failure: CallReport | undefined;
let reply = '';

function finish(answer: { allowed: boolean } | { failure: CallReport }) {
  if (!pending) return;
  const { port, ready } = pending;
  pending = undefined;
  port.postMessage(answer);
  port.close();
  Atomics.store(ready, 0, 1);
  Atomics.notify(ready, 0);
}

function stop() {
  if (child.exitCode === null && child.signalCode === null && child.pid) child.kill();
}

function lost(report: CallReport) {
  failure ??= report;
  finish({ failure });
  stop();
}

function failed(error: NodeJS.ErrnoException) {
  lost({ error: { code: error.code, errno: error.errno } });
}

child.on('error', failed);
child.stdin.on('error', failed);
child.stderr.on('error', failed);
child.stdout.on('error', failed);
child.on('close', (status, signal) => lost({ status, signal, stderr: 'storage reader exited' }));
child.stderr.on('data', (bytes: Buffer) => lost({ stderr: bytes.toString('utf8', 0, 4096) }));
child.stdout.on('data', (bytes: Buffer) => {
  if (!pending || bytes.length + reply.length > 32) return lost({});
  reply += bytes.toString('latin1');
  if (!reply.includes('\n')) return;
  const allowed = reply === pending.number + ' 0\n';
  if (!allowed && reply !== pending.number + ' 1\n') return lost({});
  reply = '';
  finish({ allowed });
});

parentPort!.on('message', (request: Request | null) => {
  if (!request) {
    parentPort!.close();
    stop();
    return;
  }
  pending = request;
  if (failure) return finish({ failure });
  child.stdin.write(request.line);
});
parentPort!.on('close', stop);
