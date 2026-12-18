// An oracle for the pure parts of the review command, written from the design note
// docs/design/review-command.md alone (with the governance records note for the record forms and
// the verdict record note for the validity answer) and without the implementation. It takes plain
// facts, reads nothing and calls no Temrax code.
//
// Where the note leaves a detail open, the reading taken is stated at the place it decides.

export type Severity = 'blocker' | 'major' | 'minor';
export type VerdictLine = 'VERDICT: APPROVE' | 'VERDICT: REQUEST_CHANGES';
export type ReadProfile = 'strict' | 'non-strict';
export type EffectLevel = 'observing' | 'required';
export type RoleState = 'finished' | 'owner_needed' | 'blocked';
export type DomainBlockCode =
  | 'changes_required'
  | 'state_owner_needed'
  | 'state_blocked'
  | 'non_strict_unaccepted'
  | 'rounds_exhausted';

const APPROVE_LINE: VerdictLine = 'VERDICT: APPROVE';
const NON_STRICT_DISCLOSURE = 'non-strict-read-review';
const SIDES = ['base', 'candidate'] as const;

/** Strictly ascending in JavaScript string order (UTF-16 code units), without duplicates. */
export function sortedUnique<T extends string>(values: Iterable<T>): T[] {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

// The outcome of a verdict.

export interface VerdictFacts {
  readonly verdictLine: VerdictLine;
  readonly findings: Readonly<Record<Severity, number>>;
}

export interface ExpectedOutcome {
  readonly outcome: 'approve' | 'changes';
  /** The findings of a severity in `review.fixLevels`. */
  readonly fix: number;
}

/**
 * `approve` exactly when the line is `VERDICT: APPROVE` and no finding has a severity in
 * `fixLevels`; otherwise `changes`. Reading: `fixLevels` names a set of severities, so a level
 * listed twice counts its findings once; `fix` is that count whatever the verdict line says.
 */
export function expectOutcome(
  verdict: VerdictFacts,
  fixLevels: readonly Severity[],
): ExpectedOutcome {
  let fix = 0;
  for (const level of new Set(fixLevels)) fix += verdict.findings[level];
  const approves = verdict.verdictLine === APPROVE_LINE && fix === 0;
  return { outcome: approves ? 'approve' : 'changes', fix };
}

// The read-profile standing.

export type ExpectedStanding =
  | { readonly counts: true; readonly disclosure: typeof NON_STRICT_DISCLOSURE | null }
  | { readonly counts: false; readonly reason: 'non_strict_unaccepted' };

/** `strict` counts; `non-strict` counts with the disclosure when accepted, and else does not. */
export function expectStanding(
  readProfile: ReadProfile,
  acceptNonStrict: boolean,
): ExpectedStanding {
  if (readProfile === 'strict') return { counts: true, disclosure: null };
  if (acceptNonStrict) return { counts: true, disclosure: NON_STRICT_DISCLOSURE };
  return { counts: false, reason: 'non_strict_unaccepted' };
}

// The domain answer of block reasons under an effect level.

export interface ExpectedDomainAnswer {
  readonly reasons: DomainBlockCode[];
  readonly effectLevel: EffectLevel;
  readonly blocks: boolean;
  readonly wouldBlock: boolean;
}

/**
 * A domain block blocks under `required`; observing writes the same and exits 0 with
 * `wouldBlock: true` and its reasons. Reading: `wouldBlock` is the observing form only, as the gate
 * decision's `would-block` is never the decision under `required`; so at most one of `blocks` and
 * `wouldBlock` holds, and neither without a reason.
 */
export function expectDomainAnswer(
  reasons: readonly DomainBlockCode[],
  effectLevel: EffectLevel,
): ExpectedDomainAnswer {
  const sorted = sortedUnique(reasons);
  const blocked = sorted.length > 0;
  return {
    reasons: sorted,
    effectLevel,
    blocks: blocked && effectLevel === 'required',
    wouldBlock: blocked && effectLevel === 'observing',
  };
}

// The reasons one record blocks for.

export type RecordFacts =
  | ({ readonly kind: 'verdict'; readonly readProfile: ReadProfile } & VerdictFacts)
  | {
      readonly kind: 'role-result';
      readonly readProfile: ReadProfile;
      readonly operation: 'qa' | 'role';
      readonly state: RoleState;
    };

export interface ReviewSettings {
  readonly fixLevels: readonly Severity[];
  readonly acceptNonStrict: boolean;
}

/**
 * A verdict blocks with `changes_required` when its outcome is `changes`; a role result with
 * `state_owner_needed` or `state_blocked` for those states (the router's `reportState`), and a
 * finished one for its state never. Either record also blocks with `non_strict_unaccepted` when its
 * read profile does not count. Reading: the note fixes no order for one record's reasons, so the
 * oracle answers them sorted and the test compares them as a sorted list; the operation never
 * adds a reason.
 */
export function expectRecordReasons(
  record: RecordFacts,
  settings: ReviewSettings,
): DomainBlockCode[] {
  const reasons: DomainBlockCode[] = [];
  if (record.kind === 'verdict') {
    if (expectOutcome(record, settings.fixLevels).outcome === 'changes') {
      reasons.push('changes_required');
    }
  } else if (record.state === 'owner_needed') {
    reasons.push('state_owner_needed');
  } else if (record.state === 'blocked') {
    reasons.push('state_blocked');
  }
  if (!expectStanding(record.readProfile, settings.acceptNonStrict).counts) {
    reasons.push('non_strict_unaccepted');
  }
  return sortedUnique(reasons);
}

// The round plan.

export type NewestValidity =
  | { readonly status: 'effective' }
  | { readonly status: 'stale'; readonly deltaPaths: readonly string[] };

export interface NewestFacts {
  readonly round: number;
  readonly digest: string;
  readonly validity: NewestValidity;
}

export interface ViewItemFacts {
  /** `<side>:<path>` of every changed unit on each side where it exists. */
  readonly changedItems: readonly string[];
  /** `<side>:<path>` of every released file, and the item of every omission. */
  readonly viewItems: readonly string[];
}

export interface PlanFacts {
  readonly newest: NewestFacts | null;
  readonly view: ViewItemFacts;
  /** `review.rounds`. */
  readonly rounds: number;
  /** `review.shortCheck`. */
  readonly shortCheck: boolean;
}

export type ExpectedPlan =
  | { readonly status: 'current'; readonly round: number; readonly digest: string }
  | {
      readonly status: 'review';
      readonly round: number;
      readonly scope: string[];
      readonly delta: string[];
      readonly shortCheck: boolean;
    }
  | {
      readonly status: 'blocked';
      readonly reason: {
        readonly code: 'rounds_exhausted';
        readonly detail: { readonly rounds: number; readonly round: number };
      };
    };

/**
 * The view items of delta paths. Reading: a delta path is a repository-relative file path, as the
 * verdict record's validity answers it (the paths of `binding.view.paths`, without a side), and its
 * view items are `base:<path>` and `candidate:<path>` where the view holds exactly that item. A
 * path is matched whole: no prefix, and no withheld folder's item stands in for a path below it.
 */
export function viewItemsOfPaths(paths: readonly string[], view: ViewItemFacts): string[] {
  const items = new Set(view.viewItems);
  return sortedUnique(
    paths.flatMap((path) =>
      SIDES.map((side) => `${side}:${path}`).filter((item) => items.has(item)),
    ),
  );
}

/**
 * Round 1 without a record; `current` for an effective newest record; round n + 1 after a stale
 * one, or `rounds_exhausted` above `review.rounds`.
 *
 * Readings:
 * - Round 1 has no delta: its scope is the changed items, its `delta` is empty and its
 *   `shortCheck` is false, also when `review.rounds` is 1.
 * - An effective newest record answers `current` whatever `review.rounds` is now: no job runs.
 * - The exhausted round named in the detail is n + 1, the round that would be taken.
 * - The last-head short scope is the delta items only if every delta path has a view item.
 *   Otherwise the scope also includes every changed item, including withheld labels.
 *
 * The plan's `delta` and `shortCheck` fields follow the note's paragraph on the plan of a round:
 * - `delta` is the stale record's delta paths as paths, sorted and without duplicates, whether or
 *   not they are in the new view; it is empty in round 1.
 * - `shortCheck` holds only when the scope is the delta's own view items: the last round
 *   (n + 1 = `review.rounds`) under `review.shortCheck` with every delta path in the view.
 *   A hidden delta path prevents a short check.
 */
export function expectPlan(facts: PlanFacts): ExpectedPlan {
  const changed = sortedUnique(facts.view.changedItems);
  const newest = facts.newest;
  if (newest === null) {
    return { status: 'review', round: 1, scope: changed, delta: [], shortCheck: false };
  }
  if (newest.validity.status === 'effective') {
    return { status: 'current', round: newest.round, digest: newest.digest };
  }
  const round = newest.round + 1;
  if (round > facts.rounds) {
    return {
      status: 'blocked',
      reason: { code: 'rounds_exhausted', detail: { rounds: facts.rounds, round } },
    };
  }
  const deltaItems = viewItemsOfPaths(newest.validity.deltaPaths, facts.view);
  const visible = new Set(facts.view.viewItems);
  const allDeltaVisible = newest.validity.deltaPaths.every(
    (path) => visible.has(`base:${path}`) || visible.has(`candidate:${path}`),
  );
  const deltaAlone =
    round === facts.rounds && facts.shortCheck && deltaItems.length > 0 && allDeltaVisible;
  const scope = deltaAlone ? deltaItems : sortedUnique([...deltaItems, ...changed]);
  return {
    status: 'review',
    round,
    scope,
    delta: sortedUnique(newest.validity.deltaPaths),
    shortCheck: deltaAlone,
  };
}
