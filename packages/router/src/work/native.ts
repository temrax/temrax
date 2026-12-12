import { mkdirSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { HelperFailure, type ExecutionCommand } from '@temrax/supervisor/execution';
import * as posix from '@temrax/supervisor/posix';
import * as windows from '@temrax/supervisor/windows';
import type { Ticket } from '@temrax/supervisor/windows';
import { stopped, workStream, type WorkAttempt } from './stream.ts';
import type { Progress } from './files.ts';

const OUTPUT_LIMIT = 32 * 1024 * 1024;
const DRAIN_LIMIT_MS = 5000;

// nativeExecution returns output after the end. For live progress use the same native
// supervisor's streaming capture directly, with a fresh slot for this one process tree.
export async function runNativeWork(
  slot: string,
  command: ExecutionCommand & { readonly deadline: number },
  progress: (value: Progress) => void,
): Promise<WorkAttempt> {
  const supervisor = process.platform === 'win32' ? windows : posix;
  const stream = workStream(progress);
  let size = 0;
  let closed = false;
  let drainedAt = Date.now();
  let ticket: Ticket | undefined;
  function interruption() {
    if (command.signal?.aborted) return 'aborted';
    if (Date.now() >= command.deadline) return 'deadline';
    return size > OUTPUT_LIMIT ? 'invalid_response' : null;
  }
  mkdirSync(slot, { mode: 0o700 });
  const before = interruption();
  if (before) return stopped(before);
  try {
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
      if (state.state === 'launch-failed' || state.state === 'crash-cleanup')
        return stopped('invalid_response');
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
    if (!ticket && error instanceof HelperFailure) return stopped('invalid_response');
  }
  // A launch can fail after reservation. The slot is exclusive to this attempt. Ask
  // for cancellation, but never upgrade an earlier uncertain end to success here.
  try {
    ticket ??= supervisor.recover(slot);
    if (ticket) supervisor.cancel(ticket);
  } catch {
    // Recovery still owns the lock.
  }
  return { ...stream.finish(), cause: 'end_unconfirmed' };
}
