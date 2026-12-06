// The Windows keeper as a Node script over node:ffi: the C# keeper's contract for one job, as a
// prototype outside the product. It runs as its own process so that it outlives its supervisor.
//
//   keeper <generation> <ticket>          (reads <generation>/request.json)
//   proof-keeper-without-notification <generation> <ticket>   (never associates the port)
//   birth <pid>  |  identity <pid> <birth>  |  cleanup <ticket>
//
// Blocking: the job wait polls the completion port for at most 50 ms per call on the main thread,
// between which the event loop runs; the pipe read blocks without bound, so it runs in a worker.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate as yieldToEventLoop, setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import type { DrainRequest, DrainResult } from './drain.ts';
import {
  JobAccess,
  NativeCallFailed,
  Status,
  Win32Error,
  activeProcessZero,
  associateCompletionPort,
  closeHandle,
  createJob,
  createOutputPipe,
  currentProcess,
  exitCodeOf,
  jobCounts,
  keeperPortKey,
  launchSuspendedInJob,
  nextPortPacket,
  ntJobName,
  openJob,
  openNullInput,
  openProcessForIdentity,
  processBirth,
  resumeThread,
  setKillOnClose,
  terminateJob,
  waitFor,
  win32ErrorOf,
} from './native.ts';
import { cancellationMarker, publish } from './records.ts';

const ExitCode = { done: 0, usage: 2, gone: 3, unknown: 4 } as const;
const portPollMilliseconds = 50;
const cleanupConfirmMilliseconds = 5000;
const ticketPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The request file the supervisor publishes in the generation folder before the keeper starts. */
export interface Request {
  timeoutMs: number;
  executable: string;
  cwd: string;
  args: string[];
}
interface Assignment extends Request {
  generation: string;
  ticket: string;
  notifications: boolean;
}

function startDrain(request: DrainRequest): Promise<DrainResult> {
  const worker = new Worker(new URL('./drain.ts', import.meta.url), { workerData: request });
  return new Promise((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', () => reject(new Error('drain-ended-without-result')));
  });
}

const sleeper = new Int32Array(new SharedArrayBuffer(4));
/** One wait for the job's empty notification; any port failure ends the keeper unconfirmed. */
function sawEmptyNotification(port: bigint): boolean {
  if (port === 0n) {
    Atomics.wait(sleeper, 0, 0, portPollMilliseconds);
    return false;
  }
  const packet = nextPortPacket(port, portPollMilliseconds);
  if (packet.status === Status.timeout) return false;
  if (packet.status !== Status.success) throw new NativeCallFailed('NtRemoveIoCompletion');
  return packet.key === keeperPortKey && packet.message === activeProcessZero;
}

async function supervise(a: Assignment): Promise<void> {
  const created = createJob(ntJobName(a.ticket));
  if (created.status === Status.objectNameCollision) throw new Error('job-name-occupied');
  if (created.status !== Status.success) throw new NativeCallFailed('NtCreateJobObject');
  const job = created.handle;
  let port = 0n;
  try {
    setKillOnClose(job);
    if (a.notifications) port = associateCompletionPort(job);
    const pipe = createOutputPipe();
    const input = openNullInput();
    publish(a.generation, 'intent', [a.ticket, 'launch']);
    let root;
    try {
      root = launchSuspendedInJob({
        executable: a.executable,
        args: a.args,
        cwd: a.cwd,
        job,
        input,
        output: pipe.writer,
      });
    } catch (error) {
      const counts = jobCounts(job);
      if (counts.total === 0 && counts.active === 0)
        publish(a.generation, 'receipt', [a.ticket, 'launch-failed']);
      throw error;
    } finally {
      closeHandle(pipe.writer);
      closeHandle(input);
    }
    const born = processBirth(root.process);
    publish(a.generation, 'root', [a.ticket, root.pid, born]);
    const marker = cancellationMarker(a.generation, a.ticket);
    let cancelled = existsSync(marker);
    if (cancelled) terminateJob(job, 1);
    else resumeThread(root.thread);
    closeHandle(root.thread);
    const output = startDrain({
      reader: pipe.reader,
      destination: a.generation + '\\output',
      generation: a.generation,
      ticket: a.ticket,
    });
    const started = Date.now();
    while (!sawEmptyNotification(port) || jobCounts(job).active !== 0) {
      if (!cancelled && (existsSync(marker) || Date.now() - started >= a.timeoutMs)) {
        terminateJob(job, 1);
        cancelled = true;
      }
      await yieldToEventLoop();
    }
    publish(a.generation, 'empty', [a.ticket, 'zero-members']);
    const drained = await output;
    const exit = exitCodeOf(root.process);
    closeHandle(root.process);
    if (drained.eof) {
      const completeness = drained.incomplete ? 'incomplete' : 'complete';
      publish(a.generation, 'receipt', [
        a.ticket,
        'confirmed-end',
        root.pid,
        born,
        exit,
        completeness,
        drained.lost,
      ]);
    }
  } finally {
    if (port !== 0n) closeHandle(port);
    closeHandle(job);
  }
}

async function keep(a: Assignment): Promise<number> {
  publish(a.generation, 'keeper', [a.ticket, process.pid, processBirth(currentProcess())]);
  try {
    await supervise(a);
    return ExitCode.done;
  } catch (error) {
    const reason = error instanceof NativeCallFailed ? error.call : String(error);
    publish(a.generation, 'error', [a.ticket, 'setup-failed', reason]);
    return ExitCode.usage;
  }
}

/** Tells a living process with this birth from a reused PID, an ended process and a failed query. */
function identity(pid: number, expectedBirth: bigint | undefined): number {
  const opened = openProcessForIdentity(pid);
  if (opened.status !== Status.success)
    return win32ErrorOf(opened.status) === Win32Error.invalidParameter
      ? ExitCode.gone
      : ExitCode.unknown;
  try {
    const birth = processBirth(opened.handle);
    if (expectedBirth === undefined) {
      process.stdout.write(String(birth));
      return ExitCode.done;
    }
    if (birth !== expectedBirth) return ExitCode.gone;
    const state = waitFor(opened.handle, 0);
    return state === 'timeout'
      ? ExitCode.done
      : state === 'signalled'
        ? ExitCode.gone
        : ExitCode.unknown;
  } catch {
    return ExitCode.unknown;
  } finally {
    closeHandle(opened.handle);
  }
}

/** After helper loss: only a job name that is not found counts as absent. */
async function cleanup(ticket: string): Promise<number> {
  const opened = openJob(ntJobName(ticket), JobAccess.terminate | JobAccess.query);
  if (opened.status !== Status.success)
    return win32ErrorOf(opened.status) === Win32Error.fileNotFound
      ? ExitCode.done
      : ExitCode.unknown;
  try {
    if (jobCounts(opened.handle).active === 0) return ExitCode.done;
    terminateJob(opened.handle, 1);
    const deadline = Date.now() + cleanupConfirmMilliseconds;
    while (jobCounts(opened.handle).active !== 0) {
      if (Date.now() >= deadline) return ExitCode.unknown;
      await delay(20);
    }
    return ExitCode.done;
  } catch {
    return ExitCode.unknown;
  } finally {
    closeHandle(opened.handle);
  }
}

async function dispatch(args: string[]): Promise<number> {
  const [mode, ...rest] = args;
  if (mode === 'birth' && rest.length === 1) return identity(Number(rest[0]), undefined);
  if (mode === 'identity' && rest.length === 2) return identity(Number(rest[0]), BigInt(rest[1]!));
  if (mode === 'cleanup' && rest.length === 1 && ticketPattern.test(rest[0]!))
    return cleanup(rest[0]!);
  const keeperModes = ['keeper', 'proof-keeper-without-notification'];
  if (!keeperModes.includes(mode!) || rest.length !== 2 || !ticketPattern.test(rest[1]!))
    return ExitCode.usage;
  const [generation, ticket] = rest as [string, string];
  const request = JSON.parse(readFileSync(join(generation, 'request.json'), 'utf8')) as Request;
  return keep({ generation, ticket, ...request, notifications: mode === 'keeper' });
}

process.exitCode = await dispatch(process.argv.slice(2)).catch(() => ExitCode.unknown);
