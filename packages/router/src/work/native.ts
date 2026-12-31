import { mkdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { whileChanging } from '@temrax/core';
import {
  nativeExecution,
  UnconfirmedEnd,
  type ExecutionCommand,
} from '@temrax/supervisor/execution';
import * as posix from '@temrax/supervisor/posix';
import * as windows from '@temrax/supervisor/windows';
import type { Ticket } from '@temrax/supervisor/windows';
import { RouterRefusal } from '../refusal.ts';
import { checkBeforeLaunch, workStop } from './stop.ts';
import { workStream, type WorkAttempt } from './stream.ts';
import type { Progress } from './files.ts';
import type { WorkerInput } from './turn.ts';

export function clientPath(path: string): string {
  try {
    if (isAbsolute(path)) return realpathSync.native(path);
  } catch {
    // A missing client or home cannot identify a subscription session.
  }
  throw new RouterRefusal('invalid_request', 'the worker needs existing absolute client paths');
}

export function inside(root: string, path: string) {
  const part = relative(root, path);
  return !isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep);
}

export async function checkLogin(
  input: WorkerInput,
  common: Omit<ExecutionCommand, 'args' | 'input'>,
  args: readonly string[],
) {
  input.starting('login');
  const login = await nativeExecution(join(input.directory, 'login'))({
    ...common,
    args,
    input: '',
  });
  if (!login.confirmedEnd) throw new UnconfirmedEnd();
  if (login.aborted || login.expired)
    throw new RouterRefusal(login.aborted ? 'aborted' : 'deadline', 'login was interrupted');
  if (!login.started || login.code !== 0)
    throw new RouterRefusal('authentication_failed', 'the subscription login check failed');
}

const OUTPUT_LIMIT = 32 * 1024 * 1024;
const DRAIN_LIMIT_MS = 5000;

interface WorkSupervisor {
  start(slot: string, command: windows.Command): Promise<Ticket>;
  inspect(ticket: Ticket): windows.State;
  cancel(ticket: Ticket): windows.State;
}

// Both native supervisors attach the ticket to an exception after reservation.
// As in executionWith, a failed start without that ticket has no process to reap.
function reservedTicket(error: unknown, slot: string): Ticket | undefined {
  const ticket = error instanceof Error ? (error.cause as Ticket | undefined) : undefined;
  if (
    ticket &&
    typeof ticket.slot === 'string' &&
    resolve(ticket.slot) === resolve(slot) &&
    Number.isSafeInteger(ticket.generation) &&
    ticket.generation > 0 &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(ticket.token)
  )
    return ticket;
  return undefined;
}

// nativeExecution returns output after the end. For live progress use the same native
// supervisor's streaming capture directly, with a fresh slot for this one process tree.
export function runNativeWork(...work: Parameters<typeof runWork>): Promise<WorkAttempt> {
  return whileChanging(() => runWork(...work));
}

async function runWork(
  slot: string,
  command: ExecutionCommand & { readonly deadline: number },
  progress: (value: Progress) => void,
  starting: () => void,
  supervisor: WorkSupervisor = process.platform === 'win32' ? windows : posix,
  stream: ReturnType<typeof workStream> & { stderr?: () => void } = workStream(progress),
): Promise<WorkAttempt> {
  let size = 0;
  let closed = false;
  let drainedAt = Date.now();
  let ticket: Ticket | undefined;
  function interruption() {
    return workStop(command) ?? (size > OUTPUT_LIMIT ? 'invalid_response' : null);
  }
  try {
    mkdirSync(slot, { mode: 0o700 });
    checkBeforeLaunch(command);
    starting();
    ticket = await supervisor.start(slot, {
      executable: command.executable,
      args: command.args,
      cwd: command.cwd,
      input: command.input,
      env: command.env,
      timeoutMs: Math.max(1, command.deadline - Date.now()),
      capture: {
        output(channel, bytes) {
          size += bytes.length;
          drainedAt = Date.now();
          if (channel === 'stdout' && size <= OUTPUT_LIMIT) stream.output(bytes);
          if (channel === 'stderr' && bytes.length) stream.stderr?.();
        },
        closed() {
          closed = true;
        },
      },
    });
    let waitingSince: number | undefined;
    for (;;) {
      const state = interruption() ? supervisor.cancel(ticket) : supervisor.inspect(ticket);
      if (state.state === 'confirmed-end') {
        const until = Date.now() + DRAIN_LIMIT_MS;
        while (!closed && Date.now() < until) await delay(10);
        const result = stream.finish();
        const ok = closed && state.output === 'complete' && state.exitCode === 0;
        return { ...result, cause: interruption() ?? (ok ? result.cause : 'invalid_response') };
      }
      if (state.state === 'launch-failed')
        throw new RouterRefusal('launch_failed', 'the client did not start');
      if (state.state === 'crash-cleanup') return { ...stream.finish(), cause: 'invalid_response' };
      if (state.state === 'unconfirmed') {
        waitingSince ??= Date.now();
        if (
          state.helper ||
          state.reason !== 'writer-outstanding' ||
          Date.now() - Math.max(waitingSince, drainedAt) >= DRAIN_LIMIT_MS
        )
          break;
      }
      await delay(25);
    }
  } catch (error) {
    if (error instanceof RouterRefusal) throw error;
    ticket ??= reservedTicket(error, slot);
    if (!ticket) throw new RouterRefusal('launch_failed', 'the client did not start');
  }
  // A launch can fail after reservation. The slot is exclusive to this attempt. Ask
  // for cancellation, but never upgrade an earlier uncertain end to success here.
  try {
    supervisor.cancel(ticket);
  } catch {
    // Recovery still owns the lock.
  }
  return { ...stream.finish(), cause: 'end_unconfirmed' };
}
