// The oracle of `groupEntry(subject)` for the counter-test, written by a separate author from the
// design of the queue entry of a group commit alone (its table, now in docs/design/vcs-github.md).
// It does not read the adapter.
//
// The subject is always the group commit Q with its expected base B; only `expected` varies. The
// oracle encodes rows 2 to 12 of the note's table ("first match wins"); row 1, a malformed
// subject, is out of scope.

/** Symbolic commits: Q the group commit asked for, B its expected base, X and Y other commits. */
export type EntryState = 'QUEUED' | 'AWAITING_CHECKS' | 'MERGEABLE' | 'UNMERGEABLE' | 'LOCKED';
export interface ScenarioEntry {
  /** Unique within a scenario. */
  readonly id: 'E1' | 'E2' | 'E3';
  /** The pull request number of the entry, unique within a scenario. */
  readonly pull: number;
  readonly state: EntryState;
  /** The entry's group commit (`headCommit`) with its parents as the answer lists them (0, 1 or 2); null: the entry has none. */
  readonly group: {
    readonly commit: 'Q' | 'X' | 'Y';
    readonly parents: readonly ('B' | 'X')[];
  } | null;
  /** The entry's `baseCommit`; null: none. */
  readonly baseCommit: 'B' | 'X' | null;
  /** The entry's pull request state and its `headRefOid`. */
  readonly pullState: 'OPEN' | 'CLOSED' | 'MERGED';
  readonly head: 'H' | 'H2';
}
export interface QueueScenario {
  /** How the platform answers: a well-formed answer with a queue, a well-formed answer whose target has no merge queue, a malformed answer (exit 0), or a call that does not complete. */
  readonly answer: 'queue' | 'no-queue' | 'malformed' | 'unavailable';
  /** The tip of the target branch in the answer (`ref.target.oid`); null: the ref is absent. */
  readonly tip: 'B' | 'Q' | 'X' | null;
  /** The queue's entries in order; position = index + 1. Ignored unless answer is 'queue'. */
  readonly entries: readonly ScenarioEntry[];
  /** The `expected` argument of the second read; null: a first read without it. */
  readonly expected: { readonly entry: 'E1' | 'E2' | 'E3'; readonly head: 'H' | 'H2' } | null;
}
export type QueueExpectation =
  | {
      readonly kind: 'current';
      readonly entry: 'E1' | 'E2' | 'E3';
      readonly position: number;
      readonly state: EntryState;
      readonly pull: number;
      readonly head: 'H' | 'H2';
    }
  | { readonly kind: 'stale'; readonly reason: string }
  | { readonly kind: 'refused'; readonly reason: string }
  /** A thrown error: `PlatformUnavailable` ('unavailable'), or an adapter refusal with that reason. */
  | {
      readonly kind: 'throws';
      readonly error: 'unavailable' | 'invalid_record' | 'queue_required';
    };

type EntryId = ScenarioEntry['id'];
type Head = ScenarioEntry['head'];
type Parent = 'B' | 'X';
type Tip = QueueScenario['tip'];
type Expected = QueueScenario['expected'];
type PullState = ScenarioEntry['pullState'];
type BaseCommit = ScenarioEntry['baseCommit'];
type GroupCommit = NonNullable<ScenarioEntry['group']>;

type StaleReason =
  'landed' | 'entry_missing' | 'base_moved' | 'entry_not_current' | 'entry_replaced' | 'head_moved';
type RefusedReason = 'group_not_single' | 'parents_not_single' | 'base_mismatch';
type ThrownError = Extract<QueueExpectation, { readonly kind: 'throws' }>['error'];

/** An entry that names Q ("an entry whose `headCommit.oid` is Q"), with its group and position. */
interface NamingEntry {
  readonly entry: ScenarioEntry;
  readonly group: GroupCommit;
  readonly position: number;
}

/** The entry states row 9 lets through. */
const currentStates: readonly EntryState[] = ['AWAITING_CHECKS', 'MERGEABLE'];

/** What the note says `groupEntry` answers for the scenario. */
export function expectedGroupEntry(scenario: QueueScenario): QueueExpectation {
  const unread = unreadAnswer(scenario);
  if (unread !== null) return unread;
  const naming = entriesNamingQ(scenario.entries);
  // Row 3: "two or more entries name Q".
  if (naming.length >= 2) return refused('group_not_single');
  const named = naming[0];
  if (named === undefined) return withoutEntry(scenario.tip);
  return withEntry(scenario, named);
}

/** Row 2, in the order it names: "call incomplete; malformed answer; no queue"; null: read on. */
function unreadAnswer(scenario: QueueScenario): QueueExpectation | null {
  // "call incomplete": `PlatformUnavailable`.
  if (scenario.answer === 'unavailable') return throws('unavailable');
  // "malformed answer": `invalid_record`. Only `headCommit` and `baseCommit` "may be null"; an
  // absent ref is "any deviation" from the query's field set like every other null.
  if (scenario.answer === 'malformed' || scenario.tip === null) return throws('invalid_record');
  // "no queue": `queue_required`.
  if (scenario.answer === 'no-queue') return throws('queue_required');
  return null;
}

function entriesNamingQ(entries: readonly ScenarioEntry[]): readonly NamingEntry[] {
  return entries.flatMap((entry, index) =>
    entry.group !== null && entry.group.commit === 'Q'
      ? [{ entry, group: entry.group, position: index + 1 }]
      : [],
  );
}

/** Rows 4 and 5: no entry names Q. */
function withoutEntry(tip: Tip): QueueExpectation {
  // Row 4: "no entry names Q, and the target's tip is Q".
  if (tip === 'Q') return stale('landed');
  // Row 5: "no entry names Q".
  return stale('entry_missing');
}

/** Rows 6 to 12: exactly one entry names Q. */
function withEntry(scenario: QueueScenario, named: NamingEntry): QueueExpectation {
  const { entry, group, position } = named;
  // Row 6: "Q's parents are not exactly one".
  if (group.parents.length !== 1) return refused('parents_not_single');
  // Row 7: "Q's parent is not B, or the entry's `baseCommit` is not B" (none is not B).
  if (group.parents[0] !== 'B' || entry.baseCommit !== 'B') return refused('base_mismatch');
  // Row 8: "the target's tip is not B".
  if (scenario.tip !== 'B') return stale('base_moved');
  // Row 9: "entry state not `AWAITING_CHECKS`/`MERGEABLE`, or PR not `OPEN`".
  if (!currentStates.includes(entry.state) || entry.pullState !== 'OPEN') {
    return stale('entry_not_current');
  }
  const expected = scenario.expected;
  // Row 10: "`expected.entry` given and not the entry's ID".
  if (expected !== null && expected.entry !== entry.id) return stale('entry_replaced');
  // Row 11: "`expected.head` given and not the PR's `headRefOid`".
  if (expected !== null && expected.head !== entry.head) return stale('head_moved');
  // Row 12: "otherwise", `current`.
  return {
    kind: 'current',
    entry: entry.id,
    position,
    state: entry.state,
    pull: entry.pull,
    head: entry.head,
  };
}

function stale(reason: StaleReason): QueueExpectation {
  return { kind: 'stale', reason };
}

function refused(reason: RefusedReason): QueueExpectation {
  return { kind: 'refused', reason };
}

function throws(error: ThrownError): QueueExpectation {
  return { kind: 'throws', error };
}

// Scenarios.

/**
 * A place in a queue: `subject` the entry naming Q whose fields are varied; `twin` another entry
 * naming Q that would be current on its own; `waiting` an entry without group or base commit;
 * `group-x` a group X on B of its own; `stacked` a group Y on X.
 */
type Slot = 'subject' | 'twin' | 'waiting' | 'group-x' | 'stacked';

/** The varied fields of the entry naming Q. */
interface SubjectFields {
  readonly parents: readonly Parent[];
  readonly baseCommit: BaseCommit;
  readonly state: EntryState;
  readonly pullState: PullState;
  readonly head: Head;
}

const ids: readonly EntryId[] = ['E1', 'E2', 'E3'];
const heads: readonly Head[] = ['H', 'H2'];
const entryStates: readonly EntryState[] = [
  'QUEUED',
  'AWAITING_CHECKS',
  'MERGEABLE',
  'UNMERGEABLE',
  'LOCKED',
];
const pullStates: readonly PullState[] = ['OPEN', 'CLOSED', 'MERGED'];
const parentSets: readonly (readonly Parent[])[] = [[], ['B'], ['X'], ['B', 'X'], ['X', 'B']];
const baseCommits: readonly BaseCommit[] = ['B', 'X', null];
const tips: readonly Tip[] = ['B', 'Q', 'X', null];
/** Pull request numbers, rotated over the positions so that none follows from its position. */
const pullNumbers: readonly number[] = [17, 42, 5];
const unreadAnswers: readonly QueueScenario['answer'][] = ['no-queue', 'malformed', 'unavailable'];

/** Expected arguments that are not tied to one entry: absent, and present entries and heads. */
const looseExpectations: readonly Expected[] = [
  null,
  { entry: 'E1', head: 'H' },
  { entry: 'E2', head: 'H2' },
  { entry: 'E3', head: 'H' },
];

/** One entry names Q: alone, before or after others, at positions 1, 2 and 3. */
const singleLayouts: readonly (readonly Slot[])[] = [
  ['subject'],
  ['subject', 'waiting'],
  ['group-x', 'subject'],
  ['waiting', 'stacked', 'subject'],
  ['stacked', 'subject', 'group-x'],
];
/** No entry names Q. */
const emptyLayouts: readonly (readonly Slot[])[] = [
  [],
  ['waiting'],
  ['group-x'],
  ['waiting', 'group-x'],
  ['group-x', 'stacked', 'waiting'],
  ['stacked', 'waiting', 'group-x'],
];
/** Two or three entries name Q; a twin is current on its own and stands first in one layout. */
const sharedLayouts: readonly (readonly Slot[])[] = [
  ['subject', 'twin'],
  ['twin', 'waiting', 'subject'],
  ['group-x', 'subject', 'twin'],
  ['subject', 'twin', 'twin'],
];

/** Every scenario the counter-test runs. */
export function queueScenarios(): Iterable<QueueScenario> {
  return distinct([
    ...unreadScenarios(),
    ...emptyScenarios(),
    ...singleScenarios(),
    ...sharedScenarios(),
  ]);
}

/** Each answer that is not a queue, with each tip and expected argument. */
function* unreadScenarios(): Generator<QueueScenario> {
  for (const answer of unreadAnswers) {
    for (const tip of tips) {
      for (const expected of looseExpectations) yield { answer, tip, entries: [], expected };
    }
  }
}

/** No entry names Q: each layout, tip and expected argument, with the others' fields rotated. */
function* emptyScenarios(): Generator<QueueScenario> {
  for (const layout of emptyLayouts) {
    // Fifteen turns give the first other entry every pair of entry and pull request state.
    const turns = layout.length === 0 ? 1 : entryStates.length * pullStates.length;
    for (let turn = 0; turn < turns; turn++) {
      const entries = queueEntries(layout, null, turn);
      for (const tip of tips) {
        for (const expected of looseExpectations) yield { answer: 'queue', tip, entries, expected };
      }
    }
  }
}

/** One entry names Q: every combination of its fields, the tip and the expected argument. */
function* singleScenarios(): Generator<QueueScenario> {
  for (const [layoutIndex, layout] of singleLayouts.entries()) {
    const id = pick(ids, layout.indexOf('subject'));
    for (const [turn, fields] of subjectFields(layoutIndex).entries()) {
      const entries = queueEntries(layout, fields, turn);
      for (const tip of tips) {
        for (const expected of boundExpectations(id, fields.head)) {
          yield { answer: 'queue', tip, entries, expected };
        }
      }
    }
  }
}

/** Two or more entries name Q: every combination of the subject's fields and the tip. */
function* sharedScenarios(): Generator<QueueScenario> {
  for (const [layoutIndex, layout] of sharedLayouts.entries()) {
    for (const [turn, fields] of subjectFields(layoutIndex).entries()) {
      const entries = queueEntries(layout, fields, turn);
      for (const [index, tip] of tips.entries()) {
        const expected = pick(looseExpectations, turn + index);
        yield { answer: 'queue', tip, entries, expected };
      }
    }
  }
}

/**
 * Every combination of the subject's parents, base commit, entry state and pull request state;
 * its head alternates, and the layout's index shifts it so that each state meets both heads.
 */
function subjectFields(layoutIndex: number): readonly SubjectFields[] {
  return parentSets
    .flatMap((parents) =>
      baseCommits.flatMap((baseCommit) =>
        entryStates.flatMap((state) =>
          pullStates.map((pullState) => ({ parents, baseCommit, state, pullState })),
        ),
      ),
    )
    .map((fields, turn) => ({ ...fields, head: pick(heads, turn + layoutIndex) }));
}

/** Absent; the entry and its head; another entry ID; another head; both other. */
function boundExpectations(id: EntryId, head: Head): readonly Expected[] {
  const otherId = pick(ids, ids.indexOf(id) + 1);
  const otherHead = pick(heads, heads.indexOf(head) + 1);
  return [
    null,
    { entry: id, head },
    { entry: otherId, head },
    { entry: id, head: otherHead },
    { entry: otherId, head: otherHead },
  ];
}

/** The entries of a layout, numbered by position; entries other than the subject rotate by turn. */
function queueEntries(
  layout: readonly Slot[],
  subject: SubjectFields | null,
  turn: number,
): readonly ScenarioEntry[] {
  return layout.map((slot, index) => {
    const fields =
      slot === 'subject' && subject !== null ? subject : slotFields(slot, turn + index);
    const group = slot === 'waiting' ? null : { commit: slotCommit(slot), parents: fields.parents };
    return {
      id: pick(ids, index),
      pull: pick(pullNumbers, turn + index),
      state: fields.state,
      group,
      baseCommit: fields.baseCommit,
      pullState: fields.pullState,
      head: fields.head,
    };
  });
}

function slotCommit(slot: Slot): GroupCommit['commit'] {
  if (slot === 'group-x') return 'X';
  if (slot === 'stacked') return 'Y';
  return 'Q';
}

/** The fields of an entry other than the subject; a twin is current on its own. */
function slotFields(slot: Slot, turn: number): SubjectFields {
  const rotated = {
    state: pick(entryStates, turn),
    pullState: pick(pullStates, turn),
    head: pick(heads, turn),
  };
  switch (slot) {
    case 'twin':
      return {
        ...rotated,
        parents: ['B'],
        baseCommit: 'B',
        state: pick(currentStates, turn),
        pullState: 'OPEN',
      };
    case 'waiting':
      return { ...rotated, parents: [], baseCommit: null };
    case 'stacked':
      return { ...rotated, parents: ['X'], baseCommit: 'X' };
    case 'group-x':
    case 'subject':
      return { ...rotated, parents: ['B'], baseCommit: 'B' };
  }
}

function pick<T>(values: readonly T[], turn: number): T {
  const value = values[turn % values.length];
  if (value === undefined) throw new Error('pick from an empty list');
  return value;
}

function distinct(scenarios: readonly QueueScenario[]): readonly QueueScenario[] {
  const byKey = new Map<string, QueueScenario>();
  for (const scenario of scenarios) {
    const key = JSON.stringify(scenario);
    if (!byKey.has(key)) byKey.set(key, scenario);
  }
  return [...byKey.values()];
}
