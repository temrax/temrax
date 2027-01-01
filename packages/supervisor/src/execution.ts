import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isPathText, whileChanging } from '@temrax/core';
import * as windows from './windows/index.ts';
import * as posix from './posix/index.ts';
import { canonicalPath } from './posix/state.ts';
import { prepareJobFolder } from './job-folder.ts';
import { HelperFailure, helperFailureOf, helperRecordOf, settleFailedLaunch } from './helper.ts';
import type { HelperFailureRecord } from './helper.ts';
import type { Ticket, State } from './windows/index.ts';

export interface SlotOccupation {
  readonly slot: string;
  readonly generation: number;
  readonly since: string | null;
  readonly state: State['state'];
  readonly reason: string | null;
}

export interface ExecutionOptions {
  readonly onWait?: ((message: string) => void) | undefined;
}

export interface ExecutionCommand {
  readonly executable: string;
  readonly cwd: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly input: string;
  readonly sensitiveValues?: readonly string[];
  readonly signal?: AbortSignal | undefined;
  readonly deadline?: number | undefined;
  readonly onWait?: ((message: string) => void) | undefined;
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
  // A command of the project or a client can change the repository.
  const issuedExecution: Execution = (command) => whileChanging(() => execution(command));
  issued.add(issuedExecution);
  return issuedExecution;
}
export class UnconfirmedEnd extends Error {
  /** The helper failure that left the end unproven, when one did; its cause unchanged. */
  readonly helper: HelperFailureRecord | null;

  constructor(helper: HelperFailureRecord | null = null, message = 'end-unconfirmed') {
    super(message);
    this.name = 'UnconfirmedEnd';
    this.helper = helper;
  }
}

export function isLiveOccupation(
  occupation: Pick<SlotOccupation, 'state' | 'reason'>,
  helper: HelperFailureRecord | null = null,
): boolean {
  if (helper !== null) return false;
  return (
    occupation.state === 'reserved' ||
    occupation.state === 'running' ||
    occupation.state === 'stop-requested' ||
    (occupation.state === 'unconfirmed' &&
      (occupation.reason === 'starting' || occupation.reason === 'writer-outstanding'))
  );
}

function formatOccupiedMessage(
  occupation: SlotOccupation,
  active: boolean,
  waitedMs: number,
): string {
  const since = occupation.since === null ? '' : `, since ${occupation.since}`;
  if (active) {
    const waited =
      waitedMs > 0 ? ` after waiting ${Math.max(1, Math.ceil(waitedMs / 1000))} s` : '';
    return `Job directory ${occupation.slot} stayed occupied by generation ${occupation.generation}${since} (${occupation.reason ?? occupation.state})${waited}; this launch did not start. Wait for the active job to finish or use a separate Temrax state directory, then retry.`;
  }
  if (occupation.reason === 'artifact-unavailable') {
    return `Cannot confirm the end of generation ${occupation.generation} in ${occupation.slot}${since}: its recorded helper is missing or unavailable (artifact-unavailable). If you know which Temrax version ran that job, install that version again and run temrax doctor. Otherwise restart the computer so no process of that job can still run, then move ${occupation.slot} aside (do not delete it) and retry.`;
  }
  if (occupation.reason === 'keeper-lost') {
    return `Cannot confirm the end of generation ${occupation.generation} in ${occupation.slot}${since}: its keeper was lost (keeper-lost). Restart the computer so no process of that job can still run, then move ${occupation.slot} aside (do not delete it) and retry.`;
  }
  return `Cannot confirm the end of generation ${occupation.generation} in ${occupation.slot}${since} (${occupation.reason ?? occupation.state}); this launch did not start. Run temrax doctor to inspect the slot and resolve the earlier job before retrying.`;
}

export class SlotOccupied extends UnconfirmedEnd {
  readonly occupation: SlotOccupation;
  readonly active: boolean;

  constructor(occupation: SlotOccupation, helper: HelperFailureRecord | null = null, waitedMs = 0) {
    const active = isLiveOccupation(occupation, helper);
    super(helper, formatOccupiedMessage(occupation, active, waitedMs));
    this.name = 'SlotOccupied';
    this.occupation = occupation;
    this.active = active;
  }
}

function occupationOf(error: unknown): SlotOccupation | null {
  if (!(error instanceof Error) || error.message !== 'occupied') return null;
  const value = (error as { occupied?: unknown }).occupied;
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record.slot !== 'string' ||
    typeof record.generation !== 'number' ||
    !Number.isSafeInteger(record.generation) ||
    record.generation < 1 ||
    !(record.since === null || typeof record.since === 'string') ||
    typeof record.state !== 'string' ||
    !(record.reason === null || typeof record.reason === 'string')
  )
    return null;
  return {
    slot: record.slot,
    generation: record.generation,
    since: record.since,
    state: record.state as State['state'],
    reason: record.reason,
  };
}

const OCCUPATION_POLL_STEPS_MS = [250, 500, 1000, 2000] as const;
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
  options?: ExecutionOptions,
): Execution {
  return executionWith(process.platform === 'win32' ? windows : posix, slot, environment, options);
}

// Internal platform seam, absent from package exports.
export function executionWith(
  supervisor: {
    start(slot: string, command: windows.Command): Promise<Ticket>;
    inspect(ticket: Ticket): State;
    cancel(ticket: Ticket): State;
    /** Whether an inspection could not tell more yet; without it every round inspects. */
    seenRunning?(ticket: Ticket): boolean;
  },
  slot: string,
  environment: Readonly<Record<string, string>> = {},
  options?: ExecutionOptions,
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
    const capture = new AbortController();
    try {
      if (supervisor === windows) prepareJobFolder(slot);
      else mkdirSync(slot, { recursive: true, mode: 0o700 });
      const executionSlot =
        process.platform === 'win32' ? resolve(slot) : canonicalPath(resolve(slot));
      const effectiveDeadline = command.deadline ?? Date.now() + timeoutMs;
      const onWait = command.onWait ?? options?.onWait;
      const waitStartedAt = Date.now();
      let notifiedGeneration: number | null = null;
      let pollIndex = 0;
      for (;;) {
        const attemptTimeoutMs = Math.min(2147483647, Math.max(1, effectiveDeadline - Date.now()));
        try {
          ticket = await supervisor.start(executionSlot, {
            ...command,
            timeoutMs: attemptTimeoutMs,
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
              detach: capture.signal,
            },
          });
          if (notifiedGeneration !== null) {
            const waitedSec = Math.max(1, Math.ceil((Date.now() - waitStartedAt) / 1000));
            onWait?.(
              `Job directory ${executionSlot} became free after ${waitedSec} s; retrying the start succeeded.`,
            );
          }
          break;
        } catch (error) {
          const occupation = occupationOf(error);
          if (occupation !== null) {
            const helper = helperRecordOf(error);
            const waitedMs = Date.now() - waitStartedAt;
            if (!isLiveOccupation(occupation, helper)) {
              throw new SlotOccupied(occupation, helper, 0);
            }
            if (command.signal?.aborted) return refused(command);
            const remainingMs = effectiveDeadline - Date.now();
            if (remainingMs <= 0) {
              throw new SlotOccupied(occupation, helper, waitedMs);
            }
            if (notifiedGeneration !== occupation.generation) {
              const sinceText =
                occupation.since === null ? '' : `, active since ${occupation.since}`;
              const remainSec = Math.max(1, Math.ceil(remainingMs / 1000));
              onWait?.(
                notifiedGeneration === null
                  ? `Waiting for job directory ${occupation.slot} (generation ${occupation.generation}${sinceText}). This launch has not started. Up to ${remainSec} s remain.`
                  : `Still waiting for job directory ${occupation.slot} (generation ${occupation.generation}${sinceText}). Up to ${remainSec} s remain.`,
              );
              notifiedGeneration = occupation.generation;
            }
            const sleepMs = Math.min(
              OCCUPATION_POLL_STEPS_MS[Math.min(pollIndex, OCCUPATION_POLL_STEPS_MS.length - 1)]!,
              remainingMs,
            );
            pollIndex += 1;
            try {
              await delay(
                sleepMs,
                undefined,
                command.signal ? { signal: command.signal } : undefined,
              );
            } catch {
              if (command.signal?.aborted) return refused(command);
            }
            if (command.signal?.aborted) return refused(command);
            if (Date.now() >= effectiveDeadline) {
              throw new SlotOccupied(occupation, helperRecordOf(error), Date.now() - waitStartedAt);
            }
            continue;
          }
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
          break;
        }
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
          const stop = startFailed || aborted || expired || overflow;
          if (!stop && supervisor.seenRunning?.(ticket) === true) {
            await delay(20);
            continue;
          }
          state = stop ? supervisor.cancel(ticket) : supervisor.inspect(ticket);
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
        // Refused before any reservation: a helper failure or an occupied slot proves this job
        // never started. Never cancel a prior reservation.
        if (error instanceof HelperFailure) throw error;
        if (error instanceof SlotOccupied) throw error;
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
      capture.abort();
      busy = false;
    }
  });
}
