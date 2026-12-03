// Exact reading of what the report consumes: an analysis and the facts of the run. Every count is a
// safe integer of at least 0, every identifier matches its pattern, every state one of its values,
// every list a real array without holes, every record exactly the members it may have. Nothing is
// coerced; anything else is a `TypeError` before the report reads a value.
import type { PriceCatalog, ValuationTotal } from '@temrax/pricing';
import type { Analysis } from './analysis.ts';
import type { RunFacts } from './report.ts';
import { readList } from './read-list.ts';

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const ADAPTER_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
const EVENT_ID = /^[0-9a-f]{64}$/u;
const GAP_KEY =
  /^(?:usage|cost|time|attribution|source)\/(?:unknown_format_version|invalid_record|missing_usage|missing_cost|missing_price|missing_time|missing_source|missing_cut)$/u;
const PHASE = /^[a-z][a-z0-9_-]{0,63}$/u;
const VALUATION_GAPS = [
  'model_not_in_catalog',
  'provider_mismatch',
  'missing_usage',
  'invalid_usage',
  'missing_rate',
  'invalid_amount',
] as const;
const COLLECT = [
  'collected',
  'busy',
  'lock_unreadable',
  'lock_lost',
  'journal_broken',
  'conflict',
  'failed',
  'not_run',
] as const;
const REASONS = [
  'merge_unknown',
  'verification_missing',
  'verification_order_unknown',
  'verification_not_green',
  'review_missing',
  'review_order_unknown',
  'review_not_approved',
  'pinned_approval_missing',
] as const;
const WAIT = ['owner', 'review', 'ci', 'slot', 'host', 'capacity', 'unknown'] as const;
const INTERVENTIONS = [
  'approval',
  'clarification',
  'correction',
  'scope_change',
  'unblock',
  'stop',
  'unknown',
] as const;
const PARTS = ['review', 'qa', 'verification', 'gate'] as const;
const LINKS = ['cut', 'no_spec', 'unknown', 'conflicting'] as const;
const SUBJECTS = ['amendment', 'late_question'] as const;
const CLASSES = ['avoidable', 'unavoidable', 'unknown'] as const;

function fail(where: string): never {
  throw new TypeError(`report input: ${where} has the wrong type or value`);
}

type Plain = Record<string, unknown>;

// A plain record: an object whose prototype is `Object.prototype` or `null` (so no `Date`, `Map`,
// class instance or array), whose own keys are all strings, and whose own properties are all
// enumerable data properties (no getter can answer one value to the check and another later).
function plain(value: unknown, where: string): Plain {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(where);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) fail(where);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') fail(where);
    const property = Object.getOwnPropertyDescriptor(value, key)!;
    if (!Object.hasOwn(property, 'value') || property.enumerable !== true) fail(where);
  }
  return value as Plain;
}

// A plain list: a real `Array` whose own keys are its indices and `length`, each index an
// enumerable data property, each item passing the check (through the one list reader).
function list<T>(value: unknown, check: (item: unknown) => item is T, where: string): readonly T[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) fail(where);
  // Exactly the indices below `length` and `length` itself: a key that only looks like an index
  // (such as 4294967295) or any other own key makes the count differ.
  if (Reflect.ownKeys(value).length !== value.length + 1) fail(where);
  for (let index = 0; index < value.length; index++) {
    const property = Object.getOwnPropertyDescriptor(value, index);
    if (property === undefined || !Object.hasOwn(property, 'value') || property.enumerable !== true)
      fail(where);
  }
  return readList(value, check, where);
}

function object(value: unknown, keys: readonly string[], where: string): Plain {
  const record = plain(value, where);
  const own = Object.keys(record);
  if (own.length !== keys.length || !keys.every((key) => Object.hasOwn(record, key))) fail(where);
  return record;
}

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
function count(value: unknown, where: string): void {
  if (!isCount(value)) fail(where);
}
function seconds(value: unknown, where: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) fail(where);
}
function oneOf(value: unknown, allowed: readonly unknown[], where: string): void {
  if (!allowed.includes(value)) fail(where);
}
function text(value: unknown, pattern: RegExp, where: string): void {
  if (typeof value !== 'string' || !pattern.test(value)) fail(where);
}
const nano = (value: unknown, where: string) => {
  if (value !== null && (typeof value !== 'bigint' || value < 0n)) fail(where);
};
const share = (value: unknown, where: string) => {
  if (value !== null && (!isCount(value) || value > 1_000_000)) fail(where);
};

// A record whose keys match a pattern or list and whose values pass a check.
function record(
  value: unknown,
  key: (name: string) => boolean,
  check: (item: unknown, where: string) => void,
  where: string,
): void {
  for (const [name, item] of Object.entries(plain(value, where))) {
    if (!key(name)) fail(where);
    check(item, `${where}.${name}`);
  }
}
const gapCounts = (value: unknown, where: string) =>
  record(value, (name) => GAP_KEY.test(name), count, where);

/** A valuation total exactly as `sumValuations` returns it. */
export function checkTotal(value: unknown, where: string): asserts value is ValuationTotal {
  const total = object(
    value,
    ['valued', 'gaps', 'method', 'minNano', 'maxNano', 'longContextPossible'],
    where,
  );
  count(total.valued, `${where}.valued`);
  const gaps = object(total.gaps, VALUATION_GAPS, `${where}.gaps`);
  for (const reason of VALUATION_GAPS) count(gaps[reason], `${where}.gaps.${reason}`);
  oneOf(total.method, ['exact', 'interval', 'upper', null], `${where}.method`);
  nano(total.minNano, `${where}.minNano`);
  nano(total.maxNano, `${where}.maxNano`);
  count(total.longContextPossible, `${where}.longContextPossible`);
}

function checkFigure(value: unknown, where: string): void {
  const figure = object(value, ['deliveries', 'total', 'perDelivery'], where);
  count(figure.deliveries, `${where}.deliveries`);
  checkTotal(figure.total, `${where}.total`);
  if (figure.perDelivery !== null) {
    const per = object(figure.perDelivery, ['minNano', 'maxNano'], `${where}.perDelivery`);
    nano(per.minNano, `${where}.perDelivery.minNano`);
    nano(per.maxNano, `${where}.perDelivery.maxNano`);
  }
}

function checkDelivery(value: unknown, where: string): void {
  const item = object(
    value,
    [
      'delivery',
      'judgement',
      'cost',
      'costByPart',
      'costShares',
      'secondsByPhase',
      'waitSecondsByReason',
      'timeShares',
      'openSpans',
      'interventions',
      'origin',
      'coverage',
    ],
    where,
  );
  text(item.delivery, IDENTIFIER, `${where}.delivery`);
  const judgement = object(item.judgement, ['checked', 'reasons'], `${where}.judgement`);
  oneOf(judgement.checked, [true, false], `${where}.judgement.checked`);
  list(
    judgement.reasons,
    (reason: unknown): reason is string => (REASONS as readonly unknown[]).includes(reason),
    `${where}.judgement.reasons`,
  );
  checkTotal(item.cost, `${where}.cost`);
  const parts = object(item.costByPart, PARTS, `${where}.costByPart`);
  for (const part of PARTS)
    if (parts[part] !== null) checkTotal(parts[part], `${where}.costByPart.${part}`);
  const costShares = object(item.costShares, PARTS, `${where}.costShares`);
  const timeShares = object(item.timeShares, PARTS, `${where}.timeShares`);
  for (const part of PARTS) {
    share(costShares[part], `${where}.costShares.${part}`);
    share(timeShares[part], `${where}.timeShares.${part}`);
  }
  record(item.secondsByPhase, (name) => PHASE.test(name), seconds, `${where}.secondsByPhase`);
  record(
    item.waitSecondsByReason,
    (name) => (WAIT as readonly string[]).includes(name),
    seconds,
    `${where}.waitSecondsByReason`,
  );
  count(item.openSpans, `${where}.openSpans`);
  if (item.interventions !== null)
    record(
      item.interventions,
      (name) => (INTERVENTIONS as readonly string[]).includes(name),
      count,
      `${where}.interventions`,
    );
  const origin = object(item.origin, ['link', 'cut'], `${where}.origin`);
  oneOf(origin.link, LINKS, `${where}.origin.link`);
  if (origin.link === 'cut') text(origin.cut, IDENTIFIER, `${where}.origin.cut`);
  else if (origin.cut !== null) fail(`${where}.origin.cut`);
  const coverage = object(
    item.coverage,
    ['sources', 'gapEvents', 'sessionGapEvents', 'runs', 'gapEventIds', 'complete'],
    `${where}.coverage`,
  );
  record(
    coverage.sources,
    (name) => ADAPTER_ID.test(name),
    (present, at) => oneOf(present, [true, false], at),
    `${where}.coverage.sources`,
  );
  gapCounts(coverage.gapEvents, `${where}.coverage.gapEvents`);
  gapCounts(coverage.sessionGapEvents, `${where}.coverage.sessionGapEvents`);
  record(
    coverage.runs,
    (name) => IDENTIFIER.test(name),
    (run, at) => {
      const entry = object(run, ['adapters', 'gapEvents'], at);
      list(
        entry.adapters,
        (name: unknown): name is string => typeof name === 'string' && ADAPTER_ID.test(name),
        `${at}.adapters`,
      );
      gapCounts(entry.gapEvents, `${at}.gapEvents`);
    },
    `${where}.coverage.runs`,
  );
  list(
    coverage.gapEventIds,
    (id: unknown): id is string => typeof id === 'string' && EVENT_ID.test(id),
    `${where}.coverage.gapEventIds`,
  );
  oneOf(coverage.complete, [true, false], `${where}.coverage.complete`);
}

function checkCut(value: unknown, where: string): void {
  const cut = object(
    value,
    [
      'cut',
      'runs',
      'secondsByRole',
      'secondsWithoutRole',
      'usage',
      'amendments',
      'deliveries',
      'coverage',
    ],
    where,
  );
  text(cut.cut, IDENTIFIER, `${where}.cut`);
  const runs = object(
    cut.runs,
    ['closed', 'open', 'untimedEdges', 'unpairedEdges', 'seconds'],
    `${where}.runs`,
  );
  count(runs.closed, `${where}.runs.closed`);
  count(runs.open, `${where}.runs.open`);
  count(runs.untimedEdges, `${where}.runs.untimedEdges`);
  count(runs.unpairedEdges, `${where}.runs.unpairedEdges`);
  seconds(runs.seconds, `${where}.runs.seconds`);
  record(cut.secondsByRole, (name) => IDENTIFIER.test(name), seconds, `${where}.secondsByRole`);
  seconds(cut.secondsWithoutRole, `${where}.secondsWithoutRole`);
  checkTotal(cut.usage, `${where}.usage`);
  const amendments = object(cut.amendments, SUBJECTS, `${where}.amendments`);
  for (const subject of SUBJECTS) {
    const classes = object(amendments[subject], CLASSES, `${where}.amendments.${subject}`);
    for (const name of CLASSES) count(classes[name], `${where}.amendments.${subject}.${name}`);
  }
  list(
    cut.deliveries,
    (id: unknown): id is string => typeof id === 'string' && IDENTIFIER.test(id),
    `${where}.deliveries`,
  );
  const coverage = object(
    cut.coverage,
    ['gapEvents', 'openSpans', 'untimedSpanEdges', 'unpairedSpanEdges', 'complete'],
    `${where}.coverage`,
  );
  gapCounts(coverage.gapEvents, `${where}.coverage.gapEvents`);
  count(coverage.openSpans, `${where}.coverage.openSpans`);
  count(coverage.untimedSpanEdges, `${where}.coverage.untimedSpanEdges`);
  count(coverage.unpairedSpanEdges, `${where}.coverage.unpairedSpanEdges`);
  oneOf(coverage.complete, [true, false], `${where}.coverage.complete`);
}

/** Checks an analysis exactly as `analyze` returns it. */
export function checkAnalysis(value: unknown): asserts value is Analysis {
  const analysis = object(
    value,
    [
      'deliveries',
      'costPerCheckedDelivery',
      'fullCostPerSuccessfulDelivery',
      'unattributed',
      'supersededAttempts',
      'usageWithoutBasis',
      'refusedLines',
      'duplicateEvents',
      'conflictingEventIds',
      'cuts',
      'missingCutRecords',
    ],
    'analysis',
  );
  const deliveries = list(
    analysis.deliveries,
    (item: unknown): item is unknown => (checkDelivery(item, 'analysis.deliveries'), true),
    'analysis.deliveries',
  );
  const ids = deliveries.map((item) => (item as Plain).delivery);
  if (new Set(ids).size !== ids.length) fail('analysis.deliveries');
  checkFigure(analysis.costPerCheckedDelivery, 'analysis.costPerCheckedDelivery');
  checkFigure(analysis.fullCostPerSuccessfulDelivery, 'analysis.fullCostPerSuccessfulDelivery');
  checkTotal(analysis.unattributed, 'analysis.unattributed');
  for (const name of [
    'supersededAttempts',
    'usageWithoutBasis',
    'refusedLines',
    'duplicateEvents',
    'conflictingEventIds',
    'missingCutRecords',
  ])
    count(analysis[name], `analysis.${name}`);
  list(
    analysis.cuts,
    (item: unknown): item is unknown => (checkCut(item, 'analysis.cuts'), true),
    'analysis.cuts',
  );
}

/** The facts of a run exactly: counts, a collector status and adapter ids, nothing else. */
export function checkRun(value: unknown): asserts value is RunFacts | null {
  if (value === null) return;
  const run = object(
    value,
    ['collect', 'sources', 'sessions', 'merges', 'routerResultsAwaitingBinding'],
    'run',
  );
  oneOf(run.collect, COLLECT, 'run.collect');
  const sources = list(
    run.sources,
    (item: unknown): item is unknown => {
      const source = object(item, ['adapter', 'read', 'refused'], 'run.sources');
      text(source.adapter, ADAPTER_ID, 'run.sources.adapter');
      count(source.read, 'run.sources.read');
      count(source.refused, 'run.sources.refused');
      return true;
    },
    'run.sources',
  );
  const adapters = sources.map((item) => (item as Plain).adapter);
  if (new Set(adapters).size !== adapters.length) fail('run.sources');
  const sessions = object(run.sessions, ['placed', 'unplaced'], 'run.sessions');
  count(sessions.placed, 'run.sessions.placed');
  count(sessions.unplaced, 'run.sessions.unplaced');
  const merges = object(run.merges, ['delivered', 'unregistered', 'ambiguous'], 'run.merges');
  for (const name of ['delivered', 'unregistered', 'ambiguous'])
    count(merges[name], `run.merges.${name}`);
  count(run.routerResultsAwaitingBinding, 'run.routerResultsAwaitingBinding');
}

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u;
const isText = (item: unknown): item is string => typeof item === 'string';

// A price catalog as `checkCatalog` of the pricing package returns it: frozen plain data, version 1,
// each entry frozen plain data whose `model` is its own key and whose provider is a known one. The
// report only asks whether a model has an entry; frozen data properties cannot change after this.
function checkedCatalog(value: unknown): PriceCatalog {
  const catalog = object(value, ['schemaVersion', 'models'], 'input.catalog');
  if (catalog.schemaVersion !== 1 || !Object.isFrozen(catalog)) fail('input.catalog');
  const models = plain(catalog.models, 'input.catalog.models');
  if (!Object.isFrozen(models)) fail('input.catalog.models');
  for (const [model, entry] of Object.entries(models)) {
    const item = plain(entry, `input.catalog.models.${model}`);
    if (
      !Object.isFrozen(item) ||
      item.model !== model ||
      (item.provider !== 'openai' && item.provider !== 'anthropic')
    )
      fail(`input.catalog.models.${model}`);
  }
  return catalog as unknown as PriceCatalog;
}

/** A list of journal lines: a plain list of strings (no subclass, getter or extra key). */
export const readJournalLines = (value: unknown, where: string): readonly string[] =>
  list(value, isText, where);

/**
 * The whole report input, read once into a snapshot: the outer record is plain data with exactly
 * its members, each read by its exact type (the stream, a count, a UTC time, a plain list of lines,
 * a price catalog as the catalog reader accepts it, the analysis and the run as above). The report
 * reads only the snapshot, so no value can change between the check and its use.
 */
export function readReportInput(value: unknown): Readonly<{
  analysis: Analysis;
  journalLines: readonly string[];
  stream: 'operational' | 'evaluation';
  otherStreamEntries: number;
  observedAt: string;
  catalog: PriceCatalog;
  run: RunFacts | null;
}> {
  const input = object(
    value,
    ['analysis', 'journalLines', 'stream', 'otherStreamEntries', 'observedAt', 'catalog', 'run'],
    'input',
  );
  const { analysis, journalLines, stream, otherStreamEntries, observedAt, catalog, run } = input;
  oneOf(stream, ['operational', 'evaluation'], 'input.stream');
  count(otherStreamEntries, 'input.otherStreamEntries');
  text(observedAt, TIMESTAMP, 'input.observedAt');
  const lines = readJournalLines(journalLines, 'input.journalLines');
  const prices = checkedCatalog(catalog);
  checkAnalysis(analysis);
  checkRun(run);
  return Object.freeze({
    analysis,
    journalLines: lines,
    stream: stream as 'operational' | 'evaluation',
    otherStreamEntries: otherStreamEntries as number,
    observedAt: observedAt as string,
    catalog: prices,
    run: run as RunFacts | null,
  });
}
