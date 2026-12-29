// Analysis of a journal: the full cost of every delivery (REQ-OBS-011), its measurement coverage,
// owner interventions by class, the share of cost and time spent on review, QA, verification and
// gate, the predicate's judgement (REQ-OBS-004), and the two cost figures: cost per checked
// delivery (unchanged) and full cost per successful delivery (failed attempts and open deliveries
// included, unattributed cost beside it); and the SPEC part (REQ-SPEC-013): runs, role time and
// usage once per package cut with coverage, each delivery's origin, and amendments and late
// contract questions by class.
import { createHash } from 'node:crypto';
import {
  priceEntry,
  sumValuations,
  valueAttempt,
  valueResponse,
  type PriceCatalog,
  type Valuation,
  type ValuationTotal,
} from '@temrax/pricing';
import {
  type AmendmentPayload,
  type InterventionClass,
  type ObserverEvent,
  type WaitReason,
} from '@temrax/schema/observer-event';
import type { EntryReader } from './journal.ts';
import {
  checkFacts,
  defaultPredicate,
  mergedWithRouterApprovalPredicate,
  type DeliveryFacts,
  type DeliveryPredicate,
  type Judgement,
} from './predicates.ts';
import {
  firstWork,
  hookActivity,
  turnSeconds,
  turnSecondsByRole,
  waitSeconds,
  type HookActivity,
} from './hook-time.ts';
import { instant, readEvents } from './event-content.ts';
import { privateTime, resolvedWorkflowGaps, phaseTotals, timedSource } from './timing.ts';
import { OPERATION_SOURCE } from './operation.ts';
import { withQueueDecisions } from './queue-decisions.ts';
import { WINDOW_SOURCE } from './work-windows.ts';
import {
  gitFacts,
  indexHistory,
  observedHistory,
  roleRuns,
  type ProcessFacts,
} from './process-facts.ts';
import type { ProcessRevision } from './process-state.ts';
import { COST_PARTS, copyHistory } from './report-input.ts';
import { readList } from './read-list.ts';
import { architectWindows } from './architect-windows.ts';
import { ARCHITECT_SOURCE } from './architect-events.ts';
import { classifySharedTime, type SharedSessionScope } from './mark-windows.ts';
import { readLater, resolvedVersions } from './work-gaps.ts';

/** What `attributeUsage` of the telemetry package gives: a usage event's id and its work unit. */
export interface UsageAttribution {
  readonly ambiguous?: readonly string[];
  readonly attributed: readonly {
    readonly eventId: string;
    readonly unit: {
      readonly delivery?: string;
      readonly cut?: string;
      readonly role?: string;
      readonly run?: string;
    };
  }[];
}

export interface AnalysisInput {
  /** Only single-user projects can use a pull opening as the architect's anchor. */
  readonly singleUser?: boolean;
  /** Optional snapshot of the selected main line for size and process fingerprints. */
  readonly history?: readonly ProcessRevision[];
  /** The journal's lines; each is read with `readJournalEntry`, a refused one is counted. */
  readonly journalLines: readonly string[];
  readonly attribution: UsageAttribution;
  readonly deliveries: readonly DeliveryFacts[];
  readonly predicate: DeliveryPredicate;
  readonly catalog: PriceCatalog;
  /** Adapter ids every delivery is expected to have events of; a missing one is a coverage gap. */
  readonly expectedSources: readonly string[];
  /** Multi-project sessions whose non-own unattributed usage never enters `unattributed` USD. */
  readonly sharedSessions?: ReadonlyMap<string, SharedSessionScope>;
  /** Undecidable responses of shared sessions kept out of the journal (already deduped against it). */
  readonly undecidableSharedUsage?: number;
}

/** A share in parts per million of the upper amounts or of the measured time. */
export type Share = number | null;
export type SharedPart = 'review' | 'qa' | 'verification' | 'gate';

export type CostPart = SharedPart | 'architect' | 'worker';
export interface DeliveryAnalysis {
  readonly delivery: string;
  readonly processFacts: ProcessFacts;
  readonly judgement: Judgement;
  /** Every valued usage of the delivery, each once: responses and attempts, failed ones too. */
  readonly cost: ValuationTotal;
  /** Measured role amounts. Verification and gate have no cost source yet. */
  readonly costByPart: Readonly<Record<CostPart, ValuationTotal | null>>;
  readonly costShares: Readonly<Record<CostPart, Share>>;
  /** Seconds of closed spans by phase; `delivery` is the work windows. */
  readonly secondsByPhase: Readonly<Record<string, number>>;
  /** The working time of its sessions by the role they named, `''` for none. No report holds it. */
  readonly turnSecondsByRole: Readonly<Record<string, number>>;
  readonly waitSecondsByReason: Readonly<Partial<Record<WaitReason, number>>>;
  readonly timeShares: Readonly<Record<SharedPart, Share>>;
  /** Spans that started and did not end. */
  readonly openSpans: number;
  /** Interventions by class; `null` when the journal holds none for the delivery (unknown). */
  readonly interventions: Readonly<Partial<Record<InterventionClass, number>>> | null;
  readonly coverage: Coverage;
  /** The package cut the delivery came from, as its `delivery_cut` events record it. */
  readonly origin: Origin;
}

/**
 * A delivery's origin (REQ-SPEC-013): its cut, an explicit record of no SPEC, `unknown` when no
 * event records it (missing information never counts as no SPEC), or `conflicting` when the
 * records disagree.
 */
export type Origin =
  | { readonly link: 'cut'; readonly cut: string }
  | { readonly link: 'no_spec' | 'unknown' | 'conflicting'; readonly cut: null };

export type AmendmentCounts = Readonly<
  Record<AmendmentPayload['subject'], Readonly<Record<AmendmentPayload['class'], number>>>
>;

/** A package cut's SPEC runs, role time, usage and coverage, each counted once per cut. */
export interface CutAnalysis {
  readonly cut: string;
  /**
   * SPEC runs: closed (a start with its end), open (a start without end), edges without time, and
   * edges that cannot be paired (an end without an open run, a start while one is open).
   */
  readonly runs: {
    readonly closed: number;
    readonly open: number;
    readonly untimedEdges: number;
    readonly unpairedEdges: number;
    readonly seconds: number;
  };
  /** Seconds of the cut's closed spans by `context.role`; spans without a role beside them. */
  readonly secondsByRole: Readonly<Record<string, number>>;
  readonly secondsWithoutRole: number;
  /** Every valued usage whose cut is this cut (its context or its attribution), once. */
  readonly usage: ValuationTotal;
  /** Amendments and late contract questions of the cut by class (`unknown` included). */
  readonly amendments: AmendmentCounts;
  /** Deliveries whose origin names this cut. */
  readonly deliveries: readonly string[];
  readonly coverage: {
    /** Gap events of the cut, by `dimension/reason`. */
    readonly gapEvents: Readonly<Record<string, number>>;
    /** The cut's role spans that started and did not end: their time is unknown. */
    readonly openSpans: number;
    /** The cut's span edges without time: they cannot be placed, their time is unknown. */
    readonly untimedSpanEdges: number;
    /** The cut's span edges that cannot be paired (an end without its start, a second start). */
    readonly unpairedSpanEdges: number;
    /**
     * At least one closed run; no open run, open span, edge without time or unpaired edge; no gap
     * event; no valuation gap.
     */
    readonly complete: boolean;
  };
}

export interface Coverage {
  /** Expected sources by adapter: whether the delivery has an event of it. */
  readonly sources: Readonly<Record<string, boolean>>;
  /** Gap events bound to the delivery, by `dimension/reason`. */
  readonly gapEvents: Readonly<Record<string, number>>;
  /**
   * Gap events that name only a session whose usage this delivery holds, by `dimension/reason`.
   * Their delivery is not guessed: they mark the delivery's coverage incomplete and stay unbound.
   */
  readonly sessionGapEvents: Readonly<Record<string, number>>;
  /** Per run (`context.run`, or the run the attribution gives): adapters seen and gap events. */
  readonly runs: Readonly<
    Record<
      string,
      { readonly adapters: readonly string[]; readonly gapEvents: Readonly<Record<string, number>> }
    >
  >;
  /**
   * The event ids of the gap events counted in `gapEvents` and `sessionGapEvents`, so a sum over
   * several deliveries counts a gap their sessions share once.
   */
  readonly gapEventIds: readonly string[];
  /** Every expected source present, no gap event of the delivery or its sessions, no valuation gap. */
  readonly complete: boolean;
}

export interface CostFigure {
  /** The deliveries the figure divides by. */
  readonly deliveries: number;
  readonly total: ValuationTotal;
  /** The total divided by the deliveries, rounded outward; `null` without a delivery. */
  readonly perDelivery: { readonly minNano: bigint | null; readonly maxNano: bigint | null } | null;
}

export interface Analysis {
  /** Commit ids in first-parent order, including landings without a registered delivery. */
  readonly mainLine: readonly string[];
  readonly deliveries: readonly DeliveryAnalysis[];
  /** Cost per checked delivery: checked deliveries with at least one valued cost. */
  readonly costPerCheckedDelivery: CostFigure;
  /** Full cost per successful delivery: every delivery's cost over the checked ones. */
  readonly fullCostPerSuccessfulDelivery: CostFigure;
  /** Usage that no delivery holds; never part of either figure. */
  readonly unattributed: ValuationTotal;
  /** Router attempts left out because per-response usage of the same run was valued. */
  readonly supersededAttempts: number;
  /** Usage events of an adapter whose granularity the analysis does not know. */
  readonly usageWithoutBasis: number;
  readonly refusedLines: number;
  /** Journal entries whose event repeats an earlier one (same id and content); read once. */
  readonly duplicateEvents: number;
  /** Event ids that name different content; every event of such an id is left out. */
  readonly conflictingEventIds: number;
  /**
   * Usage events of a model the price catalog does not list, by model: a named gap, never a guessed
   * price (the analysis is the one reader of the catalog).
   */
  readonly unlistedModels: Readonly<Record<string, number>>;
  /** The SPEC part, one entry per package cut any event names, in id order. */
  readonly cuts: readonly CutAnalysis[];
  /** Gap events that report a missing cut (`attribution/missing_cut`), by record count. */
  readonly missingCutRecords: number;
  /** Responses from sessions also marked in other projects that could not be assigned here (0 USD). */
  readonly undecidableSharedUsage?: number;
}

type Of<K extends ObserverEvent['kind']> = Extract<ObserverEvent, { kind: K }>;

const ROUTER = 'router-result';
const WORK = 'router-work-result';
// The router job record's probe calls: valued as attempts are, beside the job's own attempts.
const JOB_RECORD = 'router-job-record';
/** Adapters whose usage events each hold one router call: an attempt, or a profile probe's call. */
const ROUTER_CALLS: ReadonlySet<string> = new Set([ROUTER, WORK, JOB_RECORD]);
/** Adapters whose usage events each hold one model response. */
const PER_RESPONSE: ReadonlySet<string> = new Set([
  'claude-transcript',
  'codex-rollout',
  'antigravity-transcript',
]);
const PPM = 1_000_000n;
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
// The event ids of a router adapter: SHA-256 of adapter, record digest, kind and place. A job
// record's events take the digest of the job's result, which the result's outcome names.
const adapterEventId = (adapter: string, digest: string, kind: string, place: string) =>
  sha256([adapter, digest, kind, place].join('\n'));
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const EVENT_ID = /^[0-9a-f]{64}$/u;
// An adapter id: lowercase words joined by hyphens, as the adapters name themselves.
const ADAPTER_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;

interface AttributedUnit {
  readonly delivery?: string;
  readonly cut?: string;
  readonly role?: string;
  readonly run?: string;
}

function attributedUnits(attribution: UsageAttribution): ReadonlyMap<string, AttributedUnit> {
  if (typeof attribution !== 'object' || attribution === null)
    throw new TypeError('attribution must hold an attributed list');
  const items = readList(
    attribution.attributed,
    (item: unknown): item is UsageAttribution['attributed'][number] =>
      typeof item === 'object' && item !== null,
    'attribution.attributed',
  );
  const map = new Map<string, AttributedUnit>();
  const identifier = (value: unknown) =>
    value === undefined || (typeof value === 'string' && IDENTIFIER.test(value));
  for (const item of items) {
    if (
      typeof item !== 'object' ||
      item === null ||
      typeof item.eventId !== 'string' ||
      !EVENT_ID.test(item.eventId) ||
      typeof item.unit !== 'object' ||
      item.unit === null
    )
      throw new TypeError('an attributed item needs an event id and a unit');
    const { delivery, cut, role, run } = item.unit;
    if (!identifier(delivery) || !identifier(cut) || !identifier(role) || !identifier(run))
      throw new TypeError('an attributed delivery, cut, role and run must be identifiers');
    map.set(item.eventId, {
      ...(delivery === undefined ? {} : { delivery }),
      ...(cut === undefined ? {} : { cut }),
      ...(role === undefined ? {} : { role }),
      ...(run === undefined ? {} : { run }),
    });
  }
  return map;
}

interface RouterAttempt {
  readonly usage: Of<'usage'>;
  readonly partial?: boolean;
  /** Only attempts attached to a review outcome have a result digest. */
  readonly result?: string;
  readonly recordedUsd: number | null;
  /** The gap that says of this attempt that a cost is not recorded. */
  readonly costGap: string | undefined;
  readonly operation: 'review' | 'qa' | 'role' | 'work';
}
const costGapOf = (gap: ObserverEvent | undefined) =>
  gap?.kind === 'gap' && gap.payload.reason === 'missing_cost' ? gap.eventId : undefined;

// Two records that disagree about a result leave its role open.
function rolesByResult(events: readonly ObserverEvent[]) {
  const roles = new Map<string, string | null>();
  for (const event of events) {
    const { role } = event.context;
    if (event.kind !== 'review_outcome' || !role) continue;
    const { result } = event.payload;
    roles.set(
      result,
      (roles.get(result) ?? role) === role && roles.get(result) !== null ? role : null,
    );
  }
  return roles;
}

/** The adapters of the records that a review or a QA run leaves in the project's own stores. */
const STORED_OUTCOMES: ReadonlySet<string> = new Set(['review-verdict', 'role-result']);

// A stored record says that a paid job ran. As long as nobody has read the result it names, the
// cost of that job is open. A result that was read speaks for itself, also when it shows no call.
// This is worked out from the journal as it stands, so it ends once the result is read.
function openCosts(events: readonly ObserverEvent[]) {
  // By result, since two records of one result are one job.
  const open = new Map<string, { readonly delivery: string; readonly part: SharedPart }>();
  const read = new Set<string>();
  for (const event of events) {
    if (event.kind !== 'review_outcome') continue;
    const { adapter } = event.source;
    const { delivery } = event.context;
    const { operation, result } = event.payload;
    if (adapter === ROUTER) read.add(result);
    else if (STORED_OUTCOMES.has(adapter) && delivery && operation !== 'role')
      open.set(result, { delivery, part: operation });
  }
  for (const result of read) open.delete(result);
  return open.values();
}

// A job record holds at most this many probes; its probe calls take the places `probe-0` onward.
const MAXIMUM_PROBES = 64;
const routerProbeGateId = (digest: string) =>
  adapterEventId('router-probe-gate', digest, 'gap', 'probe-gate');

/**
 * The inferred probe-gate gaps a job record has replaced: for each result whose job record gave
 * events (under the result's digest), the gap `router-probe-gate` inferred for that result. Whether
 * the record or the result was collected first, the probe calls count once. An id counts only with
 * the adapter and kind it was computed for: a record's event must be the `router-job-record`
 * adapter's, and only a `router-probe-gate` gap is replaced, so no other event is ever dropped.
 */
export function supersededProbeGates(events: readonly ObserverEvent[]): ReadonlySet<string> {
  const byId = new Map(events.map((event) => [event.eventId, event]));
  const holds = (id: string, adapter: string, kind: ObserverEvent['kind']) => {
    const found = byId.get(id);
    return found !== undefined && found.source.adapter === adapter && found.kind === kind;
  };
  const superseded = new Set<string>();
  for (const outcome of events) {
    if (outcome.kind !== 'review_outcome' || outcome.source.adapter !== ROUTER) continue;
    const digest = outcome.payload.result;
    const gate = routerProbeGateId(digest);
    if (!holds(gate, 'router-probe-gate', 'gap')) continue;
    const recorded = Array.from({ length: MAXIMUM_PROBES }, (_, index) => `probe-${index}`).some(
      (place) =>
        (
          [
            ['usage', place],
            ['gap', `${place}-usage`],
            ['cost', `${place}-api-equivalent`],
            ['cost', `${place}-amount-paid`],
            ['gap', `${place}-cost`],
          ] as const
        ).some(([kind, at]) =>
          holds(adapterEventId(JOB_RECORD, digest, kind, at), JOB_RECORD, kind),
        ),
    );
    if (recorded) superseded.add(gate);
  }
  return superseded;
}

interface WorkWindow {
  readonly delivery: string;
  readonly run: string;
  readonly session: string | undefined;
  readonly start: string;
  readonly end: string;
}

function workWindows(events: readonly ObserverEvent[]): Map<string, WorkWindow> {
  const starts = new Map<string, Of<'time_span'>>();
  const ends = new Map<string, Of<'time_span'>>();
  for (const event of events) {
    const { run, delivery } = event.context;
    if (event.source.adapter !== WORK || !run || !delivery) continue;
    if (event.kind === 'time_span' && event.occurredAt !== null && event.payload.span === run)
      (event.payload.edge === 'start' ? starts : ends).set(run, event);
  }
  const windows = new Map<string, WorkWindow>();
  for (const [run, first] of starts) {
    const last = ends.get(run);
    const { delivery, session } = first.context;
    if (
      !last ||
      !delivery ||
      last.context.delivery !== delivery ||
      last.context.session !== session
    )
      continue;
    const start = instant(first.occurredAt!);
    const end = instant(last.occurredAt!);
    if (start <= end) windows.set(run, { run, delivery, session, start, end });
  }
  return windows;
}

// Collection can precede the landing or the job's end marker. Only the corresponding
// facts of this same job retire those gaps from the report. The journal is unchanged.
function resolvedWorkGaps(
  events: readonly ObserverEvent[],
  windows: ReadonlyMap<string, WorkWindow>,
): Set<string> {
  const resolved = resolvedVersions(events);
  const bound = new Set<string>();
  for (const event of events) {
    const { run, delivery } = event.context;
    if (event.source.adapter !== WORK || !run || !delivery) continue;
    if (
      event.kind === 'usage' ||
      (event.kind === 'gap' && event.payload.reason === 'missing_usage')
    )
      bound.add(run);
  }
  for (const event of events)
    if (
      event.source.adapter === WORK &&
      event.kind === 'gap' &&
      event.payload.dimension === 'attribution' &&
      event.payload.reason === 'missing_source' &&
      !event.context.delivery &&
      event.context.run &&
      bound.has(event.context.run)
    )
      resolved.add(event.eventId);
  for (const run of windows.keys()) resolved.add(adapterEventId(WORK, run, 'gap', 'turn'));
  return resolved;
}

// Git identifies the landing. The platform, not the committer clock, dates it.
function pullWindows(events: readonly ObserverEvent[], facts: readonly DeliveryFacts[]) {
  if (!facts.length) return [];
  const adapter = 'github-pull';
  const byId = new Map(
    events
      .filter((event) => event.source.adapter === adapter)
      .map((event) => [event.eventId, event]),
  );
  return facts.flatMap(({ delivery, merges }) => {
    if (merges.length !== 1) return [];
    const { pullRequest, commit } = merges[0]!;
    const digest = sha256(`${pullRequest}\n${commit}`);
    const span = `pr-${pullRequest}-opened`;
    const landing = byId.get(adapterEventId(adapter, digest, 'merge', 'landing'));
    if (
      landing?.kind !== 'merge' ||
      landing.context.delivery !== delivery ||
      landing.payload.delivery !== delivery ||
      landing.payload.commit !== commit ||
      !landing.occurredAt
    )
      return [];
    const edgeTime = (edge: 'start' | 'end') => {
      const item = byId.get(adapterEventId(adapter, digest, 'time_span', `${span}-${edge}`));
      if (
        item?.kind === 'time_span' &&
        item.context.delivery === delivery &&
        item.payload.span === span &&
        item.payload.phase === 'opened_to_merge' &&
        item.payload.edge === edge &&
        item.occurredAt
      )
        return instant(item.occurredAt);
    };
    const start = edgeTime('start');
    const end = edgeTime('end');
    return start && end && start < end && end === instant(landing.occurredAt)
      ? [{ delivery, start, end }]
      : [];
  });
}

// Coverage and figures must see the same records. In particular neither a conflicting operation
// nor a probe gap replaced by its job record can count as evidence in the report.
export function analysisEvents(
  journalLines: readonly string[],
  excludeAdapter?: string,
  singleUserFacts: readonly DeliveryFacts[] = [],
  readEntry?: EntryReader,
) {
  const read = readEvents(journalLines, undefined, excludeAdapter, readEntry);
  const replaced = supersededProbeGates(read.events);
  const completed = resolvedWorkflowGaps(read.events);
  const windows = workWindows(read.events);
  const resolved = resolvedWorkGaps(read.events, windows);
  const readSince = readLater(read.events);
  const byStream = new Map(
    [...new Set(read.events.map((event) => event.stream))].map((stream) => {
      const events = read.events.filter((event) => event.stream === stream);
      return [
        stream,
        architectWindows(
          events,
          (events.length === read.events.length ? windows : workWindows(events)).values(),
          pullWindows(events, singleUserFacts),
        ),
      ];
    }),
  );
  return {
    ...read,
    windows,
    architect: byStream,
    events: read.events
      .filter(
        (event) =>
          !replaced.has(event.eventId) &&
          !completed.has(event.eventId) &&
          !readSince.has(event.eventId) &&
          !(
            event.kind === 'gap' &&
            event.source.adapter === ARCHITECT_SOURCE &&
            byStream.get(event.stream)?.resolved.has(event.eventId)
          ) &&
          !(
            event.kind === 'gap' &&
            (event.source.adapter === WORK || event.source.adapter === ROUTER) &&
            resolved.has(event.eventId)
          ),
      )
      .concat([...byStream.values()].flatMap((item) => item.gaps)),
  };
}

// Git has already bound each work job. A conversation can identify the delivery
// even when the job has no usage, price or clock. If jobs name different
// deliveries, leave the choice to the individual response's window.
function workDeliveries(events: readonly ObserverEvent[]) {
  const deliveries = new Map<string, string | null>();
  for (const event of events) {
    const { delivery, session, run } = event.context;
    if (event.source.adapter !== WORK || !session || !run || !delivery) continue;
    if (
      event.kind !== 'usage' &&
      !(event.kind === 'gap' && event.payload.reason === 'missing_usage')
    )
      continue;
    const previous = deliveries.get(session);
    deliveries.set(session, previous === undefined || previous === delivery ? delivery : null);
  }
  return (event: ObserverEvent) => {
    if (event.kind !== 'usage' || !PER_RESPONSE.has(event.source.adapter)) return;
    const { session } = event.context;
    return session === undefined ? undefined : deliveries.get(session);
  };
}

// A closed job window reserves its responses even if its attempt is unpriced or
// missing. Only the remaining responses can belong to a priced job without a clock.
function workCoverage(
  windows: ReadonlyMap<string, WorkWindow>,
  attempts: ReadonlyMap<string, RouterAttempt>,
  values: ReadonlyMap<string, Valuation>,
) {
  const timed = new Map<string, WorkWindow[]>();
  for (const window of windows.values()) {
    if (!window.session) continue;
    const group = timed.get(window.session) ?? [];
    group.push(window);
    timed.set(window.session, group);
  }
  const untimed = new Set<string>();
  for (const attempt of attempts.values()) {
    const { delivery, run, session } = attempt.usage.context;
    if (attempt.operation !== 'work' || !delivery || !run || !session) continue;
    if (!windows.has(run) && values.get(run)?.status === 'valued') untimed.add(session);
  }
  return (response: Of<'usage'>) => {
    const { session } = response.context;
    if (!session) return false;
    const at = response.occurredAt && instant(response.occurredAt);
    let inside = false;
    for (const window of timed.get(session) ?? []) {
      if (!at || at < window.start || at > window.end) continue;
      inside = true;
      if (values.get(window.run)?.status === 'valued') return true;
    }
    return !inside && untimed.has(session);
  };
}

// Work has no review outcome. Its one attempt and recorded cost share the job pseudonym.
function workAttempt(
  usage: Of<'usage'>,
  run: string,
  byId: ReadonlyMap<string, ObserverEvent>,
): RouterAttempt {
  const cost = byId.get(adapterEventId(WORK, run, 'cost', 'attempt-0-api-equivalent'));
  const recordedUsd =
    cost?.kind === 'cost' &&
    cost.source.adapter === WORK &&
    cost.context.run === run &&
    cost.context.delivery === usage.context.delivery &&
    cost.payload.basis === 'api_equivalent'
      ? cost.payload.amountUsd
      : null;
  const costGap = costGapOf(byId.get(adapterEventId(WORK, run, 'gap', 'attempt-0-cost')));
  return { usage, recordedUsd, costGap, operation: 'work' };
}

// Router calls by their usage event id, paired with the recorded API-equivalent amount through the
// adapters' event ids: one review outcome per result names the result's digest, under which the
// result's attempts (`attempt-<n>`) and its job record's probe calls (`probe-<n>`) are found. A
// probe call whose job record names no result is valued from its usage alone.
function routerAttempts(events: readonly ObserverEvent[]): ReadonlyMap<string, RouterAttempt> {
  const byId = new Map(events.map((event) => [event.eventId, event]));
  const attempts = new Map<string, RouterAttempt>();
  for (const outcome of events) {
    if (outcome.kind === 'usage' && outcome.source.adapter === WORK && outcome.context.run) {
      attempts.set(outcome.eventId, workAttempt(outcome, outcome.context.run, byId));
      continue;
    }
    if (outcome.kind !== 'review_outcome' || outcome.source.adapter !== ROUTER) continue;
    const digest = outcome.payload.result;
    for (const [adapter, prefix] of [
      [ROUTER, 'attempt'],
      [JOB_RECORD, 'probe'],
    ] as const) {
      const id = (kind: string, place: string) => adapterEventId(adapter, digest, kind, place);
      for (let index = 0; ; index++) {
        const place = `${prefix}-${index}`;
        const usage = byId.get(id('usage', place));
        const cost = byId.get(id('cost', `${place}-api-equivalent`));
        const known = [
          id('gap', `${place}-usage`),
          id('cost', `${place}-amount-paid`),
          id('gap', `${place}-cost`),
        ].some((known) => byId.has(known));
        // Attempts are numbered without holes; a probe without a call (a remembered qualification)
        // leaves its place empty, so the probe places are scanned to the record's limit.
        if (usage === undefined && cost === undefined && !known) {
          if (prefix === 'attempt' || index >= MAXIMUM_PROBES - 1) break;
          continue;
        }
        if (usage?.kind !== 'usage') continue;
        attempts.set(usage.eventId, {
          usage,
          result: digest,
          partial:
            adapter === ROUTER &&
            usage.source.formatVersion === '3' &&
            byId.get(id('gap', `${place}-partial-cost`))?.kind === 'gap',
          recordedUsd:
            cost?.kind === 'cost' && cost.payload.basis === 'api_equivalent'
              ? cost.payload.amountUsd
              : null,
          costGap: costGapOf(byId.get(id('gap', `${place}-cost`))),
          operation: outcome.payload.operation,
        });
      }
    }
  }
  return attempts;
}

const divide = (amount: bigint | null, by: number, up: boolean) =>
  amount === null ? null : up ? (amount + BigInt(by) - 1n) / BigInt(by) : amount / BigInt(by);

function figure(totals: readonly Valuation[][], deliveries: number): CostFigure {
  const total = sumValuations(totals.flat());
  return {
    deliveries,
    total,
    perDelivery:
      deliveries === 0
        ? null
        : {
            minNano: divide(total.minNano, deliveries, false),
            maxNano: divide(total.maxNano, deliveries, true),
          },
  };
}

const shareOf = (part: bigint | null, whole: bigint | null): Share =>
  part === null || whole === null || whole === 0n ? null : Number((part * PPM) / whole);

// Manually reported spans have no session. Two roles or runs can use the same local span name.
function spanKey(event: Of<'time_span'>): string {
  const { context, payload } = event;
  if (timedSource(event))
    return JSON.stringify([
      event.source.adapter,
      event.stream,
      context.delivery,
      context.run,
      payload.phase,
      payload.span,
    ]);
  if (event.source.adapter !== OPERATION_SOURCE)
    return JSON.stringify([context.session ?? null, payload.span]);
  return JSON.stringify([
    OPERATION_SOURCE,
    context.delivery,
    context.cut,
    context.run,
    context.role,
    payload.phase,
    payload.waitReason,
    payload.span,
  ]);
}

export function closedSpans(events: readonly Of<'time_span'>[]) {
  const starts = new Map<string, Of<'time_span'>>();
  const closed: {
    readonly start: Of<'time_span'>;
    readonly end: string;
    readonly seconds: number;
  }[] = [];
  // A start while its span is open and an end without an open start cannot be paired: counted.
  let unpaired = 0;
  const ordered = events
    .filter((event) => event.occurredAt !== null)
    .toSorted((a, b) => Date.parse(a.occurredAt!) - Date.parse(b.occurredAt!));
  for (const event of ordered) {
    const key = spanKey(event);
    if (event.payload.edge === 'start') {
      if (starts.has(key)) unpaired += 1;
      else starts.set(key, event);
      continue;
    }
    const start = starts.get(key);
    if (start === undefined) {
      unpaired += 1;
      continue;
    }
    starts.delete(key);
    closed.push({
      start,
      end: event.occurredAt!,
      seconds: (Date.parse(event.occurredAt!) - Date.parse(start.occurredAt!)) / 1000,
    });
  }
  return { closed, open: [...starts.values()], unpaired };
}

// SPEC runs of one cut: by `context.run` (or none), in time order, each start opens a run and the
// next end of the same run closes it; an edge without time cannot be placed, and a start while a run
// is open or an end without an open run cannot be paired: both are counted.
function specRuns(events: readonly Of<'spec_run'>[]) {
  const untimedEdges = events.filter((event) => event.occurredAt === null).length;
  const byRun = new Map<string, Of<'spec_run'>[]>();
  for (const event of events) {
    if (event.occurredAt === null) continue;
    const key = event.context.run ?? '';
    let list = byRun.get(key);
    if (list === undefined) byRun.set(key, (list = []));
    list.push(event);
  }
  let closed = 0;
  let open = 0;
  let unpairedEdges = 0;
  let seconds = 0;
  for (const edges of byRun.values()) {
    let started: string | null = null;
    for (const edge of edges.toSorted(
      (a, b) => Date.parse(a.occurredAt!) - Date.parse(b.occurredAt!),
    )) {
      if (edge.payload.edge === 'start') {
        if (started === null) started = edge.occurredAt;
        else unpairedEdges += 1;
        continue;
      }
      if (started === null) {
        unpairedEdges += 1;
        continue;
      }
      closed += 1;
      seconds += (Date.parse(edge.occurredAt!) - Date.parse(started)) / 1000;
      started = null;
    }
    if (started !== null) open += 1;
  }
  return { closed, open, untimedEdges, unpairedEdges, seconds };
}

const SUBJECTS: readonly AmendmentPayload['subject'][] = ['amendment', 'late_question'];
const CLASSES: readonly AmendmentPayload['class'][] = ['avoidable', 'unavoidable', 'unknown'];

// The origin a delivery's `delivery_cut` events record; none is unknown, disagreement conflicting.
function originFromLinks(links: ReadonlySet<string> | undefined): Origin {
  if (links === undefined || links.size === 0) return { link: 'unknown', cut: null };
  if (links.size > 1) return { link: 'conflicting', cut: null };
  const [link] = [...links];
  return link === 'no_spec'
    ? { link: 'no_spec', cut: null }
    : { link: 'cut', cut: link!.slice('cut:'.length) };
}

// Every sum keyed by a value read from an event goes through a `Map` and becomes a record only at the
// end (own data properties): a key such as `constructor` or `toString` is a key like any other and
// never meets a member of `Object.prototype`.
function add(map: Map<string, number>, key: string, by: number): void {
  map.set(key, (map.get(key) ?? 0) + by);
}
const recordOf = <V>(map: ReadonlyMap<string, V>): Record<string, V> => Object.fromEntries(map);

function spansOf(
  { delivery, merges }: DeliveryFacts,
  all: readonly ObserverEvent[],
  activity: HookActivity | undefined,
) {
  // Tests that ran on after the landing decided nothing about it.
  const landing = merges.reduce((at, merge) => Math.max(at, Date.parse(merge.mergedAt)), -Infinity);
  const late = new Set(
    all.flatMap((event) =>
      event.kind === 'time_span' &&
      event.payload.phase === 'verification' &&
      event.payload.edge === 'start' &&
      event.occurredAt !== null &&
      merges.length > 0 &&
      Date.parse(event.occurredAt) > landing
        ? [event.payload.span]
        : [],
    ),
  );
  const own = all.filter((event) => event.kind !== 'time_span' || !late.has(event.payload.span));
  const events = own.filter((event): event is Of<'time_span'> => event.kind === 'time_span');
  const { closed, open } = closedSpans(events);
  const intervals = events.some(timedSource) ? privateTime(delivery, own).intervals : [];
  return {
    ...phaseTotals(closed, intervals, activity?.work.length ? turnSeconds(activity) : null),
    waitSecondsByReason: waitSeconds(closed, open, activity),
    open: open.length,
  };
}

// firstWork finds the next answer or turn after each opening. It may be in another window.
function windowActivity(events: readonly ObserverEvent[], facts: readonly DeliveryFacts[]) {
  const worked = new Map(firstWork(events));
  const dated = new Set<string>();
  const landings = new Map(
    facts
      .filter(({ merges }) => merges.length)
      .map(({ delivery, merges }) => [
        delivery,
        Math.max(...merges.map(({ mergedAt }) => Date.parse(mergedAt))),
      ]),
  );
  for (const event of events) {
    const { session, delivery } = event.context;
    if (!session || !event.occurredAt) continue;
    if (event.source.adapter !== WINDOW_SOURCE) {
      dated.add(session);
      continue;
    }
    if (event.kind !== 'time_span') continue;
    const { span, edge } = event.payload;
    const end = edge === 'end' ? Date.parse(event.occurredAt) : landings.get(delivery ?? '');
    const first = worked.get(span);
    if (first !== undefined && end !== undefined && first >= end) worked.delete(span);
  }
  // A session with only an undated gap may have worked in the window.
  const active = (event: ObserverEvent, session: string) =>
    event.source.adapter !== WINDOW_SOURCE ||
    event.kind !== 'time_span' ||
    !dated.has(session) ||
    worked.has(event.payload.span);
  return { worked, active };
}

/** The roles that a session calls inside its own work. */
const CALLED: ReadonlySet<string> = new Set(['advisor', 'helper']);

export interface UsageMeasurement {
  readonly delivery?: string;
  readonly role?: string;
  /** The part of the delivery's cost it counts in, `null` when it is none of them. */
  readonly part?: CostPart | null;
  /** The digest of the review result this call belongs to. */
  readonly result?: string;
  readonly valuation: Valuation | 'superseded';
  /**
   * The cost gap of a router attempt that says only that the amount paid is unknown. The attempt has
   * its tokens, a price and a recorded API equivalent, so nothing of its API equivalent is missing.
   */
  readonly unknownPayment?: string;
}

/**
 * Analyses a journal. Each usage event is valued once: per response for the client adapters, per
 * call for router results and the probe calls of router job records (from the recorded amount, see
 * `valueAttempt`), unless per-response
 * usage of the same run (`context.run`, or the run its attribution gives) supersedes the attempt;
 * such a response takes the attempt's operation as its part. A work turn keeps its one
 * valued attempt even if a rollout contains some of the same responses. A usage belongs to
 * the delivery its own context names or, for responses, the unique delivery of its bound
 * work conversation. Otherwise a session's window supplies the delivery where available.
 * Every other usage is unattributed and stays beside both cost figures.
 */
export function analyze(
  input: AnalysisInput,
  measurements?: Map<string, UsageMeasurement>,
  readEntry?: EntryReader,
  evidencedDeliveries?: Set<string>,
): Analysis {
  const given = readList(
    input.deliveries,
    (item: unknown): item is DeliveryFacts => checkFacts(item) === item,
    'deliveries',
  );
  if (new Set(given.map((item) => item.delivery)).size !== given.length)
    throw new TypeError('each delivery may appear once');
  const { events, windows, architect, refused, duplicates, conflicting } = analysisEvents(
    input.journalLines,
    undefined,
    input.singleUser === true ? given : [],
    readEntry,
  );
  const facts = withQueueDecisions(given, events);
  const units = new Map(attributedUnits(input.attribution));
  const history = observedHistory(
    copyHistory(input.history === undefined ? [] : input.history),
    events,
  );
  const { predicate, expectedSources } = input;
  if (
    typeof predicate !== 'object' ||
    predicate === null ||
    typeof predicate.id !== 'string' ||
    typeof predicate.judge !== 'function'
  )
    throw new TypeError('predicate must be a predicate plug-in');
  const sources = readList(
    expectedSources,
    (name: unknown): name is string => typeof name === 'string' && ADAPTER_ID.test(name),
    'expectedSources',
  );
  if (new Set(sources).size !== sources.length)
    throw new TypeError('expectedSources must list distinct adapter ids');
  const runOf = (event: ObserverEvent) => event.context.run ?? units.get(event.eventId)?.run;
  const workDelivery = workDeliveries(events);
  const ambiguous = new Set(
    readList(
      input.attribution.ambiguous ?? [],
      (id: unknown): id is string => typeof id === 'string' && EVENT_ID.test(id),
      'attribution.ambiguous',
    ),
  );
  // Marks say what a session worked for. What they leave open is nobody's architect either.
  const decided = new Map<string, string>();
  for (const { source, context, occurredAt } of events)
    if (source.adapter === WINDOW_SOURCE && context.session && !context.delivery && occurredAt) {
      const since = instant(occurredAt);
      const known = decided.get(context.session);
      if (known === undefined || since < known) decided.set(context.session, since);
    }
  for (const event of events) {
    if (event.kind !== 'usage' || !PER_RESPONSE.has(event.source.adapter) || !event.occurredAt)
      continue;
    const { session, delivery, run, role, cut } = event.context;
    if (
      !session ||
      delivery ||
      run ||
      (role && !CALLED.has(role)) ||
      cut ||
      units.has(event.eventId) ||
      ambiguous.has(event.eventId) ||
      workDelivery(event) !== undefined
    )
      continue;
    const since = decided.get(session);
    if (since !== undefined && since <= instant(event.occurredAt)) continue;
    const owner = architect.get(event.stream)?.delivery(session, event.occurredAt);
    if (owner) units.set(event.eventId, { delivery: owner, role: 'architect' });
  }
  const deliveryOf = (event: ObserverEvent) =>
    event.context.delivery ?? workDelivery(event) ?? units.get(event.eventId)?.delivery;
  const roleOf = (event: ObserverEvent) => event.context.role ?? units.get(event.eventId)?.role;
  const attempts = routerAttempts(events);
  // The stored record of a review or a QA plan names the role that its result does not.
  const resultRoles = rolesByResult(events);
  for (const { result, usage } of attempts.values()) {
    const role = result === undefined ? undefined : resultRoles.get(result);
    if (role) units.set(usage.eventId, { ...units.get(usage.eventId), role });
  }
  const workValues = new Map<string, Valuation>();
  // The operation of each run's router attempts, so a response that supersedes them keeps its part.
  const operations = new Map<string, Set<RouterAttempt['operation']>>();
  for (const attempt of attempts.values()) {
    const run = runOf(attempt.usage);
    if (run === undefined) continue;
    if (attempt.operation === 'work')
      workValues.set(
        run,
        valueAttempt(input.catalog, {
          usage: attempt.usage.payload,
          recordedUsd: attempt.recordedUsd,
        }),
      );
    let set = operations.get(run);
    if (set === undefined) operations.set(run, (set = new Set()));
    set.add(attempt.operation);
  }
  const coveredByWork = workCoverage(windows, attempts, workValues);
  const partOf = (operation: RouterAttempt['operation'] | undefined): SharedPart | null =>
    operation === 'review' ? 'review' : operation === 'qa' ? 'qa' : null;
  const runsWithResponses = new Set(
    events.flatMap((event) => {
      const run = runOf(event);
      return event.kind === 'usage' && PER_RESPONSE.has(event.source.adapter) && run !== undefined
        ? [run]
        : [];
    }),
  );
  const valuedBy = new Map<string, { valuation: Valuation; part: CostPart | null }[]>();
  const valuedByCut = new Map<string, Valuation[]>();
  const cutOf = (event: ObserverEvent) => event.context.cut ?? units.get(event.eventId)?.cut;
  const sessionsBy = new Map<string, Set<string>>();
  const unattributed: Valuation[] = [];
  const excludedShared = new Set<string>();
  let storedUndecidable = 0;
  let superseded = 0;
  let withoutBasis = 0;
  for (const event of events) {
    if (event.kind !== 'usage') continue;
    const run = runOf(event);
    const work = run === undefined ? undefined : workValues.get(run);
    const attempt = attempts.get(event.eventId);
    let valuation: Valuation;
    let part: CostPart | null = null;
    if (PER_RESPONSE.has(event.source.adapter)) {
      if (coveredByWork(event)) {
        measurements?.set(event.eventId, {
          delivery: deliveryOf(event),
          role: roleOf(event),
          valuation: 'superseded',
        });
        continue;
      }
      valuation = valueResponse(input.catalog, event.payload);
      const known = run === undefined ? undefined : operations.get(run);
      // Whoever a session calls works for its part of the change.
      const caller = units.get(event.eventId)?.role;
      const role = CALLED.has(event.context.role ?? '') ? caller : (event.context.role ?? caller);
      if (known !== undefined && known.size === 1) part = partOf([...known][0]);
      if (!part && (!known || (known.size === 1 && known.has('work')))) {
        if (role === 'architect') part = 'architect';
        else if (
          role === 'author' ||
          role === 'implementer' ||
          workDelivery(event) ||
          // Whatever else a session calls itself, its window says that it worked on the change.
          units.get(event.eventId)?.delivery
        )
          part = 'worker';
      }
    } else if (event.source.adapter === WORK && work !== undefined) {
      valuation = work;
      part = 'worker';
    } else if (ROUTER_CALLS.has(event.source.adapter)) {
      if (run !== undefined && runsWithResponses.has(run)) {
        measurements?.set(event.eventId, {
          delivery: deliveryOf(event),
          role: roleOf(event),
          result: attempt?.result,
          valuation: 'superseded',
        });
        superseded += 1;
        continue;
      }
      valuation = valueAttempt(input.catalog, {
        usage: event.payload,
        recordedUsd: attempt?.recordedUsd ?? null,
        costCoverage: attempt?.partial ? 'partial' : 'whole',
      });
      part = partOf(attempt?.operation);
    } else {
      withoutBasis += 1;
      continue;
    }
    const cut = cutOf(event);
    const delivery = deliveryOf(event);
    if (delivery === undefined && cut === undefined && event.context.session !== undefined) {
      const scope = input.sharedSessions?.get(event.context.session);
      if (scope !== undefined) {
        excludedShared.add(event.eventId);
        if (classifySharedTime(event.occurredAt, scope) !== 'foreign') storedUndecidable += 1;
        continue;
      }
    }
    if (cut !== undefined) {
      let cutList = valuedByCut.get(cut);
      if (cutList === undefined) valuedByCut.set(cut, (cutList = []));
      cutList.push(valuation);
    }
    measurements?.set(event.eventId, {
      delivery,
      role: roleOf(event),
      part,
      result: attempt?.result,
      valuation,
      ...(attempt?.costGap !== undefined &&
        attempt.recordedUsd !== null &&
        valuation.status === 'valued' &&
        valuation.method !== 'lower' && { unknownPayment: attempt.costGap }),
    });
    if (delivery === undefined) {
      unattributed.push(valuation);
      continue;
    }
    let deliveryList = valuedBy.get(delivery);
    if (deliveryList === undefined) valuedBy.set(delivery, (deliveryList = []));
    deliveryList.push({ valuation, part });
  }
  const { worked, active } = windowActivity(events, facts);
  const ownByDelivery = new Map<string, ObserverEvent[]>();
  const heldByDelivery = new Map<string, ObserverEvent[]>();
  const sessionGapsBySession = new Map<string, Of<'gap'>[]>();
  const originLinksByDelivery = new Map<string, Set<string>>();
  for (const event of events) {
    const ownId = event.context.delivery;
    if (
      evidencedDeliveries !== undefined &&
      ownId !== undefined &&
      (event.kind === 'verification_outcome' ||
        event.kind === 'review_outcome' ||
        event.kind === 'gate_decision')
    )
      evidencedDeliveries.add(ownId);
    const session = event.context.session;
    const inWindow = session === undefined || active(event, session);
    // A hook records an actual visit, including idle time after Stop. Keep its
    // edges for elapsed time without treating an idle visit as work or usage.
    const visit = event.source.adapter === WINDOW_SOURCE && event.context.client === 'claude-code';
    if (ownId !== undefined && (inWindow || visit)) {
      let ownList = ownByDelivery.get(ownId);
      if (ownList === undefined) ownByDelivery.set(ownId, (ownList = []));
      ownList.push(event);
    }
    const delivery = deliveryOf(event);
    if (delivery !== undefined) {
      let heldList = heldByDelivery.get(delivery);
      if (heldList === undefined) heldByDelivery.set(delivery, (heldList = []));
      heldList.push(event);
      if (event.context.session !== undefined && inWindow) {
        let sessionSet = sessionsBy.get(delivery);
        if (sessionSet === undefined) sessionsBy.set(delivery, (sessionSet = new Set()));
        sessionSet.add(event.context.session);
      }
    }
    if (
      event.kind === 'gap' &&
      event.context.delivery === undefined &&
      event.context.session !== undefined
    ) {
      let gaps = sessionGapsBySession.get(event.context.session);
      if (gaps === undefined) sessionGapsBySession.set(event.context.session, (gaps = []));
      gaps.push(event);
    }
    if (event.kind === 'delivery_cut') {
      let links = originLinksByDelivery.get(event.payload.delivery);
      if (links === undefined)
        originLinksByDelivery.set(event.payload.delivery, (links = new Set()));
      links.add(event.payload.link === 'cut' ? `cut:${event.payload.cut}` : 'no_spec');
    }
  }
  // An operation can be the only evidence of a delivery stopped before any usage or merge.
  const known = new Set(facts.map((item) => item.delivery));
  const observed = new Set(valuedBy.keys());
  for (const event of events)
    if (event.source.adapter === OPERATION_SOURCE && event.kind !== 'gap' && event.context.delivery)
      observed.add(event.context.delivery);
  const allFacts: DeliveryFacts[] = [
    ...facts,
    ...[...observed]
      .filter((delivery) => !known.has(delivery))
      .sort()
      .map((delivery) => ({ delivery, merges: [] })),
  ];
  for (const { delivery, part } of openCosts(events)) {
    const valuation = { status: 'gap', reason: 'missing_usage' } as const;
    let deliveryList = valuedBy.get(delivery);
    if (deliveryList === undefined) valuedBy.set(delivery, (deliveryList = []));
    deliveryList.push({ valuation, part });
  }
  const gapKey = (event: Of<'gap'>) => `${event.payload.dimension}/${event.payload.reason}`;
  const hooks = hookActivity(events);
  const historyIndex = indexHistory(history);
  const scopedPredicate =
    predicate === defaultPredicate || predicate === mergedWithRouterApprovalPredicate;
  const analyses = allFacts.map((delivery): DeliveryAnalysis => {
    const id = delivery.delivery;
    const own = ownByDelivery.get(id) ?? [];
    const held = heldByDelivery.get(id) ?? [];
    const valued = valuedBy.get(id) ?? [];
    const cost = sumValuations(valued.map((item) => item.valuation));
    const costByPart = Object.fromEntries(
      COST_PARTS.map((part) => [
        part,
        part === 'verification' || part === 'gate'
          ? null
          : sumValuations(
              valued.filter((item) => item.part === part).map((item) => item.valuation),
            ),
      ]),
    ) as Record<CostPart, ValuationTotal | null>;
    const spans = spansOf(delivery, own, hooks.get(id));
    const interventions = own.filter(
      (event): event is Of<'intervention'> => event.kind === 'intervention',
    );
    const counts = new Map<string, number>();
    for (const event of interventions) add(counts, event.payload.class, event.payload.count);
    const gapEvents = new Map<string, number>();
    const gapEventIds: string[] = [];
    for (const event of own)
      if (event.kind === 'gap') {
        add(gapEvents, gapKey(event), event.payload.records);
        gapEventIds.push(event.eventId);
      }
    // Gaps of the delivery's sessions that name no delivery: not given to it, but they mark it.
    const sessions = sessionsBy.get(id);
    const sessionGapEvents = new Map<string, number>();
    if (sessions !== undefined)
      for (const session of sessions)
        for (const event of sessionGapsBySession.get(session) ?? []) {
          add(sessionGapEvents, gapKey(event), event.payload.records);
          gapEventIds.push(event.eventId);
        }
    const runs = new Map<string, { adapters: string[]; gapEvents: Map<string, number> }>();
    for (const event of held) {
      const run = runOf(event);
      if (run === undefined) continue;
      let entry = runs.get(run);
      if (entry === undefined) runs.set(run, (entry = { adapters: [], gapEvents: new Map() }));
      if (!entry.adapters.includes(event.source.adapter)) entry.adapters.push(event.source.adapter);
      if (event.kind === 'gap') add(entry.gapEvents, gapKey(event), event.payload.records);
    }
    const adapters = new Set(held.map((event) => event.source.adapter));
    if (hooks.get(id)?.hooked) adapters.add('claude-hook');
    const present = Object.fromEntries(sources.map((name) => [name, adapters.has(name)]));
    const valuationGaps = Object.values(cost.gaps).reduce((sum, value) => sum + value, 0);
    return {
      delivery: id,
      processFacts: {
        ...gitFacts(delivery, own, history, worked, historyIndex),
        roles: roleRuns(
          held,
          (event) => units.get(event.eventId)?.role,
          (event) => attempts.get(event.eventId)?.result,
        ),
      },
      judgement: predicate.judge(delivery, scopedPredicate ? own : events),
      cost,
      costByPart,
      costShares: Object.fromEntries(
        COST_PARTS.map((part) => [part, shareOf(costByPart[part]?.maxNano ?? null, cost.maxNano)]),
      ) as Record<CostPart, Share>,
      secondsByPhase: spans.secondsByPhase,
      turnSecondsByRole: turnSecondsByRole(hooks.get(id)),
      waitSecondsByReason: recordOf(spans.waitSecondsByReason) as Partial<
        Record<WaitReason, number>
      >,
      timeShares: spans.timeShares,
      openSpans: spans.open,
      interventions:
        interventions.length === 0 ||
        [...counts.values()].some((count) => !Number.isSafeInteger(count))
          ? null
          : (recordOf(counts) as Partial<Record<InterventionClass, number>>),
      origin: originFromLinks(originLinksByDelivery.get(id)),
      coverage: {
        sources: present,
        gapEvents: recordOf(gapEvents),
        sessionGapEvents: recordOf(sessionGapEvents),
        runs: Object.fromEntries(
          [...runs].map(([run, entry]) => [
            run,
            { adapters: entry.adapters.toSorted(), gapEvents: recordOf(entry.gapEvents) },
          ]),
        ),
        gapEventIds: gapEventIds.sort(),
        complete:
          Object.values(present).every(Boolean) &&
          gapEvents.size === 0 &&
          sessionGapEvents.size === 0 &&
          valuationGaps === 0,
      },
    };
  });
  const cuts = analyzeCuts(events, valuedByCut, analyses, gapKey);
  const unlistedModels = new Map<string, number>();
  for (const event of events)
    if (
      event.kind === 'usage' &&
      !excludedShared.has(event.eventId) &&
      priceEntry(input.catalog, event.payload.model) === null
    )
      add(unlistedModels, event.payload.model, 1);
  const missingCutRecords = events.reduce(
    (sum, event) =>
      event.kind === 'gap' && event.payload.reason === 'missing_cut'
        ? sum + event.payload.records
        : sum,
    0,
  );
  const checked = analyses.filter((item) => item.judgement.checked);
  const checkedWithCost = checked.filter((item) => item.cost.valued > 0);
  const valuationsOf = (items: readonly DeliveryAnalysis[]) =>
    items.map((item) => (valuedBy.get(item.delivery) ?? []).map((entry) => entry.valuation));
  const undecidableSharedUsage = storedUndecidable + (input.undecidableSharedUsage ?? 0);
  return {
    mainLine: history.map((revision) => revision.commit),
    deliveries: analyses,
    costPerCheckedDelivery: figure(valuationsOf(checkedWithCost), checkedWithCost.length),
    fullCostPerSuccessfulDelivery: figure(valuationsOf(analyses), checked.length),
    unattributed: sumValuations(unattributed),
    supersededAttempts: superseded,
    usageWithoutBasis: withoutBasis,
    refusedLines: refused,
    duplicateEvents: duplicates,
    conflictingEventIds: conflicting,
    cuts,
    missingCutRecords,
    unlistedModels: recordOf(unlistedModels),
    ...(undecidableSharedUsage > 0 ? { undecidableSharedUsage } : {}),
  };
}

// The SPEC part: every cut any event names (its own context, a SPEC run, a delivery's origin, an
// amendment, a valued usage), with its runs, role time, usage, amendments and coverage.
function analyzeCuts(
  events: readonly ObserverEvent[],
  valuedByCut: ReadonlyMap<string, readonly Valuation[]>,
  deliveries: readonly DeliveryAnalysis[],
  gapKey: (event: Of<'gap'>) => string,
): CutAnalysis[] {
  const named = new Set<string>(valuedByCut.keys());
  const specRunsByCut = new Map<string, Of<'spec_run'>[]>();
  const spansByCut = new Map<string, Of<'time_span'>[]>();
  const amendmentsByCut = new Map<string, Of<'amendment'>[]>();
  const gapsByCut = new Map<string, Of<'gap'>[]>();
  const deliveriesByCut = new Map<string, string[]>();
  const push = <T>(map: Map<string, T[]>, key: string, item: T) => {
    let list = map.get(key);
    if (list === undefined) map.set(key, (list = []));
    list.push(item);
  };
  for (const event of events) {
    if (event.context.cut !== undefined) {
      named.add(event.context.cut);
      if (event.kind === 'time_span') push(spansByCut, event.context.cut, event);
      if (event.kind === 'gap') push(gapsByCut, event.context.cut, event);
    }
    if (event.kind === 'spec_run') {
      named.add(event.payload.cut);
      push(specRunsByCut, event.payload.cut, event);
    }
    if (event.kind === 'amendment') {
      named.add(event.payload.cut);
      push(amendmentsByCut, event.payload.cut, event);
    }
    if (event.kind === 'delivery_cut' && event.payload.link === 'cut') named.add(event.payload.cut);
  }
  for (const item of deliveries)
    if (item.origin.link === 'cut') push(deliveriesByCut, item.origin.cut, item.delivery);
  return [...named].sort().map((cut): CutAnalysis => {
    const runs = specRuns(specRunsByCut.get(cut) ?? []);
    const cutSpans = spansByCut.get(cut) ?? [];
    const spans = closedSpans(cutSpans);
    const untimedSpanEdges = cutSpans.filter((event) => event.occurredAt === null).length;
    const secondsByRole = new Map<string, number>();
    let secondsWithoutRole = 0;
    for (const span of spans.closed) {
      const role = span.start.context.role;
      if (role === undefined) secondsWithoutRole += span.seconds;
      else add(secondsByRole, role, span.seconds);
    }
    const amendments = Object.fromEntries(
      SUBJECTS.map((subject) => [subject, Object.fromEntries(CLASSES.map((name) => [name, 0]))]),
    ) as Record<AmendmentPayload['subject'], Record<AmendmentPayload['class'], number>>;
    for (const event of amendmentsByCut.get(cut) ?? [])
      amendments[event.payload.subject][event.payload.class] += 1;
    const gapEvents = new Map<string, number>();
    for (const event of gapsByCut.get(cut) ?? [])
      add(gapEvents, gapKey(event), event.payload.records);
    const usage = sumValuations([...(valuedByCut.get(cut) ?? [])]);
    const valuationGaps = Object.values(usage.gaps).reduce((sum, value) => sum + value, 0);
    return {
      cut,
      runs,
      secondsByRole: recordOf(secondsByRole),
      secondsWithoutRole,
      usage,
      amendments,
      deliveries: deliveriesByCut.get(cut) ?? [],
      coverage: {
        gapEvents: recordOf(gapEvents),
        openSpans: spans.open.length,
        untimedSpanEdges,
        unpairedSpanEdges: spans.unpaired,
        complete:
          runs.closed > 0 &&
          runs.unpairedEdges === 0 &&
          spans.unpaired === 0 &&
          spans.open.length === 0 &&
          untimedSpanEdges === 0 &&
          runs.open === 0 &&
          runs.untimedEdges === 0 &&
          gapEvents.size === 0 &&
          valuationGaps === 0,
      },
    };
  });
}
