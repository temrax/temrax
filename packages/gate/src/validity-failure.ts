// Why a received record's validity could not be computed, in closed fields only. The answer of the
// composition, the queue run's output and the local gate's line are public or copied into public
// texts, so no free text of a failure (a Git message, a helper's output, an error message) is kept
// or written: each field is a value of a fixed list, or `other`. The caller that builds the view
// classifies its failure into these fields; the composition checks every field again.
import { VerifyRefusal } from '@temrax/verify';

/** Which part failed: the reader of the pair's objects, its end, the view, a Git read, or unknown. */
export const failureCauses = Object.freeze([
  'git_read_failed',
  'slot_occupied',
  'end_unconfirmed',
  'view_refused',
  'git_failed',
  'unknown',
] as const);

export const failureClasses = Object.freeze([
  // The reader of the pair's objects as the supervisor ran it.
  'not_started',
  'slot_occupied',
  'end_unconfirmed',
  'output_unreadable',
  // The supervisor confirmed the reader's end but not all of its output.
  'output_incomplete',
  // Git's first error line.
  'object_missing',
  'bad_revision',
  'not_a_repository',
  'permission_denied',
  'timeout',
  'program_missing',
  // The supervisor's helper.
  'helper_failed',
  // The view builder's refusal.
  'too_many_entries',
  'tree_too_deep',
  'invalid_object_ids',
  'invalid_patterns',
  'objects_unreadable',
  'over_size_limit',
  'unknown_view',
  'object_invalid',
  // A Git read of the composition itself: verify's refusal.
  'git_failed',
  'forged_record',
  'other',
] as const);

/** The Git command of the reader that failed. */
export const gitOperations = Object.freeze(['rev-list', 'cat-file', 'diff'] as const);

/** The supervisor's helper calls and build steps. */
export const helperCalls = Object.freeze([
  'birth',
  'identity',
  'seal',
  'cleanup',
  'stream',
  'launch',
  'keeper',
  'provision',
  'compile',
  'compiler',
  'verify',
] as const);

/** The programs a helper call starts, by file name. */
export const helperPrograms = Object.freeze([
  'cc',
  'git',
  'git.exe',
  'keeper',
  'keeper.exe',
  'node',
  'node.exe',
  'python',
  'python.exe',
  'pythonw.exe',
] as const);

/** Node's error codes of a call that did not start or ended badly. */
export const errorCodes = Object.freeze([
  'E2BIG',
  'EACCES',
  'EAGAIN',
  'EBUSY',
  'EMFILE',
  'ENOENT',
  'ENOEXEC',
  'ENOMEM',
  'EPERM',
  'ETIMEDOUT',
  'UNKNOWN',
] as const);

export const signals = Object.freeze([
  'SIGABRT',
  'SIGHUP',
  'SIGINT',
  'SIGKILL',
  'SIGPIPE',
  'SIGSEGV',
  'SIGTERM',
] as const);

export type FailureCause = (typeof failureCauses)[number];
export type FailureClass = (typeof failureClasses)[number];
export type GitOperation = (typeof gitOperations)[number] | 'other';

/** A helper failure: its call, its program by name, Node's code, the exit status and signal. */
export interface HelperFailureClass {
  readonly call: (typeof helperCalls)[number] | 'other';
  readonly program: (typeof helperPrograms)[number] | 'other';
  readonly code: (typeof errorCodes)[number] | 'other' | null;
  readonly status: number | null;
  readonly signal: (typeof signals)[number] | 'other' | null;
}

export interface ValidityFailure {
  readonly cause: FailureCause;
  readonly class: FailureClass;
  /** The reader's Git command that failed, when Git failed. */
  readonly operation: GitOperation | null;
  /** The supervisor's helper failure, when there was one. */
  readonly helper: HelperFailureClass | null;
}

/** A failure as its classifier reports it, before every field is checked against its list. */
export interface FailureReport {
  readonly cause: string;
  readonly class: string;
  readonly operation: string | null;
  readonly helper: {
    readonly call: string;
    readonly program: string;
    readonly code: string | null;
    readonly status: number | null;
    readonly signal: string | null;
  } | null;
}

/** A view of a pair that could not be built, with the failure in closed fields. */
export class ValidityFailureError extends Error {
  readonly failure: ValidityFailure;
  constructor(report: FailureReport) {
    const failure = closedFailure(report);
    super(`${failure.cause}: ${failure.class}`);
    this.name = 'ValidityFailureError';
    this.failure = failure;
  }
}

/** `value` when `list` holds it, else `other`. */
function listed<T extends string>(list: readonly T[], value: unknown): T | 'other' {
  return typeof value === 'string' && (list as readonly string[]).includes(value)
    ? (value as T)
    : 'other';
}

const OTHER: ValidityFailure = { cause: 'unknown', class: 'other', operation: null, helper: null };

/** `failure` with every field checked against its list: anything else is `other` (or `null`). */
export function closedFailure(failure: FailureReport): ValidityFailure {
  const cause = listed(failureCauses, failure.cause);
  const { helper } = failure;
  return {
    cause: cause === 'other' ? 'unknown' : cause,
    class: listed(failureClasses, failure.class),
    operation: failure.operation === null ? null : listed(gitOperations, failure.operation),
    helper:
      helper === null
        ? null
        : {
            call: listed(helperCalls, helper.call),
            program: listed(helperPrograms, helper.program),
            code: helper.code === null ? null : listed(errorCodes, helper.code),
            status:
              typeof helper.status === 'number' && Number.isSafeInteger(helper.status)
                ? helper.status
                : null,
            signal: helper.signal === null ? null : listed(signals, helper.signal),
          },
  };
}

/** The closed failure of an error the composition caught while it computed a record's validity. */
export function failureOf(error: unknown): ValidityFailure {
  if (error instanceof ValidityFailureError) return closedFailure(error.failure);
  if (error instanceof VerifyRefusal)
    return closedFailure({ cause: 'git_failed', class: error.code, operation: null, helper: null });
  return OTHER;
}
