// The observation report (REQ-OBS-003, REQ-OBS-011, REQ-OBS-012, REQ-SPEC-013): an English
// document with fixed identifiers for every section, state and gap (record 0014 decision 11; a
// display per locale is a later layer), built from one stream's analysis. Every amount carries its
// method, the count of valued usages and its gaps; an unknown amount is `null`, never zero. The
// report holds identifiers and counts only: no path, no client session id, no free text.
import { createHash } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ObservationSettings } from '@temrax/core/observation';
import {
  formatUsd,
  priceEntry,
  type PriceCatalog,
  type ValuationGap,
  type ValuationTotal,
} from '@temrax/pricing';
import {
  ObserverEventRefusal,
  type TimingReport,
  validateTiming,
  readJournalEntry,
  type ObservationStream,
  type ObserverEvent,
} from '@temrax/schema/observer-event';
import type { EntryReader } from './journal.ts';
import type {
  Analysis,
  CostFigure,
  CutAnalysis,
  DeliveryAnalysis,
  SharedPart,
  CostPart,
} from './analysis.ts';
import { gateComparisons, type GateAgreement } from './gate-comparison.ts';
import { analysisEvents } from './analysis.ts';
import type { OutcomeLevel } from './deliveries.ts';
import type { OutcomeProof } from './outcome-proof.ts';
import { OPERATION_SOURCE } from './operation.ts';
import { processView, type ProcessView } from './process-view.ts';
import { comparisonMarkdown, processMarkdown, timingMarkdown } from './process-markdown.ts';
import { compareProcesses, type ProcessComparisons } from './process-comparisons.ts';
import { processEvents } from './process-events.ts';
import type { CollectStatus } from './collector.ts';
import { namespaceFolder, streamLayout } from './layout.ts';
import { COST_PARTS, readJournalLines, readReportInput } from './report-input.ts';
import { isText, readList } from './read-list.ts';
import { privateTime, timingReport } from './timing.ts';

export const REPORT_FORMAT = 'temrax-observation-report/4';
const PROCESS_FORMAT = 'temrax-observation-report/3';
const PREVIOUS_FORMAT = 'temrax-observation-report/2';

/** What the entry layer observed in the run that wrote the report: counts only. */
export interface RunFacts {
  /** The collector's status, or `not_run` when the report was built without collecting. */
  readonly collect: CollectStatus | 'not_run';
  /**
   * Source files by adapter: read through the adapter, or refused before it (link, bound); and the
   * lines outside a structure reading with the member names that put them there, never values.
   */
  readonly sources: readonly {
    readonly adapter: string;
    readonly read: number;
    readonly refused: number;
    /** Lines a structure reading judged, and of these the lines outside it. */
    readonly lines: number;
    readonly outside: number;
    /** Sorted and unique; a name of another form than the reading's is `(other)`. */
    readonly outsideMembers: readonly string[];
  }[];
  /** Inbox records refused because their id names other content: the older reading was kept. */
  readonly olderReadingKept: number;
  /** Client sessions placed in a worktree of the repository, and those that were not. */
  readonly sessions: { readonly placed: number; readonly unplaced: number };
  /** Merges on the main line: deliveries, and merges whose subject names no delivery. */
  readonly merges: {
    readonly delivered: number;
    readonly unregistered: number;
  };
  /** Router results whose reviewed commit binds to no delivery yet: not journaled, not valued. */
  readonly routerResultsAwaitingBinding: number;
}

export type AmountState = 'known' | 'partial' | 'unknown';

/** An amount with its coverage: how many usages carry an amount, and every gap beside it. */
export interface AmountView {
  /** `known`: valued without gap; `partial`: valued with gaps beside it; `unknown`: nothing valued. */
  readonly state: AmountState;
  readonly method: ValuationTotal['method'];
  /** Decimal USD with nine places; `null` when unknown or only an upper bound exists. */
  readonly minUsd: string | null;
  /** Decimal USD with nine places; `null` when unknown. */
  readonly maxUsd: string | null;
  readonly valued: number;
  /** Valuation gaps by reason, only those that occurred. */
  readonly gaps: Readonly<Partial<Record<ValuationGap, number>>>;
  /** Attempt bounds that may price responses below a threshold at the higher tier. */
  readonly longContextPossible: number;
}

/**
 * The coverage of the deliveries a figure sums: how many are complete, how many have no valued cost
 * (their cost is unknown, not zero), and their gap events, each gap event counted once.
 */
export interface FigureCoverage {
  readonly complete: number;
  readonly incomplete: number;
  readonly costUnknown: number;
  /** Gap events of those deliveries and of their sessions, by `dimension/reason`. */
  readonly gapEvents: Readonly<Record<string, number>>;
}

export interface FigureView {
  /**
   * `unknown` when the figure has no delivery to divide by or nothing was valued; `partial` when a
   * valuation gap or an incomplete delivery stands beside it; `known` otherwise.
   */
  readonly state: AmountState;
  readonly deliveries: number;
  readonly perDelivery: { readonly minUsd: string | null; readonly maxUsd: string | null } | null;
  readonly total: AmountView;
  readonly coverage: FigureCoverage;
}

/** Usage no delivery holds, with the gap events that name no delivery beside it. */
export interface UnattributedView extends AmountView {
  readonly gapEvents: Readonly<Record<string, number>>;
}

export interface DeliveryView {
  readonly process: ProcessView;
  readonly gateAgreement: GateAgreement;
  readonly delivery: string;
  readonly state: 'checked' | 'not_checked';
  readonly reasons: readonly string[];
  readonly origin: DeliveryAnalysis['origin'];
  readonly cost: AmountView;
  readonly costByPart: Readonly<Record<CostPart, AmountView | null>>;
  /** Shares in parts per million of the upper amount; `null` when unknown. */
  readonly costShares: DeliveryAnalysis['costShares'];
  readonly time: {
    readonly secondsByPhase: DeliveryAnalysis['secondsByPhase'];
    readonly waitSecondsByReason: DeliveryAnalysis['waitSecondsByReason'];
    readonly openSpans: number;
    readonly timeShares: DeliveryAnalysis['timeShares'];
  };
  /** `unknown` when no source recorded an intervention for the delivery. */
  readonly interventions:
    | { readonly state: 'unknown' }
    | {
        readonly state: 'recorded';
        readonly byClass: NonNullable<DeliveryAnalysis['interventions']>;
      };
  readonly coverage: {
    readonly complete: boolean;
    readonly sources: DeliveryAnalysis['coverage']['sources'];
    /** Which operations were reported, independent of how many the procedure called for. */
    readonly operations: readonly string[];
    readonly gapEvents: DeliveryAnalysis['coverage']['gapEvents'];
    readonly sessionGapEvents: DeliveryAnalysis['coverage']['sessionGapEvents'];
    /** Coverage per run; a run is named by a digest of its id, never by the id itself. */
    readonly runs: readonly {
      readonly run: string;
      readonly adapters: readonly string[];
      readonly gapEvents: Readonly<Record<string, number>>;
    }[];
  };
}

export interface CutView {
  readonly cut: string;
  readonly runs: CutAnalysis['runs'];
  readonly secondsByRole: CutAnalysis['secondsByRole'];
  readonly secondsWithoutRole: number;
  readonly usage: AmountView;
  readonly amendments: CutAnalysis['amendments'];
  readonly deliveries: readonly string[];
  readonly coverage: CutAnalysis['coverage'];
}

/** A named gap: a fixed id, the records it covers, and the adapter or reason where one applies. */
export interface GapView {
  readonly id: GapId;
  readonly records: number;
  readonly adapter?: string;
  readonly key?: string;
}

export type GapId =
  | 'journal_lines_refused'
  | 'conflicting_event_ids'
  | 'other_stream_entries'
  | 'source_gap'
  | 'probe_gate_cost'
  | 'valuation_gap'
  | 'model_not_in_catalog'
  | 'unattributed_usage'
  | 'usage_without_basis'
  | 'time_not_recorded'
  | 'cost_not_recorded'
  | 'interventions_not_recorded'
  | 'origin_unknown'
  | 'missing_cut'
  | 'router_results_awaiting_binding'
  | 'sessions_unplaced'
  | 'merges_unregistered'
  | 'source_refused'
  | 'shared_session_usage_undecidable';

export interface ObservationReport {
  readonly timing: TimingReport;
  readonly format: typeof REPORT_FORMAT;
  readonly stream: ObservationStream;
  readonly observedAt: string;
  readonly journal: {
    /** Lines of the stream's journal that the report read. */
    readonly lines: number;
    readonly refusedLines: number;
    readonly duplicateEvents: number;
    readonly conflictingEventIds: number;
    /** Entries of another stream: excluded from this report, counted (REQ-OBS-012). */
    readonly otherStreamEntries: number;
  };
  readonly run: RunFacts | null;
  readonly figures: {
    readonly costPerCheckedDelivery: FigureView;
    readonly fullCostPerSuccessfulDelivery: FigureView;
    readonly unattributed: UnattributedView;
    readonly supersededAttempts: number;
    /** Responses from sessions also marked in other projects that could not be assigned here. */
    readonly undecidableSharedUsage?: number;
  };
  readonly deliveries: readonly DeliveryView[];
  readonly processComparisons: ProcessComparisons;
  readonly spec: {
    readonly cuts: readonly CutView[];
    /** Deliveries by origin: a cut, no SPEC, unknown or conflicting records. */
    readonly origins: Readonly<Record<DeliveryAnalysis['origin']['link'], number>>;
  };
  readonly gaps: readonly GapView[];
}

type PreviousDelivery = Omit<DeliveryView, 'costByPart' | 'costShares'> & {
  readonly costByPart: Pick<DeliveryView['costByPart'], SharedPart>;
  readonly costShares: Pick<DeliveryView['costShares'], SharedPart>;
};
export interface ObservationReportV3 extends Omit<
  ObservationReport,
  'format' | 'deliveries' | 'timing'
> {
  readonly format: typeof PROCESS_FORMAT;
  readonly deliveries: readonly PreviousDelivery[];
}

function previousParts<T>({ review, qa, verification, gate }: Record<SharedPart, T>) {
  return { review, qa, verification, gate };
}

export function reportVersion3(report: ObservationReport): ObservationReportV3 {
  const { timing: _timing, ...previous } = report;
  return {
    ...previous,
    format: PROCESS_FORMAT,
    gaps: report.gaps.filter((gap) => gap.id !== 'unattributed_usage'),
    deliveries: report.deliveries.map((item) => ({
      ...item,
      costByPart: previousParts(item.costByPart),
      costShares: previousParts(item.costShares),
    })),
  };
}

export interface ObservationReportV2 extends Omit<
  ObservationReportV3,
  'format' | 'deliveries' | 'processComparisons'
> {
  readonly format: typeof PREVIOUS_FORMAT;
  readonly deliveries: readonly Omit<PreviousDelivery, 'process'>[];
}

export function reportVersion2(report: ObservationReport): ObservationReportV2 {
  const { processComparisons: _comparisons, ...previous } = reportVersion3(report);
  return {
    ...previous,
    format: PREVIOUS_FORMAT,
    deliveries: previous.deliveries.map(({ process: _process, ...delivery }) => delivery),
  };
}

type Report = ObservationReport | ObservationReportV3 | ObservationReportV2;

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u;
const PARTS: readonly SharedPart[] = ['review', 'qa', 'verification', 'gate'];
const usd = (nano: bigint | null) => (nano === null ? null : formatUsd(nano));

/**
 * The lines of one stream: every line the journal reader accepts whose event belongs to another
 * stream is left out and counted, so an evaluation run never reaches the operational report
 * (REQ-OBS-012). A refused line is kept for the analysis, which counts it.
 */
export function selectStream(
  journalLines: readonly string[],
  stream: ObservationStream,
  readEntry: EntryReader = readJournalEntry,
): { readonly lines: readonly string[]; readonly otherStream: number } {
  if (stream !== 'operational' && stream !== 'evaluation')
    throw new TypeError('stream must be operational or evaluation');
  const lines: string[] = [];
  let otherStream = 0;
  for (const line of readJournalLines(journalLines, 'journalLines')) {
    let event: ObserverEvent;
    try {
      event = readEntry(line).event;
    } catch (error) {
      if (!(error instanceof ObserverEventRefusal)) throw error;
      lines.push(line);
      continue;
    }
    if (event.stream === stream) lines.push(line);
    else otherStream += 1;
  }
  return { lines, otherStream };
}

function amountOf(total: ValuationTotal): AmountView {
  const gaps = Object.fromEntries(
    Object.entries(total.gaps).filter(([, count]) => count > 0),
  ) as Partial<Record<ValuationGap, number>>;
  return {
    state: total.valued === 0 ? 'unknown' : Object.keys(gaps).length > 0 ? 'partial' : 'known',
    method: total.method,
    minUsd: usd(total.minNano),
    maxUsd: usd(total.maxNano),
    valued: total.valued,
    gaps,
    longContextPossible: total.longContextPossible,
  };
}

// Sums keyed by values read from events go through a `Map`, never through an object's members.
const addCount = (into: Map<string, number>, key: string, by: number) =>
  into.set(key, (into.get(key) ?? 0) + by);
const gapKeyOf = (gap: Extract<ObserverEvent, { kind: 'gap' }>) =>
  `${gap.payload.dimension}/${gap.payload.reason}`;

// A figure's coverage over the deliveries it sums. A gap event that several of them hold (a gap of
// a session they share) is counted once, by its event id.
function figureOf(
  figure: CostFigure,
  summed: readonly DeliveryAnalysis[],
  gapById: ReadonlyMap<string, Extract<ObserverEvent, { kind: 'gap' }>>,
): FigureView {
  const total = amountOf(figure.total);
  const per = figure.perDelivery;
  const gapCounts = new Map<string, number>();
  for (const id of new Set(summed.flatMap((item) => item.coverage.gapEventIds))) {
    const gap = gapById.get(id);
    if (gap === undefined)
      throw new TypeError('a gap event id of the analysis is not in the journal');
    addCount(gapCounts, gapKeyOf(gap), gap.payload.records);
  }
  const complete = summed.filter((item) => item.coverage.complete).length;
  const costUnknown = summed.filter((item) => item.cost.valued === 0).length;
  const coverage = {
    complete,
    incomplete: summed.length - complete,
    costUnknown,
    gapEvents: Object.fromEntries(gapCounts),
  };
  return {
    state:
      per === null || total.state === 'unknown'
        ? 'unknown'
        : total.state === 'partial' || coverage.incomplete > 0 || costUnknown > 0
          ? 'partial'
          : 'known',
    deliveries: figure.deliveries,
    perDelivery: per === null ? null : { minUsd: usd(per.minNano), maxUsd: usd(per.maxNano) },
    total,
    coverage,
  };
}

const runName = (run: string) => `run-${sha256(`temrax-report-run\n${run}`).slice(0, 12)}`;

function operationName(event: ObserverEvent): string | null {
  switch (event.kind) {
    case 'intervention':
    case 'delivery_cut':
    case 'amendment':
      return event.kind;
    case 'time_span':
    case 'spec_run':
      return `${event.kind}.${event.payload.edge}`;
    default:
      return null;
  }
}

interface OperationIndex {
  readonly byDelivery: ReadonlyMap<string, ReadonlySet<string>>;
  readonly byCut: ReadonlyMap<string, ReadonlySet<string>>;
}

function indexOperations(events: readonly ObserverEvent[]): OperationIndex {
  const byDelivery = new Map<string, Set<string>>();
  const byCut = new Map<string, Set<string>>();
  for (const event of events) {
    if (event.source.adapter !== OPERATION_SOURCE) continue;
    const name = operationName(event);
    if (name === null) continue;
    if (event.context.delivery !== undefined) {
      let set = byDelivery.get(event.context.delivery);
      if (set === undefined) byDelivery.set(event.context.delivery, (set = new Set()));
      set.add(name);
    } else if (event.context.cut !== undefined) {
      let set = byCut.get(event.context.cut);
      if (set === undefined) byCut.set(event.context.cut, (set = new Set()));
      set.add(name);
    }
  }
  return { byDelivery, byCut };
}

// A delivery sees its own operations and the operations of its cut. A sibling delivery on
// the same cut never supplies a missing intervention, amendment or edge.
function reportedOperations(item: DeliveryAnalysis, operations: OperationIndex) {
  const seen = new Set<string>();
  for (const name of operations.byDelivery.get(item.delivery) ?? []) seen.add(name);
  if (item.origin.cut !== null)
    for (const name of operations.byCut.get(item.origin.cut) ?? []) seen.add(name);
  return [...seen].sort();
}

function deliveryOf(
  item: DeliveryAnalysis,
  operations: OperationIndex,
  gateAgreement: GateAgreement,
  process: ProcessView,
): DeliveryView {
  return {
    process,
    gateAgreement,
    delivery: item.delivery,
    state: item.judgement.checked ? 'checked' : 'not_checked',
    reasons: [...item.judgement.reasons],
    origin: item.origin,
    cost: amountOf(item.cost),
    costByPart: Object.fromEntries(
      COST_PARTS.map((part) => {
        const total = item.costByPart[part];
        return [part, total === null ? null : amountOf(total)];
      }),
    ) as Record<CostPart, AmountView | null>,
    costShares: item.costShares,
    time: {
      secondsByPhase: item.secondsByPhase,
      waitSecondsByReason: item.waitSecondsByReason,
      openSpans: item.openSpans,
      timeShares: item.timeShares,
    },
    interventions:
      item.interventions === null
        ? { state: 'unknown' }
        : { state: 'recorded', byClass: item.interventions },
    coverage: {
      complete: item.coverage.complete,
      sources: item.coverage.sources,
      operations: reportedOperations(item, operations),
      gapEvents: item.coverage.gapEvents,
      sessionGapEvents: item.coverage.sessionGapEvents,
      runs: Object.entries(item.coverage.runs)
        .map(([run, entry]) => ({
          run: runName(run),
          adapters: entry.adapters,
          gapEvents: entry.gapEvents,
        }))
        .sort((a, b) => (a.run < b.run ? -1 : a.run > b.run ? 1 : 0)),
    },
  };
}

export interface ReportInput {
  readonly analysis: Analysis;
  /** The stream's journal lines the analysis read (after `selectStream`). */
  readonly journalLines: readonly string[];
  readonly stream: ObservationStream;
  readonly otherStreamEntries: number;
  readonly observedAt: string;
  readonly run: RunFacts | null;
}

// Gaps the whole journal holds, by adapter and `dimension/reason`; the probe gate has its own id.
function sourceGaps(events: readonly ObserverEvent[]): GapView[] {
  const byKey = new Map<string, GapView>();
  for (const event of events) {
    if (event.kind !== 'gap') continue;
    const adapter = event.source.adapter;
    const key = `${event.payload.dimension}/${event.payload.reason}`;
    const id: GapId =
      adapter === 'router-probe-gate' && key === 'cost/missing_cost'
        ? 'probe_gate_cost'
        : 'source_gap';
    const name = JSON.stringify([id, adapter, key]);
    const known = byKey.get(name);
    byKey.set(name, {
      id,
      adapter,
      key,
      records: (known?.records ?? 0) + event.payload.records,
    });
  }
  return [...byKey.values()];
}

/** Builds the report of one stream from its analysis; amounts stay `null` where unknown. */
export function buildReport(given: ReportInput, readEntry?: EntryReader): ObservationReport {
  // Every value below comes from the checked snapshot, never from the caller's object again.
  const input = readReportInput(given);
  const { analysis, stream, run } = input;
  const lines = input.journalLines;
  const { events } = analysisEvents(lines, undefined, undefined, readEntry);
  const operations = indexOperations(events);
  const { sizes, boundaries } = processEvents(events, stream);
  const agreement = gateComparisons(events, stream);
  const byDelivery = new Map<string, ObserverEvent[]>();
  for (const event of events) {
    const id = event.context.delivery;
    if (id === undefined || event.stream !== stream) continue;
    const own = byDelivery.get(id) ?? [];
    own.push(event);
    byDelivery.set(id, own);
  }
  const deliveries = analysis.deliveries.map((item) =>
    deliveryOf(
      item,
      operations,
      agreement(item.delivery),
      processView(item, byDelivery.get(item.delivery) ?? [], sizes.get(item.delivery)),
    ),
  );
  const cuts = analysis.cuts.map((cut): CutView => ({
    cut: cut.cut,
    runs: cut.runs,
    secondsByRole: cut.secondsByRole,
    secondsWithoutRole: cut.secondsWithoutRole,
    usage: amountOf(cut.usage),
    amendments: cut.amendments,
    deliveries: cut.deliveries,
    coverage: cut.coverage,
  }));
  const origins = { cut: 0, no_spec: 0, unknown: 0, conflicting: 0 };
  for (const item of analysis.deliveries) origins[item.origin.link] += 1;
  const gaps: GapView[] = [];
  const add = (id: GapId, records: number, extra: Omit<GapView, 'id' | 'records'> = {}) => {
    if (records > 0) gaps.push({ id, records, ...extra });
  };
  add('journal_lines_refused', analysis.refusedLines);
  add('conflicting_event_ids', analysis.conflictingEventIds);
  add('other_stream_entries', input.otherStreamEntries);
  for (const gap of sourceGaps(events)) gaps.push(gap);
  const valuation = new Map<string, number>();
  for (const total of [...analysis.deliveries.map((item) => item.cost), analysis.unattributed])
    for (const [reason, count] of Object.entries(total.gaps)) addCount(valuation, reason, count);
  for (const [reason, count] of valuation) add('valuation_gap', count, { key: reason });
  for (const [key, records] of Object.entries(analysis.unlistedModels).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  ))
    add('model_not_in_catalog', records, { key });
  add('usage_without_basis', analysis.usageWithoutBasis);
  // A part without any span of its phase in the journal: its time share stays unknown.
  const phases = new Set(
    events.flatMap((event) => (event.kind === 'time_span' ? [event.payload.phase] : [])),
  );
  for (const part of PARTS)
    if (!phases.has(part)) add('time_not_recorded', analysis.deliveries.length, { key: part });
  for (const part of ['verification', 'gate'] as const)
    add('cost_not_recorded', analysis.deliveries.length, { key: part });
  add(
    'interventions_not_recorded',
    analysis.deliveries.filter((item) => item.interventions === null).length,
  );
  add('origin_unknown', origins.unknown);
  add('missing_cut', analysis.missingCutRecords);
  if (run !== null) {
    add('router_results_awaiting_binding', run.routerResultsAwaitingBinding);
    add('sessions_unplaced', run.sessions.unplaced);
    add('merges_unregistered', run.merges.unregistered);
    for (const source of run.sources)
      add('source_refused', source.refused, { adapter: source.adapter });
  }
  const unattributed = amountOf(analysis.unattributed);
  add(
    'unattributed_usage',
    unattributed.valued + Object.values(unattributed.gaps).reduce((sum, n) => sum + n, 0),
  );
  const undecidableSharedUsage = analysis.undecidableSharedUsage ?? 0;
  add('shared_session_usage_undecidable', undecidableSharedUsage);
  const unbound = new Map<string, number>();
  for (const event of events)
    if (event.kind === 'gap' && event.context.delivery === undefined)
      addCount(unbound, gapKeyOf(event), event.payload.records);
  const unboundGaps = Object.fromEntries(unbound);
  const checkedWithCost = analysis.deliveries.filter(
    (item) => item.judgement.checked && item.cost.valued > 0,
  );
  const gapById = new Map(
    events.flatMap((event) => (event.kind === 'gap' ? [[event.eventId, event] as const] : [])),
  );
  const timing = timingReport(
    deliveries.map((item) => privateTime(item.delivery, byDelivery.get(item.delivery) ?? [])),
  );
  validateTiming(timing);
  return {
    timing,
    format: REPORT_FORMAT,
    stream,
    observedAt: input.observedAt,
    journal: {
      lines: lines.length,
      refusedLines: analysis.refusedLines,
      duplicateEvents: analysis.duplicateEvents,
      conflictingEventIds: analysis.conflictingEventIds,
      otherStreamEntries: input.otherStreamEntries,
    },
    run,
    figures: {
      costPerCheckedDelivery: figureOf(analysis.costPerCheckedDelivery, checkedWithCost, gapById),
      fullCostPerSuccessfulDelivery: figureOf(
        analysis.fullCostPerSuccessfulDelivery,
        analysis.deliveries,
        gapById,
      ),
      unattributed: {
        ...unattributed,
        state:
          unattributed.state === 'known' && Object.keys(unboundGaps).length > 0
            ? 'partial'
            : unattributed.state,
        gapEvents: unboundGaps,
      },
      supersededAttempts: analysis.supersededAttempts,
      ...(undecidableSharedUsage > 0 ? { undecidableSharedUsage } : {}),
    },
    deliveries,
    processComparisons: compareProcesses(analysis, deliveries, boundaries),
    spec: { cuts, origins },
    gaps,
  };
}

// Markdown rendering: English, every state and gap by its fixed id in backticks.
export const cents = (text: string | null, up: boolean) => {
  if (text === null) return null;
  const [whole, fraction] = text.split('.') as [string, string];
  const value = BigInt(whole + fraction.slice(0, 2));
  const rest = BigInt(fraction.slice(2));
  const rounded = up && rest > 0n ? value + 1n : value;
  const digits = rounded.toString().padStart(3, '0');
  return `${digits.slice(0, -2)}.${digits.slice(-2)}`;
};
// An exact amount without trailing zeros (at least two places); a range rounded outward to cents.
export const exact = (text: string) => text.replace(/0{1,7}$/u, '');
function money(
  view: { readonly minUsd: string | null; readonly maxUsd: string | null },
  method: ValuationTotal['method'],
) {
  if (method === 'lower' && view.minUsd !== null) return `≥ ${exact(view.minUsd)} USD`;
  const high = cents(view.maxUsd, true);
  if (high === null || view.maxUsd === null) return '`unknown`';
  if (method === 'upper' || view.minUsd === null) return `≤ ${high} USD`;
  if (view.minUsd === view.maxUsd) return `${exact(view.maxUsd)} USD`;
  return `${cents(view.minUsd, false)}–${high} USD`;
}
const sourceText = (source: RunFacts['sources'][number]) =>
  `\`${source.adapter}\` read ${source.read}, refused ${source.refused}` +
  (source.lines === 0
    ? ''
    : `, outside the reading ${source.outside} of ${source.lines} lines` +
      (source.outside === 0
        ? ''
        : ` (${source.outsideMembers.map((name) => `\`${name}\``).join(', ') || 'no member named'})`));

const gapList = (gaps: Readonly<Record<string, number>>) => {
  const entries = Object.entries(gaps).filter(([, count]) => count > 0);
  return entries.length === 0
    ? 'none'
    : entries.map(([key, count]) => `\`${key}\` ${count}`).join(', ');
};
const amountText = (view: AmountView) =>
  `${money(view, view.method)} · \`${view.state}\` · method \`${view.method ?? 'none'}\` · valued ${view.valued} · gaps ${gapList(view.gaps)}${view.longContextPossible > 0 ? ` · \`long_context_possible\` ${view.longContextPossible}` : ''}`;
const share = (ppm: number | null) =>
  ppm === null ? '`unknown`' : `${(ppm / 10_000).toFixed(1)} %`;
const seconds = (value: number | undefined) =>
  value === undefined ? '`unknown`' : `${Math.round(value)} s`;
const cell = (text: string) => text.replaceAll('|', '\\|');

/** What was green for each delivery that a stored merge decision proves. */
export type OutcomeLevels = ReadonlyMap<string, OutcomeLevel>;

export const outcomeLevels = (analysis: Pick<Analysis, 'deliveries'>): OutcomeLevels =>
  new Map(
    analysis.deliveries.flatMap(({ delivery, judgement: { level } }) =>
      level === undefined ? [] : [[delivery, level] as const],
    ),
  );

type Proofs = ReadonlyMap<string, OutcomeProof>;
function proofText(proof: OutcomeProof | undefined) {
  if (!proof) return '';
  if (proof.state === 'open') return ' · proof open: ' + proof.reason;
  return proof.state === 'earlier' ? ' · earlier rule' : ' · verified';
}
const stateText = (item: Report['deliveries'][number], level: OutcomeLevel | undefined) => {
  const details = level === undefined ? item.reasons : [level];
  const list = details.map((detail) => `\`${detail}\``).join(', ');
  return `\`${item.state}\`${list === '' ? '' : ` (${list})`}`;
};

/**
 * The report as English Markdown with fixed identifiers. The closed JSON format has no place for a
 * delivery's level, so only this form names it.
 */
export function renderReport(
  report: Report,
  levels: OutcomeLevels = new Map(),
  proofs: Proofs = new Map(),
): string {
  const out: string[] = [];
  const { figures } = report;
  out.push(`# Observation report (\`${report.format}\`)`, '');
  out.push(`- stream: \`${report.stream}\``, `- observed at: ${report.observedAt}`);
  out.push(
    `- journal: ${report.journal.lines} lines, \`journal_lines_refused\` ${report.journal.refusedLines}, duplicates ${report.journal.duplicateEvents}, \`conflicting_event_ids\` ${report.journal.conflictingEventIds}, \`other_stream_entries\` ${report.journal.otherStreamEntries}`,
  );
  if (report.run !== null) {
    const run = report.run;
    out.push(`- collect: \`${run.collect}\`, older readings kept ${run.olderReadingKept}`);
    out.push(`- sources: ${run.sources.map(sourceText).join('; ') || 'none'}`);
    out.push(
      `- sessions placed ${run.sessions.placed}, unplaced ${run.sessions.unplaced}; merges delivered ${run.merges.delivered}, unregistered ${run.merges.unregistered}; \`router_results_awaiting_binding\` ${run.routerResultsAwaitingBinding}`,
    );
  }
  out.push('', '## `figures`', '');
  for (const [id, figure] of [
    ['cost_per_checked_delivery', figures.costPerCheckedDelivery],
    ['full_cost_per_successful_delivery', figures.fullCostPerSuccessfulDelivery],
  ] as const)
    out.push(
      `- \`${id}\`: ${figure.perDelivery === null ? '`unknown`' : money(figure.perDelivery, figure.total.method)} per delivery over ${figure.deliveries} · \`${figure.state}\` · deliveries complete ${figure.coverage.complete}, incomplete ${figure.coverage.incomplete}, cost unknown ${figure.coverage.costUnknown}, gap events ${gapList(figure.coverage.gapEvents)} · total ${amountText(figure.total)}`,
    );
  out.push(
    `- \`unattributed\`: ${amountText(figures.unattributed)} · gap events without delivery ${gapList(figures.unattributed.gapEvents)}`,
  );
  if ((figures.undecidableSharedUsage ?? 0) > 0) {
    const count = figures.undecidableSharedUsage!;
    out.push(
      `- \`shared_session_usage_undecidable\`: ${count} ${count === 1 ? 'response' : 'responses'} from sessions used in other projects could not be assigned to this project (excluded from cost)`,
    );
  }
  out.push(`- \`superseded_attempts\`: ${figures.supersededAttempts}`);
  out.push('', '## `deliveries`', '');
  if (report.deliveries.length === 0) out.push('none');
  else {
    out.push(
      '| delivery | state | origin | cost | review share | time (`delivery`) | interventions | coverage | gate agreement |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    );
    for (const item of report.deliveries) {
      const missing = Object.entries(item.coverage.sources)
        .filter(([, present]) => !present)
        .map(([adapter]) => adapter);
      const coverage = [
        item.coverage.complete ? '`complete`' : '`incomplete`',
        ...(missing.length > 0
          ? [`missing ${missing.map((name) => `\`${name}\``).join(', ')}`]
          : []),
        ...(Object.keys(item.coverage.gapEvents).length > 0
          ? [`gaps ${gapList(item.coverage.gapEvents)}`]
          : []),
        ...(Object.keys(item.coverage.sessionGapEvents).length > 0
          ? [`session gaps ${gapList(item.coverage.sessionGapEvents)}`]
          : []),
        ...(Object.keys(item.cost.gaps).length > 0
          ? [`valuation gaps ${gapList(item.cost.gaps)}`]
          : []),
        `runs ${item.coverage.runs.length}`,
        `operations ${item.coverage.operations.map(cell).join(', ') || '`unknown`'}`,
      ].join('; ');
      out.push(
        `| ${cell(item.delivery)} | ${stateText(item, levels.get(item.delivery))}${item.state === 'checked' ? proofText(proofs.get(item.delivery)) : ''} | \`${item.origin.link}\`${item.origin.cut === null ? '' : ` ${cell(item.origin.cut)}`} | ${money(item.cost, item.cost.method)} (\`${item.cost.state}\`, valued ${item.cost.valued}) | ${share(item.costShares.review)} | ${seconds(item.time.secondsByPhase['delivery'])}${item.time.openSpans > 0 ? `, open ${item.time.openSpans}` : ''} | ${item.interventions.state === 'unknown' ? '`unknown`' : gapList(item.interventions.byClass)} | ${coverage} | ${cell(item.gateAgreement)} |`,
      );
    }
  }
  if (report.format === REPORT_FORMAT && report.deliveries.length) {
    out.push(
      '',
      '### Cost and share by role',
      '',
      '| Delivery | Architect | Worker | Review |',
      '| --- | --- | --- | --- |',
    );
    for (const item of report.deliveries) {
      const parts = (['architect', 'worker', 'review'] as const).map((part) => {
        const amount = item.costByPart[part];
        return (
          (amount ? money(amount, amount.method) : 'unknown') +
          ' (' +
          share(item.costShares[part]) +
          ')'
        );
      });
      out.push('| ' + [cell(item.delivery), ...parts].join(' | ') + ' |');
    }
  }
  if (report.format === REPORT_FORMAT)
    for (const line of timingMarkdown(report.timing)) out.push(line);
  if (report.format !== PREVIOUS_FORMAT) {
    out.push('', '## `process`');
    if (!report.deliveries.length) out.push('', 'none');
    for (const item of report.deliveries) out.push(...processMarkdown(item.delivery, item.process));
    for (const line of comparisonMarkdown(report.processComparisons)) out.push(line);
  }
  out.push('', '## `spec`', '');
  const origins = report.spec.origins;
  out.push(
    `- origins: \`cut\` ${origins.cut}, \`no_spec\` ${origins.no_spec}, \`unknown\` ${origins.unknown}, \`conflicting\` ${origins.conflicting}`,
  );
  if (report.spec.cuts.length === 0) out.push('- cuts: none');
  else {
    out.push(
      '',
      '| cut | runs | role time | usage | amendments | late questions | deliveries | coverage |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |',
    );
    for (const cut of report.spec.cuts) {
      const roles = [
        ...Object.entries(cut.secondsByRole).map(
          ([role, value]) => `${cell(role)} ${seconds(value)}`,
        ),
        ...(cut.secondsWithoutRole > 0 ? [`\`no_role\` ${seconds(cut.secondsWithoutRole)}`] : []),
      ];
      const classes = (counts: Readonly<Record<string, number>>) =>
        Object.entries(counts)
          .map(([name, count]) => `\`${name}\` ${count}`)
          .join(', ');
      out.push(
        `| ${cell(cut.cut)} | closed ${cut.runs.closed}, open ${cut.runs.open}, untimed edges ${cut.runs.untimedEdges}, unpaired edges ${cut.runs.unpairedEdges}, ${seconds(cut.runs.seconds)} | ${roles.join(', ') || '`unknown`'} | ${money(cut.usage, cut.usage.method)} (\`${cut.usage.state}\`, valued ${cut.usage.valued}) | ${classes(cut.amendments.amendment)} | ${classes(cut.amendments.late_question)} | ${cut.deliveries.map(cell).join(', ') || 'none'} | ${cut.coverage.complete ? '`complete`' : '`incomplete`'}${cut.coverage.openSpans > 0 ? `; open spans ${cut.coverage.openSpans}` : ''}${cut.coverage.untimedSpanEdges > 0 ? `; untimed span edges ${cut.coverage.untimedSpanEdges}` : ''}${cut.coverage.unpairedSpanEdges > 0 ? `; unpaired span edges ${cut.coverage.unpairedSpanEdges}` : ''}${Object.keys(cut.coverage.gapEvents).length > 0 ? `; gaps ${gapList(cut.coverage.gapEvents)}` : ''} |`,
      );
    }
  }
  out.push('', '## `gaps`', '');
  const listedGaps = report.gaps.filter((gap) => gap.id !== 'shared_session_usage_undecidable');
  if (listedGaps.length === 0) out.push('none');
  for (const gap of listedGaps)
    out.push(
      `- \`${gap.id}\`${gap.adapter === undefined ? '' : ` \`${gap.adapter}\``}${gap.key === undefined ? '' : ` \`${gap.key}\``}: ${gap.records}`,
    );
  return `${out.join('\n')}\n`;
}

/** The report as JSON text with a final line feed. */
export const reportJson = (report: Report): string => `${JSON.stringify(report, null, 2)}\n`;

const STAMP = (at: string) => at.replace(/[-:.]/gu, '');

/**
 * Writes the report as `<stream>/reports/<UTC stamp>.md` and `.json` below the namespace, both new
 * files; every folder level passes the namespace's real-path check, so nothing is written outside
 * it. Returns the two places relative to the root, with forward slashes.
 */
export function writeReport(
  root: string,
  settings: Pick<ObservationSettings, 'namespace'>,
  report: Report,
  outcomes: OutcomeLevels = new Map(),
  proofs: Proofs = new Map(),
): { readonly markdown: string; readonly json: string } {
  // The file name comes from the report's own time; anything but a UTC time is refused.
  if (typeof report.observedAt !== 'string' || !TIMESTAMP.test(report.observedAt))
    throw new TypeError('the report needs a UTC time');
  const layout = streamLayout(root, settings, report.stream);
  const levels = [...layout.streamLevels, 'reports'];
  const folder = namespaceFolder(layout, levels, true);
  const name = STAMP(report.observedAt);
  const markdown = join(folder, `${name}.md`);
  const json = join(folder, `${name}.json`);
  writeFileSync(markdown, renderReport(report, outcomes, proofs), {
    flag: 'wx',
    mode: 0o600,
  });
  try {
    writeFileSync(json, reportJson(report), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    try {
      rmSync(markdown, { force: true });
    } catch {
      // Best-effort cleanup of the markdown file this call just created.
    }
    throw error;
  }
  const relative = [...levels, name].join('/');
  return { markdown: `${relative}.md`, json: `${relative}.json` };
}

const amountLine = (view: AmountView): string => {
  const gaps = Object.entries(view.gaps)
    .map(([reason, count]) => `${reason} ${count}`)
    .join(', ');
  // The short line cannot express an open upper end. Keep its partial state and gaps.
  const amount = view.maxUsd === null ? 'unknown' : money(view, view.method);
  const method = view.method === 'lower' ? 'none' : (view.method ?? 'none');
  return `${amount} (${view.state}, ${method}, valued ${view.valued}, gaps ${gaps || 'none'})`;
};

/**
 * The measurement line of one delivery (REQ-OBS-019): its state, cost, review cost, time and
 * coverage from the report, as figures, states and identifiers only (claim 20), or `null` when the
 * report holds no such delivery. A missing figure is named `unknown`, never 0.
 */
export function measurementLine(report: Report, delivery: string): string | null {
  const view = report.deliveries.find((item) => item.delivery === delivery);
  if (view === undefined) return null;
  const review = view.costByPart.review;
  const seconds = view.time.secondsByPhase.delivery;
  const gapEvents = Object.entries(view.coverage.gapEvents)
    .map(([gap, count]) => `${gap} ${count}`)
    .join(', ');
  return [
    `Observer: ${view.delivery} ${view.state}${view.reasons.length > 0 ? ` (${view.reasons.join(', ')})` : ''}`,
    `cost ${amountLine(view.cost)}`,
    `review ${review === null ? 'unknown' : amountLine(review)}`,
    `time ${seconds === undefined ? `unknown, open ${view.time.openSpans}` : `${Math.round(seconds)} s`}`,
    `coverage ${view.coverage.complete ? 'complete' : 'incomplete'}${gapEvents ? ` (gap events ${gapEvents})` : ''}`,
    `report ${report.observedAt}`,
  ].join(' · ');
}
