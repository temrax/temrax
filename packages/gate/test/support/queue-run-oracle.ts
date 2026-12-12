/**
 * Counter-test oracle of the queue run of `temrax gate` (M7.3b): the path classes of a change
 * (table A) and the outcome of one queue run (tables B, C and E). It is written from the M7.3b design
 * note, section "Nachtrag nach dem Go" (tables A to E), and from the section "Path prefixes" of
 * `docs/design/gate.md`, by an author who has not read the implementation. M7.CD8 updates the
 * product comparison per "The enforcing paths behind ci-gate" in `docs/design/queue-gate.md`.
 * Comments name the table and line a rule comes from ("note B.8, line 69"). Where the note is
 * silent or ambiguous, the oracle states its reading in a comment starting with "SILENT:".
 */

// ---------------------------------------------------------------------------------------------
// Table A: path classes.
// ---------------------------------------------------------------------------------------------

/** Table A. `isRulePath` stands for `ruleKindOf(path) !== null` of the guard; it is given. */
export type RequiredPaths = 'repository' | readonly string[];

export interface ChangeExpectation {
  readonly kind: 'none' | 'product' | 'rule' | 'mixed';
  readonly rule: readonly string[];
  readonly product: readonly string[];
}

const SEGMENT_SEPARATOR = '/';

// Note A, line 52: a segment is folded without its trailing dots and spaces.
// SILENT: any trailing run of dots and spaces in any mix is removed ("a. ." folds to "a"), and a
// segment made only of dots and spaces folds to the empty string.
const TRAILING_DOTS_AND_SPACES = /[. ]+$/u;

/** Note A, line 52: one segment, without trailing dots and spaces, in lower case. */
function foldSegment(segment: string): string {
  // SILENT: "in Kleinbuchstaben" is read as `String.prototype.toLowerCase` (the default Unicode
  // mapping, independent of the locale), not as an ASCII-only lower-casing.
  return segment.replace(TRAILING_DOTS_AND_SPACES, '').toLowerCase();
}

/** Note A, line 52: every `/` segment of a path is folded on its own. */
function foldPath(path: string): string {
  return path.split(SEGMENT_SEPARATOR).map(foldSegment).join(SEGMENT_SEPARATOR);
}

/** Note A, line 53: the enforcing coverage, on folded values. */
function isCoveredByEnforcingPrefix(prefix: string, path: string): boolean {
  const foldedPath = foldPath(path);
  if (prefix.endsWith(SEGMENT_SEPARATOR)) {
    // Note A, line 53: a prefix ending in `/` names a folder; it covers the folder's own path and
    // every path that begins with the folded folder and a `/`.
    // SILENT: the folder is the prefix without its one trailing `/`, folded like a path.
    const foldedFolder = foldPath(prefix.slice(0, -SEGMENT_SEPARATOR.length));
    return (
      foldedPath === foldedFolder || foldedPath.startsWith(`${foldedFolder}${SEGMENT_SEPARATOR}`)
    );
  }
  // Note A, line 53: any other prefix covers exactly the path equal to it after folding.
  return foldedPath === foldPath(prefix);
}

/**
 * M7.CD8 applies the segment comparison of note A, line 52 to required review paths too.
 * The folder boundary stays the one in `docs/design/gate.md`, "Path prefixes" (lines 17 to 19).
 */
function prefixCovers(prefix: string, path: string): boolean {
  if (prefix.endsWith(SEGMENT_SEPARATOR)) {
    // gate.md line 17: a prefix ending in `/` covers every path below that folder.
    // SILENT: "below" is read literally: the path must begin with the prefix including its `/`. A
    // path equal to the folder name without the `/` is not covered (unlike the enforcing coverage
    // of note A, line 53, which names that case explicitly).
    return foldPath(path).startsWith(foldPath(prefix));
  }
  // gate.md lines 17 to 18: any other prefix covers exactly that path.
  return foldPath(path) === foldPath(prefix);
}

/** Note A, line 55: one entry of `review.required` of the base and the paths it covers. */
function isCoveredByRequiredEntry(entry: RequiredPaths, path: string): boolean {
  // Note A, line 55: `paths: 'repository'` covers every path.
  if (entry === 'repository') {
    return true;
  }
  // Note A, line 55: otherwise `prefixCovers` over the listed prefixes, without folding.
  // SILENT: a literal string "repository" inside a prefix list is an ordinary prefix (it covers
  // only the path "repository"); only the scope value 'repository' covers everything. An empty
  // list covers nothing.
  return entry.some((prefix) => prefixCovers(prefix, path));
}

/** Note A, line 54: the rule side. */
function isRuleSidePath(
  path: string,
  enforcing: readonly string[],
  isRulePath: (path: string) => boolean,
): boolean {
  return isRulePath(path) || enforcing.some((prefix) => isCoveredByEnforcingPrefix(prefix, path));
}

/** Note A, line 57: the kind from the two path lists. */
function changeKindOf(
  rule: readonly string[],
  product: readonly string[],
): ChangeExpectation['kind'] {
  const hasRule = rule.length > 0;
  const hasProduct = product.length > 0;
  if (hasRule && hasProduct) {
    return 'mixed';
  }
  if (hasRule) {
    return 'rule';
  }
  if (hasProduct) {
    return 'product';
  }
  return 'none';
}

export function expectedChange(
  changed: readonly string[],
  required: readonly RequiredPaths[],
  enforcing: readonly string[],
  isRulePath: (path: string) => boolean,
): ChangeExpectation {
  const rule: string[] = [];
  const product: string[] = [];
  // Note A, line 57: both lists keep the order of `changed`.
  for (const path of changed) {
    if (isRuleSidePath(path, enforcing, isRulePath)) {
      // Note A, line 54.
      rule.push(path);
    } else if (required.some((entry) => isCoveredByRequiredEntry(entry, path))) {
      // Note A, line 55: product only when the path is not on the rule side. Before configuration
      // version 5 the caller passes an empty `required`, so nothing is product.
      product.push(path);
    }
    // Note A, line 56: every other path is neutral and is listed nowhere.
  }
  return { kind: changeKindOf(rule, product), rule, product };
}

// ---------------------------------------------------------------------------------------------
// Tables B, C and E: the queue run.
// ---------------------------------------------------------------------------------------------

/** One read of the queue entry. A current read always names the head H. */
export type ScenarioRead =
  | { readonly outcome: 'current' }
  | { readonly outcome: 'stale'; readonly reason: string }
  | { readonly outcome: 'refused'; readonly reason: string }
  | { readonly outcome: 'unreadable'; readonly code: string };

/** The script of one judgement round of table B, step 8. */
export interface ScenarioRound {
  readonly fetch: 'ok' | 'remote_moved' | 'refused';
  readonly check: 'ok' | 'refused';
  readonly choice: 'present' | 'absent';
  readonly gate: 'open' | 'closed' | 'refused';
  readonly listing: 'same' | 'moved' | 'refused';
}

export interface QueueScenario {
  readonly commits: 'present' | 'group_missing' | 'base_missing';
  readonly parents: 'base' | 'none' | 'two' | 'other';
  readonly first: ScenarioRead;
  readonly headFetch: 'ok' | 'refused' | 'missing';
  readonly merge: 'same' | 'differs' | 'conflict' | 'refused';
  readonly configuration: 'ok' | 'refused';
  readonly kind: 'none' | 'product' | 'rule' | 'mixed';
  readonly refs: 'ok' | 'refused';
  readonly rounds: readonly [ScenarioRound, ScenarioRound, ScenarioRound];
  readonly last: ScenarioRead;
}

export interface QueueExpectation {
  readonly outcome: 'passed' | 'blocked' | 'void';
  /** Reason codes in step order. For entry_stale, entry_refused and entry_unreadable append '/first' or '/last' (e.g. 'entry_stale/last'). */
  readonly reasons: readonly string[];
  /** The round (1, 2 or 3) whose decision is reported, or null when none is. */
  readonly decision: 1 | 2 | 3 | null;
  /** The number of judgement rounds begun. */
  readonly judgements: number;
}

type RoundNumber = 1 | 2 | 3;
type ReadPosition = 'first' | 'last';
type DecidedGate = 'open' | 'closed';

/** Note B, line 66: the only reason that does not void the run; it is collected (line 59). */
const MIXED_RULE_CHANGE = 'mixed_rule_change';
/** Note B, line 75: the one stale reason of the second read that keeps the decision. */
const LANDED = 'landed';

/** The end of one judgement round of note B.8. */
type RoundEnd =
  | { readonly end: 'again' }
  | { readonly end: 'void'; readonly reason: string }
  | { readonly end: 'decided'; readonly gate: DecidedGate };

/** The end of the whole judgement loop of note B.8. */
type JudgementEnd =
  | { readonly end: 'void'; readonly reason: string; readonly judgements: number }
  | {
      readonly end: 'decided';
      readonly round: RoundNumber;
      readonly gate: DecidedGate;
      readonly judgements: number;
    };

/** Note B.3 and B.9: the void reason of a read that is not current, with its position. */
function entryReadReason(read: ScenarioRead, position: ReadPosition): string | null {
  switch (read.outcome) {
    case 'current':
      return null;
    case 'stale':
      return `entry_stale/${position}`;
    case 'refused':
      return `entry_refused/${position}`;
    case 'unreadable':
      return `entry_unreadable/${position}`;
  }
}

/**
 * Note B, steps 1 to 6 (lines 60 to 65): the first void reason before the classification, or null.
 * Each of these reasons ends the run (line 59), so only the first one is reported.
 */
function voidReasonBeforeClassification(scenario: QueueScenario): string | null {
  // Note B.1, line 60: B or Q is no commit.
  if (scenario.commits !== 'present') {
    return 'subject_unreadable';
  }
  // Note B.2, line 61: the parents of Q must be exactly [B]; [], [B, X] and [X] are refused.
  if (scenario.parents !== 'base') {
    return 'subject_parents';
  }
  // Note B.3, line 62: the first read must be current.
  // SILENT: a first read that is stale with the reason 'landed' is `entry_stale/first`; the
  // `landed` exception of line 75 belongs to the second read only.
  const firstReadReason = entryReadReason(scenario.first, 'first');
  if (firstReadReason !== null) {
    return firstReadReason;
  }
  // Note B.4, line 63: the seam refuses, or H is no commit after the fetch.
  if (scenario.headFetch !== 'ok') {
    return 'head_unfetched';
  }
  // Note B.5, line 64: a conflict, a different tree and a refusing seam all give `tree_differs`.
  if (scenario.merge !== 'same') {
    return 'tree_differs';
  }
  // Note B.6, line 65: the configuration at B is unreadable.
  if (scenario.configuration === 'refused') {
    return 'configuration_refused';
  }
  return null;
}

/** Note B.8, lines 69 to 73: one round, from its own script, beginning without a decision (E, line 86). */
function playRound(round: ScenarioRound): RoundEnd {
  // Note B.8, line 69 and E, line 88: `remote_moved` ends the round; it still counts as begun.
  if (round.fetch === 'remote_moved') {
    return { end: 'again' };
  }
  // Note B.8, line 69: any other code of the records fetch.
  if (round.fetch === 'refused') {
    return { end: 'void', reason: 'records_unfetched' };
  }
  // Note B.8, line 70.
  if (round.check === 'refused') {
    return { end: 'void', reason: 'records_refused' };
  }
  // Note B.8, line 71.
  if (round.choice === 'absent') {
    return { end: 'void', reason: 'contract_unchosen' };
  }
  // Note B.8, line 72: a refused judgement ends the run before the listing is read.
  if (round.gate === 'refused') {
    return { end: 'void', reason: 'gate_refused' };
  }
  // Note B.8, line 73 and E, line 87: a refused listing voids the run and leaves no decision.
  if (round.listing === 'refused') {
    return { end: 'void', reason: 'records_unfetched' };
  }
  // Note B.8, line 73 and E, line 86: a moved listing drops this round's decision.
  if (round.listing === 'moved') {
    return { end: 'again' };
  }
  // Note E, line 86: only a round whose listing equals the fetched tips yields a decision.
  return { end: 'decided', gate: round.gate };
}

/** Note B.8, lines 67 to 74: at most three rounds. */
function judgeRounds(rounds: readonly [ScenarioRound, ScenarioRound, ScenarioRound]): JudgementEnd {
  const numberedRounds: readonly (readonly [RoundNumber, ScenarioRound])[] = [
    [1, rounds[0]],
    [2, rounds[1]],
    [3, rounds[2]],
  ];
  let judgements = 0;
  for (const [roundNumber, round] of numberedRounds) {
    // Note E, line 89: `judgements` counts the rounds begun.
    judgements = roundNumber;
    const roundEnd = playRound(round);
    if (roundEnd.end === 'void') {
      return { end: 'void', reason: roundEnd.reason, judgements };
    }
    if (roundEnd.end === 'decided') {
      return { end: 'decided', round: roundNumber, gate: roundEnd.gate, judgements };
    }
  }
  // Note B.8, line 74 and E, line 87: three rounds without an equal listing, no decision.
  // SILENT: a third round that ends with `remote_moved` is such a round too; there is no fourth.
  return { end: 'void', reason: 'not_current', judgements };
}

/**
 * Note C, line 79: void when any void reason is present (line 78: every reason except
 * `mixed_rule_change`); otherwise blocked on `mixed_rule_change` or a closed decision; else passed.
 */
function outcomeOf(
  reasons: readonly string[],
  reportedGate: DecidedGate | null,
): QueueExpectation['outcome'] {
  if (reasons.some((reason) => reason !== MIXED_RULE_CHANGE)) {
    return 'void';
  }
  // SILENT: a closed (would-block) decision adds no run reason code; a run blocked only by its
  // decision has an empty `reasons` list.
  if (reasons.includes(MIXED_RULE_CHANGE) || reportedGate === 'closed') {
    return 'blocked';
  }
  return 'passed';
}

function expectation(
  reasons: readonly string[],
  decision: { readonly round: RoundNumber; readonly gate: DecidedGate } | null,
  judgements: number,
): QueueExpectation {
  return {
    outcome: outcomeOf(reasons, decision === null ? null : decision.gate),
    reasons,
    decision: decision === null ? null : decision.round,
    judgements,
  };
}

export function expectedQueueRun(scenario: QueueScenario): QueueExpectation {
  // Note B, steps 1 to 6; E, line 89: no round is begun.
  const earlyReason = voidReasonBeforeClassification(scenario);
  if (earlyReason !== null) {
    return expectation([earlyReason], null, 0);
  }

  // Note B.7, line 66 and B, line 59: `mixed_rule_change` is collected and the run goes on.
  // SILENT: the kinds 'none', 'product' and 'rule' add no reason and change nothing in the run.
  const collected: readonly string[] = scenario.kind === 'mixed' ? [MIXED_RULE_CHANGE] : [];

  // Note B.8, line 68 and E, line 89: a refusing `publishedRefs` ends the run with no round begun.
  // SILENT: the scenario has one `refs` value for the whole run, so a refusal is the refusal of the
  // first call, before round 1 counts, whether or not the run calls it once per round.
  if (scenario.refs === 'refused') {
    return expectation([...collected, 'records_refused'], null, 0);
  }

  // Note B.8, lines 67 to 74.
  const judgement = judgeRounds(scenario.rounds);
  if (judgement.end === 'void') {
    // Note E, lines 87 and 90: no decision, and the second read is not made.
    return expectation([...collected, judgement.reason], null, judgement.judgements);
  }

  // Note B.9, line 75 and E, line 90: the second read, only after a decision.
  const decision = { round: judgement.round, gate: judgement.gate };
  const last = scenario.last;
  if (last.outcome === 'current') {
    // Note B.9, line 75: nothing is added; the decision is reported (C, line 81).
    return expectation(collected, decision, judgement.judgements);
  }
  if (last.outcome === 'stale' && last.reason === LANDED) {
    // Note B.9, line 75 and E, lines 90 to 91: `entry_landed` keeps the decision, but it is a void
    // reason (C, line 78), so the outcome is void.
    // SILENT: only a stale read with the reason exactly 'landed' is `entry_landed`; a refused or
    // unreadable last read never is. `entry_landed` carries no '/last' suffix.
    return expectation([...collected, 'entry_landed'], decision, judgement.judgements);
  }
  // Note B.9, line 75 and E, line 90: every other read that is not current drops the decision.
  const lastReadReason = entryReadReason(last, 'last');
  return expectation(
    lastReadReason === null ? collected : [...collected, lastReadReason],
    null,
    judgement.judgements,
  );
}
