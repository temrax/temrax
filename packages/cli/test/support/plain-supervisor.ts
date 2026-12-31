// Runs the jobs of a test without the keeper: the same command, started with `spawn`. Starting the
// real supervisor costs most of a second on Windows, and a test about a plan, a report or an answer
// says nothing about it. The real one stays the default. A test file asks for this one by calling
// `usePlainSupervisor()` before its tests.
//
// It proves nothing about supervision and refuses to look as if it did: a job that has to be
// stopped, by a cancellation, a time limit or too much output, fails the test. Such a test, and any
// about receipts, slots or a crash, keeps the real supervisor.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { mock } from 'node:test';
import { nativeExecution, type Execution } from '@temrax/supervisor/execution';
import {
  hostSupervisor,
  LaunchUnconfirmed,
  type Command,
  type HostSupervisor,
  type State,
  type Ticket,
} from '@temrax/supervisor/host';
import { executionWith } from '../../../supervisor/src/execution.ts';
import { connectIO, validateIO } from '../../../supervisor/src/io.ts';

const WINDOWS = process.platform === 'win32';
// Shaped like a creation time of the platform, and no process was ever born then.
const INVENTED_BIRTH = WINDOWS ? '100000000000000000' : '00000000-0000-4000-8000-000000000000:1';
const INVENTED_HELPER = { path: process.execPath, sha256: '0'.repeat(64) };
const SIGNAL_EXIT_BASE = 128;
const UNKNOWN_SIGNAL = 0;

interface Job {
  readonly child: ChildProcess;
  state: State;
  /** Why this supervisor cannot answer for the job any more. */
  unanswerable?: string;
}

const jobs = new Map<string, Job>();
const latest = new Map<string, Ticket>();
const signals: Readonly<Record<string, number>> = {
  SIGABRT: 6,
  SIGFPE: 8,
  SIGKILL: 9,
  SIGSEGV: 11,
  SIGPIPE: 13,
  SIGTERM: 15,
};

function checkCommand(command: Command): void {
  validateIO(command);
  if (
    !isAbsolute(command.executable) ||
    !isAbsolute(command.cwd) ||
    !statSync(command.executable).isFile() ||
    !statSync(command.cwd).isDirectory()
  )
    throw new Error('invalid-command');
}

function nextTicket(slot: string): Ticket {
  const previous = latest.get(slot);
  if (previous !== undefined && jobs.get(previous.token)!.state.state === 'running')
    throw new Error('the plain supervisor runs one job at a time in a job directory: ' + slot);
  const ticket = { slot, generation: (previous?.generation ?? 0) + 1, token: randomUUID() };
  // The one record another reader asks for by its place: the helper the job started with.
  const folder = join(slot, `generation-${ticket.generation}`);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, 'artifact'), JSON.stringify(INVENTED_HELPER), { flag: 'wx' });
  latest.set(slot, ticket);
  return ticket;
}

/** Ends a job the test left running and turns every later answer about it into a failure. */
function giveUp(job: Job, reason: string): void {
  job.unanswerable = `the plain supervisor cannot answer for ${reason}: use the real one here`;
  job.child.kill('SIGKILL');
}

function answer(ticket: Ticket): State {
  const job = jobs.get(ticket.token);
  if (job === undefined) return { state: 'unconfirmed', reason: 'record-unreadable' };
  if (job.unanswerable !== undefined) throw new Error(job.unanswerable);
  return job.state;
}

async function start(directory: string, command: Command): Promise<Ticket> {
  checkCommand(command);
  const slot = resolve(directory);
  const ticket = nextTicket(slot);
  const child = spawn(command.executable, [...command.args], {
    cwd: command.cwd,
    windowsHide: true,
    // The keeper gives a job its own session, away from the terminal of the test.
    detached: !WINDOWS,
    stdio: command.capture ? 'pipe' : 'ignore',
    ...(command.env ? { env: command.env } : {}),
  });
  const root = { pid: child.pid ?? 0, created: INVENTED_BIRTH };
  const job: Job = { child, state: { state: 'running', root } };
  jobs.set(ticket.token, job);
  connectIO(child, command);
  const limit =
    command.timeoutMs === undefined
      ? undefined
      : setTimeout(() => giveUp(job, 'a job past its time limit'), command.timeoutMs);
  limit?.unref();
  child.once('close', (code, signal) => {
    clearTimeout(limit);
    if (child.pid === undefined) return;
    const exitCode = code ?? SIGNAL_EXIT_BASE + (signals[signal ?? ''] ?? UNKNOWN_SIGNAL);
    job.state = { state: 'confirmed-end', root, exitCode, output: 'complete', lostBytes: 0 };
  });
  await new Promise<void>((started, failed) => {
    child.once('spawn', started);
    child.once('error', (error) => {
      job.state = { state: 'launch-failed' };
      failed(new LaunchUnconfirmed(ticket, error));
    });
  });
  child.unref();
  return ticket;
}

function cancel(ticket: Ticket): State {
  const job = jobs.get(ticket.token);
  if (job?.state.state === 'running') giveUp(job, 'a job that is stopped');
  return answer(ticket);
}

const plain = {
  start,
  inspect: answer,
  cancel,
  recover: (directory: string): Ticket | undefined => latest.get(resolve(directory)),
  // A supervisor that can tell a running job without an inspection is asked more often.
  seenRunning: (ticket: Ticket): boolean => jobs.get(ticket.token)?.state.state === 'running',
} satisfies HostSupervisor & { readonly seenRunning: unknown };

let chosen = false;

/** From here on every job this test file starts in its own process runs without the keeper. */
export function usePlainSupervisor(): void {
  chosen = true;
  // `@temrax/slots` and the commands take the supervisor from this one object.
  mock.method(hostSupervisor, 'start', plain.start);
  mock.method(hostSupervisor, 'inspect', plain.inspect);
  mock.method(hostSupervisor, 'cancel', plain.cancel);
  mock.method(hostSupervisor, 'recover', plain.recover);
  if ('seenRunning' in hostSupervisor)
    mock.method(hostSupervisor as typeof plain, 'seenRunning', plain.seenRunning);
}

/** The execution of a test host: the shipped one, unless the file asked for the plain one. */
export const testExecution = (slot: string): Execution =>
  chosen ? executionWith(plain, slot) : nativeExecution(slot);
