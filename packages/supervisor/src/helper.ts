// Failures of the supervisor's native helper (record 0007 decision 3). Every failure keeps what
// Node and the operating system reported, unchanged; a policy block is named only when the
// operating system recorded that its application-control policy refused exactly this helper.
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CODE_INTEGRITY_LOG, codeIntegrityBlock } from './windows/policy.ts';
import type { PolicyRecord } from './windows/policy.ts';

export type { PolicyRecord };

/**
 * The class of a helper failure. `policy_blocked`: the call did not start and the operating system
 * recorded a policy block of this helper file. `helper_start_failed`: the call did not start or
 * gave no usable answer, for any other or unproven cause.
 */
export type HelperOutcome = 'policy_blocked' | 'helper_start_failed';

/**
 * How the policy question was answered: `recorded` (a block record of this file), `no_record` (the
 * log holds none), `unreadable` (the log or the helper file could not be read), `not_queried` (the
 * helper ran, so no policy refused it) or `not_offered` (the platform keeps no such record).
 */
export type PolicyEvidence =
  'recorded' | 'no_record' | 'unreadable' | 'not_queried' | 'not_offered';

/** One helper call as Node and the operating system reported it. */
export interface HelperCause {
  /** The helper verb or build step: `birth`, `identity`, `seal`, `cleanup`, `stream`, `compile`… */
  readonly call: string;
  /** The executable that was started: the helper, or the program a build step ran. */
  readonly executable: string;
  /** Node's error code and number (`UNKNOWN`, `ENOENT`, `ETIMEDOUT`…), when Node reported one. */
  readonly code: string | null;
  readonly errno: number | null;
  /** The exit status or signal, when the call ran. */
  readonly status: number | null;
  readonly signal: string | null;
  /** The helper's own failure record or the first line of its error output, when it wrote one. */
  readonly detail: string | null;
}

/** A helper failure as plain data, for records and reports. */
export interface HelperFailureRecord {
  readonly outcome: HelperOutcome;
  readonly cause: HelperCause;
  readonly evidence: PolicyEvidence;
  readonly policy: PolicyRecord | null;
}

/**
 * A helper call failed while the job it served is proven not running: it never reserved, its
 * reservation was retired before any root, or its end is confirmed. A failure that leaves a job
 * possibly running is an unconfirmed end instead, which carries this record as its cause.
 */
export class HelperFailure extends Error {
  readonly record: HelperFailureRecord;

  constructor(record: HelperFailureRecord) {
    super(record.outcome);
    this.name = 'HelperFailure';
    this.record = record;
  }
}

/** What a finished `spawnSync` or a thrown `execFileSync` or `spawn` error says about one call. */
export interface CallReport {
  readonly error?: unknown;
  readonly status?: unknown;
  readonly signal?: unknown;
  readonly stderr?: unknown;
}

// The first non-empty line, kept as data (any language, any path); bounded, never dropped.
function firstLine(value: unknown): string | null {
  const text = Buffer.isBuffer(value) ? value.toString('utf8') : value;
  if (typeof text !== 'string') return null;
  const line = text.split(/\r?\n/u).find((entry) => entry.trim() !== '');
  if (line === undefined) return null;
  // Kept as escaped text: control characters as `\uXXXX`, broken surrogates replaced.
  return line
    .trim()
    .slice(0, 4096)
    .toWellFormed()
    .replace(
      /[\u0000-\u001f\u007f-\u009f]/gu,
      (character) => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0'),
    );
}

/** The cause of one call, read exactly from what Node returned or threw. */
export function callCause(
  call: string,
  executable: string,
  report: CallReport,
  detail: string | null = null,
): HelperCause {
  const error = report.error as Partial<NodeJS.ErrnoException> | undefined;
  return {
    call,
    executable,
    code: typeof error?.code === 'string' ? error.code : null,
    errno: typeof error?.errno === 'number' ? error.errno : null,
    status: typeof report.status === 'number' ? report.status : null,
    signal: typeof report.signal === 'string' ? report.signal : null,
    detail: firstLine(detail) ?? firstLine(report.stderr),
  };
}

/** Whether Node reports that the call never started: an error with neither status nor signal. */
export function neverStarted(cause: HelperCause): boolean {
  return cause.code !== null && cause.status === null && cause.signal === null;
}

/**
 * Classifies one failed helper call that began at `since` (milliseconds since the epoch). Only a
 * call that never started is checked against the operating system's policy record.
 */
export function classifyHelper(cause: HelperCause, since: number): HelperFailure {
  if (!neverStarted(cause))
    return new HelperFailure({
      outcome: 'helper_start_failed',
      cause,
      evidence: 'not_queried',
      policy: null,
    });
  if (process.platform !== 'win32')
    return new HelperFailure({
      outcome: 'helper_start_failed',
      cause,
      evidence: 'not_offered',
      policy: null,
    });
  const answer = codeIntegrityBlock(cause.executable, since);
  return new HelperFailure(
    answer.evidence === 'recorded'
      ? { outcome: 'policy_blocked', cause, evidence: 'recorded', policy: answer.record }
      : { outcome: 'helper_start_failed', cause, evidence: answer.evidence, policy: null },
  );
}

/** The helper failure an error carries: itself, or the one a supervisor error was raised with. */
export function helperFailureOf(error: unknown): HelperFailure | undefined {
  if (error instanceof HelperFailure) return error;
  if (error instanceof Error && 'origin' in error && error.origin instanceof HelperFailure)
    return error.origin;
  return undefined;
}

/**
 * The helper failure record an error carries: a helper failure's own, the one a launch failed on,
 * or the one an `occupied` refusal names for the earlier job. `null` when there is none.
 */
export function helperRecordOf(error: unknown): HelperFailureRecord | null {
  const failure = helperFailureOf(error);
  if (failure !== undefined) return failure.record;
  if (error instanceof Error && 'helper' in error && error.helper !== null)
    return (error.helper as HelperFailureRecord | undefined) ?? null;
  return null;
}

// The first helper failure of a job lives in one place: a record in the job's generation folder,
// written once (the first write wins, an existing record is never replaced). Every later answer
// about the job reads its cause from there. The record is diagnostic: it never decides a release.
const FIRST_CAUSE = 'helper-failure';
const MAX_FIRST_CAUSE_BYTES = 64 * 1024;

/** Records `record` as the job's first helper failure unless one is recorded already. */
export function recordFirstCause(folder: string, record: HelperFailureRecord): void {
  try {
    writeFileSync(join(folder, FIRST_CAUSE), JSON.stringify(record), {
      flag: 'wx',
      flush: true,
      mode: 0o600,
    });
  } catch {
    // Recorded before (the first write won), or the folder takes no record: the failure still
    // travels with the answer that saw it.
  }
}

const OUTCOMES = new Set(['policy_blocked', 'helper_start_failed']);
const EVIDENCE = new Set(['recorded', 'no_record', 'unreadable', 'not_queried', 'not_offered']);
const keysAre = (value: object, keys: readonly string[]) => {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
};
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const textOrNull = (value: unknown) => value === null || typeof value === 'string';
const integerOrNull = (value: unknown) => value === null || Number.isSafeInteger(value);

// A recorded failure read exactly: every field of the record's form and nothing else.
function readFailureRecord(value: unknown): HelperFailureRecord | undefined {
  if (!isObject(value) || !keysAre(value, ['outcome', 'cause', 'evidence', 'policy'])) return;
  const { outcome, cause, evidence, policy } = value;
  if (
    !OUTCOMES.has(outcome as string) ||
    !EVIDENCE.has(evidence as string) ||
    !isObject(cause) ||
    !keysAre(cause, ['call', 'executable', 'code', 'errno', 'status', 'signal', 'detail']) ||
    typeof cause.call !== 'string' ||
    typeof cause.executable !== 'string' ||
    !textOrNull(cause.code) ||
    !integerOrNull(cause.errno) ||
    !integerOrNull(cause.status) ||
    !textOrNull(cause.signal) ||
    !textOrNull(cause.detail)
  )
    return;
  const blocked = outcome === 'policy_blocked';
  if (blocked !== (evidence === 'recorded') || blocked !== (policy !== null)) return;
  if (
    policy !== null &&
    (!isObject(policy) ||
      !keysAre(policy, ['log', 'event', 'record', 'time', 'policyName', 'policyId', 'status']) ||
      policy.log !== CODE_INTEGRITY_LOG ||
      policy.event !== 3077 ||
      !Number.isSafeInteger(policy.record) ||
      typeof policy.time !== 'string' ||
      typeof policy.policyName !== 'string' ||
      typeof policy.policyId !== 'string' ||
      typeof policy.status !== 'string')
  )
    return;
  return value as unknown as HelperFailureRecord;
}

/** The job's recorded first helper failure, or `undefined` when none is recorded exactly. */
export function firstCause(folder: string): HelperFailureRecord | undefined {
  try {
    const path = join(folder, FIRST_CAUSE);
    if (!lstatSync(path).isFile()) return undefined;
    const bytes = readFileSync(path);
    if (bytes.length > MAX_FIRST_CAUSE_BYTES) return undefined;
    return readFailureRecord(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
  } catch {
    return undefined;
  }
}

/**
 * An answer about the job in `folder` with its first cause: an unproven answer's own helper
 * failure is recorded if none is, and every answer short of an ending one carries the recorded
 * first failure. Ending answers are returned as they are; the record never turns an answer into
 * another.
 */
export function withFirstCause<S extends { readonly state: string }>(folder: string, state: S): S {
  if (ending.has(state.state)) return state;
  const own = (state as { readonly helper?: HelperFailureRecord }).helper;
  if (own !== undefined) recordFirstCause(folder, own);
  const first = firstCause(folder);
  if (first === undefined) return state;
  return own?.outcome === 'policy_blocked' && first.outcome !== 'policy_blocked'
    ? { ...state, helper: first, policyBlocked: true }
    : { ...state, helper: first };
}

/** The ending states: the job's tree is proven gone, or its end is confirmed. */
const ending = new Set(['confirmed-end', 'launch-failed', 'crash-cleanup']);

/** What one cancellation after a launch that failed on its helper proved. */
export type SettledLaunch<S> =
  | { readonly proven: true; readonly state: S }
  | { readonly proven: false; readonly reason: string; readonly helper: HelperFailureRecord };

/**
 * The one rule for a reserved launch that failed on its helper, shared by every caller: exactly
 * one cancellation decides. An ending state proves the job not running (or its end confirmed);
 * anything else, a throw included, leaves the end unconfirmed with the launch's own failure as
 * the cause. Nothing is waited out, retried or replaced by a later call's failure.
 */
export function settleFailedLaunch<S extends { readonly state: string; readonly reason?: string }>(
  cancel: () => S,
  failure: HelperFailure,
): SettledLaunch<S> {
  let state: S;
  try {
    state = cancel();
  } catch {
    return { proven: false, reason: 'cancel-failed', helper: failure.record };
  }
  if (ending.has(state.state)) return { proven: true, state };
  return {
    proven: false,
    reason: state.state === 'unconfirmed' ? (state.reason ?? 'unconfirmed') : state.state,
    helper: failure.record,
  };
}

/**
 * A start that reserved a generation but could not confirm its launch. `cause` is the reserved
 * ticket, as before; `origin` keeps what made the launch fail, unchanged.
 */
export class LaunchUnconfirmed extends Error {
  readonly origin: unknown;

  constructor(ticket: unknown, origin: unknown) {
    super('launch-unconfirmed', { cause: ticket });
    this.name = 'LaunchUnconfirmed';
    this.origin = origin;
  }
}
