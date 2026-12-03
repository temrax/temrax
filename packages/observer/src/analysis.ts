// Analysis of a journal: the full cost of every delivery (REQ-OBS-011), its measurement coverage,
// owner interventions by class, the share of cost and time spent on review, QA, verification and
// gate, the predicate's judgement (REQ-OBS-004), and the two cost figures: cost per checked
// delivery (unchanged) and full cost per successful delivery (failed attempts and open deliveries
// included, unattributed cost beside it).
import { createHash } from 'node:crypto';
import {
  sumValuations,
  valueAttempt,
  valueResponse,
  type PriceCatalog,
  type Valuation,
  type ValuationTotal,
} from '@temrax/pricing';
import {
  ObserverEventRefusal,
  parseJournalEntry,
  type InterventionClass,
  type ObserverEvent,
  type WaitReason,
} from '@temrax/schema/observer-event';
import {
  checkFacts,
  type DeliveryFacts,
  type DeliveryPredicate,
  type Judgement,
} from './predicates.ts';

/** What `attributeUsage` of the telemetry package gives: a usage event's id and its work unit. */
export interface UsageAttribution {
  readonly attributed: readonly {
    readonly eventId: string;
    readonly unit: { readonly delivery?: string };
  }[];
}

export interface AnalysisInput {
  /** The journal's lines; each is read with `parseJournalEntry`, a refused one is counted. */
  readonly journalLines: readonly string[];
  readonly attribution: UsageAttribution;
  readonly deliveries: readonly DeliveryFacts[];
  readonly predicate: DeliveryPredicate;
  readonly catalog: PriceCatalog;
  /** Adapters every delivery is expected to have events of; a missing one is a coverage gap. */
  readonly expectedSources: readonly string[];
}

/** A share in parts per million of the upper amounts or of the measured time. */
export type Share = number | null;
export type SharedPart = 'review' | 'qa' | 'verification' | 'gate';

export interface DeliveryAnalysis {
  readonly delivery: string;
  readonly judgement: Judgement;
  /** Every valued usage of the delivery, each once: responses and attempts, failed ones too. */
  readonly cost: ValuationTotal;
  /** Router attempts by operation; verification and gate have no cost source yet. */
  readonly costByPart: Readonly<Record<SharedPart, ValuationTotal | null>>;
  readonly costShares: Readonly<Record<SharedPart, Share>>;
  /** Seconds of closed spans by phase; `delivery` is the work windows. */
  readonly secondsByPhase: Readonly<Record<string, number>>;
  readonly waitSecondsByReason: Readonly<Partial<Record<WaitReason, number>>>;
  readonly timeShares: Readonly<Record<SharedPart, Share>>;
  /** Spans that started and did not end. */
  readonly openSpans: number;
  /** Interventions by class; `null` when the journal holds none for the delivery (unknown). */
  readonly interventions: Readonly<Partial<Record<InterventionClass, number>>> | null;
  readonly coverage: Coverage;
}

export interface Coverage {
  /** Expected sources by adapter: whether the delivery has an event of it. */
  readonly sources: Readonly<Record<string, boolean>>;
  /** Gap events bound to the delivery, by `dimension/reason`. */
  readonly gapEvents: Readonly<Record<string, number>>;
  /** Every expected source present, no gap event and no valuation gap. */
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
}

type Of<K extends ObserverEvent['kind']> = Extract<ObserverEvent, { kind: K }>;

const ROUTER = 'router-result';
/** Adapters whose usage events each hold one model response. */
const PER_RESPONSE: ReadonlySet<string> = new Set(['claude-transcript', 'codex-rollout']);
const PARTS: readonly SharedPart[] = ['review', 'qa', 'verification', 'gate'];
const PPM = 1_000_000n;
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
// The event ids of the router-result adapter: SHA-256 of adapter, record digest, kind and place.
const routerEventId = (digest: string, kind: string, place: string) =>
  sha256([ROUTER, digest, kind, place].join('\n'));
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const EVENT_ID = /^[0-9a-f]{64}$/u;

function readEvents(lines: readonly string[]) {
  const events: ObserverEvent[] = [];
  let refused = 0;
  for (const line of lines)
    try {
      events.push(parseJournalEntry(line).event);
    } catch (error) {
      if (!(error instanceof ObserverEventRefusal)) throw error;
      refused += 1;
    }
  return { events, refused };
}

function attributedDeliveries(attribution: UsageAttribution): ReadonlyMap<string, string> {
  if (
    typeof attribution !== 'object' ||
    attribution === null ||
    !Array.isArray(attribution.attributed)
  )
    throw new TypeError('attribution must hold an attributed list');
  const map = new Map<string, string>();
  for (const item of attribution.attributed) {
    if (
      typeof item !== 'object' ||
      item === null ||
      typeof item.eventId !== 'string' ||
      !EVENT_ID.test(item.eventId)
    )
      throw new TypeError('an attributed item needs an event id');
    const delivery =
      typeof item.unit === 'object' && item.unit !== null ? item.unit.delivery : undefined;
    if (delivery === undefined) continue;
    if (typeof delivery !== 'string' || !IDENTIFIER.test(delivery))
      throw new TypeError('an attributed delivery must be an identifier');
    map.set(item.eventId, delivery);
  }
  return map;
}

interface RouterAttempt {
  readonly usage: Of<'usage'> | null;
  readonly recordedUsd: number | null;
  readonly operation: 'review' | 'qa' | 'role';
}

// Router attempts by their usage event id, paired with the recorded API-equivalent amount through
// the adapter's event ids: one review outcome per result names the result's digest.
function routerAttempts(events: readonly ObserverEvent[]): ReadonlyMap<string, RouterAttempt> {
  const byId = new Map(events.map((event) => [event.eventId, event]));
  const attempts = new Map<string, RouterAttempt>();
  for (const outcome of events) {
    if (outcome.kind !== 'review_outcome' || outcome.source.adapter !== ROUTER) continue;
    const digest = outcome.payload.result;
    for (let index = 0; ; index++) {
      const place = `attempt-${index}`;
      const usage = byId.get(routerEventId(digest, 'usage', place));
      const cost = byId.get(routerEventId(digest, 'cost', `${place}-api-equivalent`));
      const known = [
        routerEventId(digest, 'gap', `${place}-usage`),
        routerEventId(digest, 'cost', `${place}-amount-paid`),
        routerEventId(digest, 'gap', `${place}-cost`),
      ].some((id) => byId.has(id));
      if (usage === undefined && cost === undefined && !known) break;
      if (usage?.kind !== 'usage') continue;
      attempts.set(usage.eventId, {
        usage,
        recordedUsd:
          cost?.kind === 'cost' && cost.payload.basis === 'api_equivalent'
            ? cost.payload.amountUsd
            : null,
        operation: outcome.payload.operation,
      });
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

function spansOf(events: readonly Of<'time_span'>[]) {
  const starts = new Map<string, Of<'time_span'>>();
  const secondsByPhase: Record<string, number> = {};
  const waitSecondsByReason: Partial<Record<WaitReason, number>> = {};
  let open = 0;
  const ordered = events
    .filter((event) => event.occurredAt !== null)
    .toSorted((a, b) => Date.parse(a.occurredAt!) - Date.parse(b.occurredAt!));
  for (const event of ordered) {
    const key = JSON.stringify([event.context.session ?? null, event.payload.span]);
    if (event.payload.edge === 'start') {
      if (!starts.has(key)) starts.set(key, event);
      continue;
    }
    const start = starts.get(key);
    if (start === undefined) continue;
    starts.delete(key);
    const seconds = (Date.parse(event.occurredAt!) - Date.parse(start.occurredAt!)) / 1000;
    const phase = start.payload.phase;
    secondsByPhase[phase] = (secondsByPhase[phase] ?? 0) + seconds;
    if (start.payload.activity === 'wait')
      waitSecondsByReason[start.payload.waitReason] =
        (waitSecondsByReason[start.payload.waitReason] ?? 0) + seconds;
  }
  open = starts.size;
  return { secondsByPhase, waitSecondsByReason, open };
}

/**
 * Analyses a journal. Each usage event is valued once: per response for the client adapters, per
 * attempt for router results (from the recorded amount, see `valueAttempt`), unless per-response
 * usage carries the same `context.run`, which then supersedes the attempt. A usage belongs to the
 * delivery its own context names or, for session usage, the delivery its attribution names; every
 * other usage is unattributed and stays beside both cost figures.
 */
export function analyze(input: AnalysisInput): Analysis {
  const { events, refused } = readEvents(input.journalLines);
  const attributed = attributedDeliveries(input.attribution);
  if (!Array.isArray(input.deliveries)) throw new TypeError('deliveries must be a list');
  const facts = input.deliveries.map(checkFacts);
  if (new Set(facts.map((item) => item.delivery)).size !== facts.length)
    throw new TypeError('each delivery may appear once');
  const { predicate } = input;
  if (
    typeof predicate !== 'object' ||
    predicate === null ||
    typeof predicate.id !== 'string' ||
    typeof predicate.judge !== 'function'
  )
    throw new TypeError('predicate must be a predicate plug-in');
  if (
    !Array.isArray(input.expectedSources) ||
    !input.expectedSources.every((name) => typeof name === 'string')
  )
    throw new TypeError('expectedSources must list adapter names');
  const attempts = routerAttempts(events);
  const runsWithResponses = new Set(
    events.flatMap((event) =>
      event.kind === 'usage' &&
      PER_RESPONSE.has(event.source.adapter) &&
      event.context.run !== undefined
        ? [event.context.run]
        : [],
    ),
  );
  const valuedBy = new Map<string, { valuation: Valuation; part: SharedPart | null }[]>();
  const unattributed: Valuation[] = [];
  let superseded = 0;
  let withoutBasis = 0;
  for (const event of events) {
    if (event.kind !== 'usage') continue;
    let valuation: Valuation;
    let part: SharedPart | null = null;
    if (PER_RESPONSE.has(event.source.adapter))
      valuation = valueResponse(input.catalog, event.payload);
    else if (event.source.adapter === ROUTER) {
      if (event.context.run !== undefined && runsWithResponses.has(event.context.run)) {
        superseded += 1;
        continue;
      }
      const attempt = attempts.get(event.eventId);
      valuation = valueAttempt(input.catalog, {
        usage: event.payload,
        recordedUsd: attempt?.recordedUsd ?? null,
      });
      part = attempt?.operation === 'review' ? 'review' : attempt?.operation === 'qa' ? 'qa' : null;
    } else {
      withoutBasis += 1;
      continue;
    }
    const delivery = event.context.delivery ?? attributed.get(event.eventId);
    if (delivery === undefined) unattributed.push(valuation);
    else valuedBy.set(delivery, [...(valuedBy.get(delivery) ?? []), { valuation, part }]);
  }
  // A delivery its usage names but Git does not know as merged is open, and still a delivery.
  const known = new Set(facts.map((item) => item.delivery));
  const allFacts: DeliveryFacts[] = [
    ...facts,
    ...[...valuedBy.keys()]
      .filter((delivery) => !known.has(delivery))
      .sort()
      .map((delivery) => ({ delivery, merges: [] })),
  ];
  const analyses = allFacts.map((facts): DeliveryAnalysis => {
    const own = events.filter((event) => event.context.delivery === facts.delivery);
    const valued = valuedBy.get(facts.delivery) ?? [];
    const cost = sumValuations(valued.map((item) => item.valuation));
    const costByPart = Object.fromEntries(
      PARTS.map((part) => [
        part,
        part === 'verification' || part === 'gate'
          ? null
          : sumValuations(
              valued.filter((item) => item.part === part).map((item) => item.valuation),
            ),
      ]),
    ) as Record<SharedPart, ValuationTotal | null>;
    const spans = spansOf(
      own.filter((event): event is Of<'time_span'> => event.kind === 'time_span'),
    );
    const total = spans.secondsByPhase['delivery'];
    const interventions = own.filter(
      (event): event is Of<'intervention'> => event.kind === 'intervention',
    );
    const counts: Partial<Record<InterventionClass, number>> = {};
    for (const event of interventions)
      counts[event.payload.class] = (counts[event.payload.class] ?? 0) + event.payload.count;
    const gapEvents: Record<string, number> = {};
    for (const event of own)
      if (event.kind === 'gap') {
        const key = `${event.payload.dimension}/${event.payload.reason}`;
        gapEvents[key] = (gapEvents[key] ?? 0) + event.payload.records;
      }
    const adapters = new Set([
      ...own.map((event) => event.source.adapter),
      ...events
        .filter((event) => attributed.get(event.eventId) === facts.delivery)
        .map((event) => event.source.adapter),
    ]);
    const sources = Object.fromEntries(
      input.expectedSources.map((name) => [name, adapters.has(name)]),
    );
    const valuationGaps = Object.values(cost.gaps).reduce((sum, count) => sum + count, 0);
    return {
      delivery: facts.delivery,
      judgement: predicate.judge(facts, events),
      cost,
      costByPart,
      costShares: Object.fromEntries(
        PARTS.map((part) => [part, shareOf(costByPart[part]?.maxNano ?? null, cost.maxNano)]),
      ) as Record<SharedPart, Share>,
      secondsByPhase: spans.secondsByPhase,
      waitSecondsByReason: spans.waitSecondsByReason,
      timeShares: Object.fromEntries(
        PARTS.map((part) => {
          const seconds = spans.secondsByPhase[part];
          return [
            part,
            seconds === undefined || total === undefined || total === 0
              ? null
              : Math.round((seconds * 1_000_000) / total),
          ];
        }),
      ) as Record<SharedPart, Share>,
      openSpans: spans.open,
      interventions: interventions.length === 0 ? null : counts,
      coverage: {
        sources,
        gapEvents,
        complete:
          Object.values(sources).every(Boolean) &&
          Object.keys(gapEvents).length === 0 &&
          valuationGaps === 0,
      },
    };
  });
  const checked = analyses.filter((item) => item.judgement.checked);
  const checkedWithCost = checked.filter((item) => item.cost.valued > 0);
  const valuationsOf = (items: readonly DeliveryAnalysis[]) =>
    items.map((item) => (valuedBy.get(item.delivery) ?? []).map((entry) => entry.valuation));
  return {
    deliveries: analyses,
    costPerCheckedDelivery: figure(valuationsOf(checkedWithCost), checkedWithCost.length),
    fullCostPerSuccessfulDelivery: figure(valuationsOf(analyses), checked.length),
    unattributed: sumValuations(unattributed),
    supersededAttempts: superseded,
    usageWithoutBasis: withoutBasis,
    refusedLines: refused,
  };
}
