// Why the view of a record's pair could not be built, as closed fields (`@temrax/gate`'s
// `ValidityFailure`): the reader's state, a class of Git's first error line by known patterns, the
// supervisor's helper failure by its call, program name, error code, status and signal, or the
// view builder's refusal by its reason. The free text these come from is read here and never kept
// or written: the queue run's output and the local gate's line are public or copied into public
// texts.
import type { FailureReport } from '@temrax/gate';
import { ViewRefusal } from '@temrax/router';
import { HelperFailure, SlotOccupied, UnconfirmedEnd } from '@temrax/supervisor/execution';
import type { HelperFailureRecord } from '@temrax/supervisor/execution';
import { GitReadFailure } from './git-objects.ts';

export type ViewCause = 'git_read_failed' | 'slot_occupied' | 'end_unconfirmed' | 'view_refused';

/** Classes of Git's first error line, the first matching pattern wins. */
const GIT_LINE_CLASSES: readonly (readonly [RegExp, string])[] = [
  [/not a git repository/iu, 'not_a_repository'],
  [
    /bad revision|unknown revision|ambiguous argument|invalid revision|not a valid object name/iu,
    'bad_revision',
  ],
  [
    /bad object|missing (?:blob|tree|commit|tag)|unable to read|could not read|did not resolve/iu,
    'object_missing',
  ],
  [/permission denied|operation not permitted|access is denied/iu, 'permission_denied'],
  [/timed out|timeout/iu, 'timeout'],
];

/** Node's error codes the reader writes when Git did not start. */
const START_CODES: Readonly<Record<string, string>> = {
  ENOENT: 'program_missing',
  EACCES: 'permission_denied',
  EPERM: 'permission_denied',
  ETIMEDOUT: 'timeout',
};

/** Reasons of the view builder's refusal, the first matching pattern wins. */
const REFUSAL_CLASSES: readonly (readonly [RegExp, string])[] = [
  [/more than \d+ (?:withheld )?entries/u, 'too_many_entries'],
  [/tree too deep/u, 'tree_too_deep'],
  [/full object ids/u, 'invalid_object_ids'],
  [/invalid exclusion or secret pattern/u, 'invalid_patterns'],
  [/the Git objects could not be read/u, 'objects_unreadable'],
  [/over the size limit/u, 'over_size_limit'],
  [/unknown view/u, 'unknown_view'],
  [/git object:/u, 'object_invalid'],
];

/**
 * The Git command and the class of the reader's first error line: `git <command> failed`, then
 * Node's code when Git did not start, or Git's own first error line.
 */
export function gitLineFailure(line: string): {
  readonly operation: string | null;
  readonly class: string;
} {
  const match = /^git (\S+) failed(?:: (.*))?$/su.exec(line);
  if (match === null) return { operation: null, class: 'other' };
  const operation = match[1]!;
  const why = match[2] ?? '';
  if (/^[A-Z0-9_]+$/u.test(why)) return { operation, class: START_CODES[why] ?? 'other' };
  const found = GIT_LINE_CLASSES.find(([pattern]) => pattern.test(why));
  return { operation, class: found?.[1] ?? 'other' };
}

/** The reason of a view builder's refusal, by its message. */
export function refusalClass(message: string): string {
  return REFUSAL_CLASSES.find(([pattern]) => pattern.test(message))?.[1] ?? 'other';
}

/** A helper failure as its call, its program by file name, Node's code, the status and signal. */
function helperOf(record: HelperFailureRecord): NonNullable<FailureReport['helper']> {
  const { cause } = record;
  return {
    call: cause.call,
    program: cause.executable.split(/[\\/]/u).at(-1) ?? '',
    code: cause.code,
    status: cause.status,
    signal: cause.signal,
  };
}

/** The failure of reading the pair or building its view, as the report the gate closes. */
export function viewFailureOf(error: unknown, cause: ViewCause): FailureReport {
  const none = { operation: null, helper: null };
  if (error instanceof GitReadFailure) {
    if (error.state === 'exit') return { cause, ...gitLineFailure(error.line), helper: null };
    return { cause, class: error.state === 'unknown' ? 'other' : error.state, ...none };
  }
  if (error instanceof HelperFailure)
    return { cause, class: 'helper_failed', operation: null, helper: helperOf(error.record) };
  if (error instanceof SlotOccupied)
    return {
      cause,
      class: 'slot_occupied',
      operation: null,
      helper: error.helper === null ? null : helperOf(error.helper),
    };
  if (error instanceof UnconfirmedEnd)
    return {
      cause,
      class: 'end_unconfirmed',
      operation: null,
      helper: error.helper === null ? null : helperOf(error.helper),
    };
  if (error instanceof ViewRefusal) return { cause, class: refusalClass(error.message), ...none };
  // The supervisor's fixed refusal of a confirmed end whose output did not arrive whole.
  if (error instanceof Error && error.message === 'output-incomplete')
    return { cause, class: 'output_incomplete', ...none };
  return { cause, class: 'other', ...none };
}
