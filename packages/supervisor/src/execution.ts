import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isPathText } from '@temrax/core';
import * as windows from './windows/index.ts';
import * as posix from './posix/index.ts';
import { canonicalPath } from './posix/state.ts';
import { prepareJobFolder } from './job-folder.ts';
import { HelperFailure, helperFailureOf, helperRecordOf, settleFailedLaunch } from './helper.ts';
import type { HelperFailureRecord } from './helper.ts';
import type { Ticket, State } from './windows/index.ts';

export interface ExecutionCommand {
  readonly executable: string;
  readonly cwd: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly input: string;
  readonly sensitiveValues?: readonly string[];
  readonly signal?: AbortSignal | undefined;
  readonly deadline?: number | undefined;
}
export interface ExecutionResult {
  readonly ticket?: Ticket;
  readonly terminal?: State;
  readonly started: boolean;
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly aborted: boolean;
  readonly expired: boolean;
  readonly confirmedEnd: boolean;
}
export type Execution = (command: ExecutionCommand) => Promise<ExecutionResult>;
const issued = new WeakSet<Execution>();
const OUTPUT_STALL_MS = 5000;
export function isSupervised(execution: unknown): execution is Execution {
  return typeof execution === 'function' && issued.has(execution as Execution);
}
// Used only by the shipped native and WSL implementations; not exported by the package.
export function issueExecution(execution: Execution): Execution {
  issued.add(execution);
  return execution;
}
export class UnconfirmedEnd extends Error {
  /** The helper failure that left the end unproven, when one did; its cause unchanged. */
  readonly helper: HelperFailureRecord | null;

  constructor(helper: HelperFailureRecord | null = null) {
    super('end-unconfirmed');
    this.name = 'UnconfirmedEnd';
    this.helper = helper;
  }
}
const ending = new Set<State['state']>(['confirmed-end', 'launch-failed', 'crash-cleanup']);
const helperOfState = (state: State) =>
  state.state === 'unconfirmed' ? (state.helper ?? null) : null;
export const refused = (command: ExecutionCommand): ExecutionResult => ({
  started: false,
  code: null,
  stdout: '',
  stderr: '',
  confirmedEnd: true,
  aborted: command.signal?.aborted === true,
  expired: command.deadline !== undefined && Date.now() >= command.deadline,
});
function redact(
  value: string,
  env: Readonly<Record<string, string>>,
  sensitiveValues: readonly string[],
): string {
  // Credential variables are redacted after joining chunks, including split values.
  for (const secret of [
    ...new Set([
      ...sensitiveValues,
      ...Object.entries(env)
        .filter(([name]) => /key|token|secret|password|auth/i.test(name))
        .map(([, value]) => value),
    ]),
  ]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length))
    value = value.split(secret).join('[redacted]');
  return value;
}

export function nativeExecution(
  slot: string,
  environment: Readonly<Record<string, string>> = {},
): Execution {
  return executionWith(process.platform === 'win32' ? windows : posix, slot, environment);
}

// Internal platform seam, absent from package exports.
export function executionWith(
  supervisor: {
    start(slot: string, command: windows.Command): Promise<Ticket>;
    inspect(ticket: Ticket): State;
    cancel(ticket: Ticket): State;
  },
  slot: string,
  environment: Readonly<Record<string, string>> = {},
): Execution {
  let busy = false;
  return issueExecution(async (input) => {
    const command = { ...input, env: { ...input.env, ...environment } };
    if (busy) throw new UnconfirmedEnd();
    if (
      command.signal?.aborted ||
      (command.deadline !== undefined && Date.now() >= command.deadline)
    )
      return refused(command);
    if (
      ![command.executable, command.cwd, ...command.args].every(
        (value) => isPathText(value) && !value.includes('\0'),
      )
    )
      throw new Error('invalid-command');
    const timeoutMs = Math.min(
      2147483647,
      Math.max(1, (command.deadline ?? Date.now() + 3600000) - Date.now()),
    );
    if (!Number.isSafeInteger(timeoutMs)) throw new Error('invalid-deadline');
    if (command.sensitiveValues?.some((value) => !isPathText(value)))
      throw new Error('invalid-sensitive-value');
    busy = true;
    const buffers: Record<'stdout' | 'stderr', Buffer[]> = { stdout: [], stderr: [] };
    let outputProgressAt = Date.now();
    let outputWaitStarted: number | undefined;
    let size = 0,
      overflow = false,
      closed = false;
    let ticket: Ticket | undefined;
    let aborted = false,
      expired = false,
      startFailed = false;
    // The helper failure a reserved launch failed on: decisive only once the job's state is read.
    let launchFailure: HelperFailure | undefined;
    // Set once the job's end is confirmed: from then on nothing cancels or revises that proof.
    let endConfirmed = false;
    try {
      if (supervisor === windows) prepareJobFolder(slot);
      else mkdirSync(slot, { recursive: true, mode: 0o700 });
      const executionSlot =
        process.platform === 'win32' ? resolve(slot) : canonicalPath(resolve(slot));
      try {
        ticket = await supervisor.start(executionSlot, {
          ...command,
          timeoutMs,
          capture: {
            output(channel, bytes) {
              size += bytes.length;
              if (bytes.length > 0) outputProgressAt = Date.now();
              if (size <= 32 * 1024 * 1024) buffers[channel].push(bytes);
              else overflow = true;
            },
            closed() {
              closed = true;
            },
          },
        });
      } catch (error) {
        const reserved = error instanceof Error ? (error.cause as Ticket | undefined) : undefined;
        if (
          !reserved ||
          typeof reserved.slot !== 'string' ||
          resolve(reserved.slot) !== executionSlot ||
          !Number.isSafeInteger(reserved.generation) ||
          reserved.generation < 1 ||
          !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(reserved.token)
        )
          throw error;
        ticket = reserved;
        startFailed = true;
        launchFailure = helperFailureOf(error);
      }
      let state: State;
      if (launchFailure !== undefined) {
        // A launch that failed on its helper: one cancellation decides (`settleFailedLaunch`).
        const reserved = ticket;
        const settled = settleFailedLaunch(() => supervisor.cancel(reserved), launchFailure);
        if (!settled.proven) throw new UnconfirmedEnd(settled.helper);
        // Proven not running: the failure itself, unless the job ran to a confirmed end.
        if (settled.state.state !== 'confirmed-end') throw launchFailure;
        state = settled.state;
      } else
        for (;;) {
          aborted ||= command.signal?.aborted === true;
          expired ||= command.deadline !== undefined && Date.now() >= command.deadline;
          state =
            startFailed || aborted || expired || overflow
              ? supervisor.cancel(ticket)
              : supervisor.inspect(ticket);
          if (ending.has(state.state)) break;
          // A helper failure behind an unproven state ends the wait at once, with its cause.
          const cause = helperOfState(state);
          if (cause !== null) throw new UnconfirmedEnd(cause);
          if (state.state === 'unconfirmed' && state.reason !== 'starting') {
            if (state.reason !== 'writer-outstanding') throw new UnconfirmedEnd();
            // Empty containment precedes the final pipe receipt. Keep draining while output moves.
            outputWaitStarted ??= Date.now();
            if (Date.now() - Math.max(outputWaitStarted, outputProgressAt) >= OUTPUT_STALL_MS)
              throw new UnconfirmedEnd();
          }
          await delay(20);
        }
      if (state.state !== 'confirmed-end')
        return { ...refused(command), started: state.state === 'crash-cleanup' };
      endConfirmed = true;
      const drainDeadline = Date.now() + OUTPUT_STALL_MS;
      while (!closed && Date.now() < drainDeadline) await delay(10);
      if (!closed || overflow || state.output !== 'complete') throw new Error('output-incomplete');
      return {
        ticket,
        terminal: state,
        started: true,
        code: state.exitCode,
        stdout: redact(
          Buffer.concat(buffers.stdout).toString('utf8'),
          command.env,
          command.sensitiveValues ?? [],
        ),
        stderr: redact(
          Buffer.concat(buffers.stderr).toString('utf8'),
          command.env,
          command.sensitiveValues ?? [],
        ),
        aborted,
        expired,
        confirmedEnd: true,
      };
    } catch (error) {
      if (!ticket) {
        // Refused before any reservation: a helper failure proves this job never started.
        if (error instanceof HelperFailure) throw error;
        // Never cancel a prior reservation when this start was refused as occupied.
        throw new UnconfirmedEnd(helperRecordOf(error));
      }
      // A confirmed end stays confirmed: an output fault after it is that fault, and nothing
      // cancels again.
      if (endConfirmed) throw error;
      // A launch that failed on its helper was settled by its one cancellation: no second one,
      // and nothing after it revises its proof (a confirmed end stays confirmed).
      if (launchFailure !== undefined) {
        if (error === launchFailure || error instanceof UnconfirmedEnd) throw error;
        throw new Error('supervisor-execution-failed');
      }
      // Request the end of the tree; what it answers never replaces an earlier answer.
      let state: State | undefined;
      try {
        state = supervisor.cancel(ticket);
      } catch {
        state = undefined;
      }
      if (error instanceof UnconfirmedEnd) throw error;
      if (state === undefined || !ending.has(state.state))
        throw new UnconfirmedEnd((state && helperOfState(state)) ?? helperRecordOf(error));
      throw new Error('supervisor-execution-failed');
    } finally {
      busy = false;
    }
  });
}
