// The recovery class (docs/design/queue-gate.md, "The way back with a working wrapper and a broken
// gate"): which pin judges a group commit. The class chooses the judge from `main`'s own history and
// byte equality alone, never from anything the candidate says (a title, a label, a branch name),
// and judges nothing itself: the gate it chooses judges the whole change with its own rules, so a
// mixed change is blocked by that judge once the gate is required.
//
// - The preceding state: walking B's first parents, C is the newest commit whose pin record differs
//   from its first parent's, and that parent P holds the pin record, the configuration and the local
//   launcher files in force before. A history in which the pin record never changed, or a P whose
//   pin record does not name another pin than B's, has none.
// - The class: the commit or tree under test X holds P's pin record, configuration and local
//   launcher files, byte for byte, and B's required file and wrapper files (the launcher B's required
//   file starts, and every file of its import graph). Then X returns `main` to a state it held
//   before, with the wrapper unchanged.
//
// The wrapper uses it in a queue run, the local launcher (`scripts/pinned-gate.ts`) before the
// enqueue. Every read is Git data; nothing of X runs.

import { launcherGraph, type ModuleReader } from './imports.ts';
import { exactJsonOf } from './json.ts';
import { checkWorkflow, REQUIRED_PATH } from './workflow.ts';
import { CONFIG_PATH, PIN_PATH, pinOf } from './would-run.ts';

/** The local launcher's files, as `scripts/pinned-gate.ts` checks them against its base. */
export const LOCAL_LAUNCHER_FILES: readonly string[] = [
  'scripts/pinned-gate.ts',
  'scripts/pinned-review.ts',
  'scripts/checked-gh.ts',
];

/** How many first parents the walk reads before it gives up: no preceding state. */
export const HISTORY_LIMIT = 10_000;

export type RecoveryReason =
  | 'subject_unreadable'
  | 'no_preceding_state'
  | 'pin_not_preceding'
  | 'config_not_preceding'
  | 'launcher_not_preceding'
  | 'wrapper_unreadable'
  | 'required_file_changed'
  | 'wrapper_changed';

/**
 * What a path holds at a commit or tree: the bytes of a regular file (mode 100644), null when
 * nothing is there, or `other` for any other entry (an executable, a link, a folder, a submodule).
 */
export type Entry = Uint8Array | null | 'other';

/** What the class reads; tests replace every part. */
export interface RecoverySources {
  /** The commit's first parent, or null for a commit without parents. */
  firstParent(commit: string): string | null;
  /** What the path holds at a commit or tree; only true absence is null. */
  blob(treeish: string, path: string): Entry;
  /** The module reader of the wrapper's launcher files. */
  readonly readModule: ModuleReader;
}

/** The pin in force before B's: where its record changed, and the state it changed from. */
export interface Preceding {
  /** C: the newest of B's first parents whose pin record differs from its first parent's. */
  readonly changed: string;
  /** P: C's first parent, which holds the preceding state. */
  readonly state: string;
  /** The pin P's record names. */
  readonly pin: { readonly tag: string; readonly commit: string };
}

/** The judge of a group commit: the preceding pin for the recovery class, else B's pin. */
export type Judge =
  | { readonly kind: 'preceding'; readonly preceding: Preceding }
  | { readonly kind: 'base'; readonly reasons: readonly RecoveryReason[] };

/**
 * Whether a path holds the same at two places: a regular file with the same bytes, or nothing at
 * both. Any other entry equals nothing, itself included: the class never rests on one.
 */
function same(a: Entry, b: Entry): boolean {
  if (a === 'other' || b === 'other') return false;
  if (a === null || b === null) return a === b;
  return Buffer.compare(a, b) === 0;
}

/** A regular file's bytes, or null for anything else: the form the module graph reads. */
const regular = (entry: Entry): Uint8Array | null => (entry === 'other' ? null : entry);

/**
 * The preceding state of `base`: the newest of its first parents (itself included) whose pin
 * record differs from its first parent's, and that parent. Null when the walk finds none, or when
 * the parent's pin record names no pin or the same pin as `base`.
 */
export function precedingOf(base: string, sources: RecoverySources): Preceding | null {
  const current = sources.blob(base, PIN_PATH);
  const own = pinOf(exactJsonOf(regular(current)));
  let commit = base;
  let record = current;
  for (let step = 0; step < HISTORY_LIMIT; step++) {
    const parent = sources.firstParent(commit);
    if (parent === null) return null;
    const before = sources.blob(parent, PIN_PATH);
    if (!same(record, before)) {
      const pin = pinOf(exactJsonOf(regular(before)));
      if (pin === undefined) return null;
      if (own !== undefined && own.tag === pin.tag && own.commit === pin.commit) return null;
      return { changed: commit, state: parent, pin };
    }
    commit = parent;
    record = before;
  }
  return null;
}

/**
 * The judge of `subject` (a group commit, or a merge tree) on `base`. Every condition of the class
 * is read and named when it fails; with all of them holding, the preceding pin judges.
 */
export function judgeOf(base: string, subject: string | null, sources: RecoverySources): Judge {
  if (subject === null) return { kind: 'base', reasons: ['subject_unreadable'] };
  // The preceding pin record differs from B's by its definition: a subject that keeps B's record
  // returns nothing, and the history is not walked for it.
  if (same(sources.blob(subject, PIN_PATH), sources.blob(base, PIN_PATH)))
    return { kind: 'base', reasons: ['pin_not_preceding'] };
  const preceding = precedingOf(base, sources);
  if (preceding === null) return { kind: 'base', reasons: ['no_preceding_state'] };
  const reasons = new Set<RecoveryReason>();
  const atState = (path: string) => sources.blob(preceding.state, path);
  const atBase = (path: string) => sources.blob(base, path);
  const atSubject = (path: string) => sources.blob(subject, path);

  if (!same(atSubject(PIN_PATH), atState(PIN_PATH))) reasons.add('pin_not_preceding');
  if (!same(atSubject(CONFIG_PATH), atState(CONFIG_PATH))) reasons.add('config_not_preceding');
  if (LOCAL_LAUNCHER_FILES.some((path) => !same(atSubject(path), atState(path))))
    reasons.add('launcher_not_preceding');

  // The wrapper: the launcher B's required file starts, read whole at B, and its files unchanged.
  const required = atBase(REQUIRED_PATH);
  const requiredBytes = regular(required);
  const launcher = requiredBytes === null ? undefined : checkWorkflow(requiredBytes).launcher;
  const graph =
    launcher === undefined
      ? undefined
      : launcherGraph(launcher, (path) => regular(atBase(path)), sources.readModule, false);
  if (graph === undefined || graph.reasons.length > 0) reasons.add('wrapper_unreadable');
  if (!same(atSubject(REQUIRED_PATH), required)) reasons.add('required_file_changed');
  if (graph !== undefined && graph.files.some((path) => !same(atSubject(path), atBase(path))))
    reasons.add('wrapper_changed');

  return reasons.size === 0
    ? { kind: 'preceding', preceding }
    : { kind: 'base', reasons: [...reasons] };
}
