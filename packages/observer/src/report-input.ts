// Exact reading of what the report consumes: the analysis, the facts of the run and the outer input.
// Every value is read exactly once, from an own enumerable data property, checked by its exact type
// and allowed value, and copied into a fresh record or list that only this module builds; the
// report reads nothing but those copies. So no getter, proxy, subclass or later change of the
// caller's objects can answer one value to the check and another to the report. Every count is a
// safe integer of at least 0, every identifier matches its pattern, every state one of its values,
// every list a plain array without holes, every record exactly the members it may have. Nothing is
// coerced; anything else is a `TypeError` before the report reads a value.
import type { ValuationTotal } from '@temrax/pricing';
import type { Analysis, CutAnalysis, DeliveryAnalysis } from './analysis.ts';
import type { ProcessFacts } from './process-facts.ts';
import type { ChangeSize, ProcessRevision, ProcessState } from './process-state.ts';
import { fullId } from './local-git.ts';
import type { RunFacts } from './report.ts';

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const ADAPTER_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
// A member name of a client format as a structure reading names it: dotted names, or `(other)`.
const MEMBER_PART = '(?:[A-Za-z_][A-Za-z0-9_]{0,63}|\\(other\\))';
const MEMBER = new RegExp(`^${MEMBER_PART}(?:\\.${MEMBER_PART}){0,7}$`, 'u');
const EVENT_ID = /^[0-9a-f]{64}$/u;
const GAP_KEY =
  /^(?:usage|cost|time|attribution|source)\/(?:unknown_format_version|invalid_record|missing_usage|missing_cost|missing_price|missing_time|missing_source|missing_cut)$/u;
const PHASE = /^[a-z][a-z0-9_-]{0,63}$/u;
// A model id as the observer-event schema admits it.
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._\[\]-]{0,127}$/u;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u;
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
const LEVELS = ['tests', 'tests + review'] as const;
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
export const COST_PARTS = [...PARTS, 'architect', 'worker'] as const;
const LINKS = ['cut', 'no_spec', 'unknown', 'conflicting'] as const;
const SUBJECTS = ['amendment', 'late_question'] as const;
const CLASSES = ['avoidable', 'unavoidable', 'unknown'] as const;

function fail(where: string): never {
  throw new TypeError(`report input: ${where} has the wrong type or value`);
}

type Plain = Readonly<Record<string, unknown>>;

// The value of an own enumerable data property, read once through its descriptor.
function dataValue(holder: object, key: string | number, where: string): unknown {
  const property = Object.getOwnPropertyDescriptor(holder, key);
  if (property === undefined || !Object.hasOwn(property, 'value') || property.enumerable !== true)
    fail(where);
  return property.value;
}

/**
 * A plain record, copied: an object whose prototype is `Object.prototype` or `null` (so no `Date`,
 * `Map`, class instance or array), whose own keys are all strings and whose own properties are all
 * enumerable data properties. Each value is read once into a fresh object; keys become own data
 * properties of the copy, so a key such as `constructor` stays a key like any other.
 */
function plain(value: unknown, where: string): Plain {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(where);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) fail(where);
  const entries: [string, unknown][] = [];
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') fail(where);
    entries.push([key, dataValue(value, key, where)]);
  }
  return Object.fromEntries(entries);
}

/**
 * A plain list, copied: an `Array` (prototype `Array.prototype`) whose own keys are exactly its
 * indices below `length` and `length` itself, each index an enumerable data property; each item is
 * read once, passed through `copy` (which checks it and returns its own copy) into a fresh array.
 */
function list<T>(value: unknown, copy: (item: unknown, where: string) => T, where: string): T[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) fail(where);
  const length = dataValueOrLength(value, where);
  // The own keys must be exactly `length` and the canonical indices below it: each key one of them,
  // none twice, and as many as there are.
  const keys = Reflect.ownKeys(value);
  const expected = new Set<string>(['length']);
  for (let index = 0; index < length; index++) expected.add(`${index}`);
  const seen = new Set<string>();
  for (const key of keys) {
    if (typeof key !== 'string' || !expected.has(key) || seen.has(key)) fail(where);
    seen.add(key);
  }
  if (seen.size !== expected.size) fail(where);
  const items: T[] = [];
  for (let index = 0; index < length; index++)
    items.push(copy(dataValue(value, index, where), `${where}[${index}]`));
  return items;
}
// An array's `length` is a non-enumerable own data property.
function dataValueOrLength(value: object, where: string): number {
  const property = Object.getOwnPropertyDescriptor(value, 'length');
  if (property === undefined || !Object.hasOwn(property, 'value')) fail(where);
  const length = property.value;
  if (!isCount(length)) fail(where);
  return length;
}

// A record of exactly these members, copied.
function object(value: unknown, keys: readonly string[], where: string): Plain {
  const record = plain(value, where);
  const own = Object.keys(record);
  if (own.length !== keys.length || !keys.every((key) => Object.hasOwn(record, key))) fail(where);
  return record;
}

function objectWithOptional(
  value: unknown,
  required: readonly string[],
  optional: readonly string[],
  where: string,
): Plain {
  const record = plain(value, where);
  const allowed = new Set([...required, ...optional]);
  const own = Object.keys(record);
  if (!required.every((key) => Object.hasOwn(record, key)) || !own.every((key) => allowed.has(key)))
    fail(where);
  return record;
}

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
function count(value: unknown, where: string): number {
  if (!isCount(value)) fail(where);
  return value;
}
function seconds(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) fail(where);
  return value;
}
function oneOf<T>(value: unknown, allowed: readonly T[], where: string): T {
  if (!(allowed as readonly unknown[]).includes(value)) fail(where);
  return value as T;
}
function text(value: unknown, pattern: RegExp, where: string): string {
  if (typeof value !== 'string' || !pattern.test(value)) fail(where);
  return value;
}
function bool(value: unknown, where: string): boolean {
  if (value !== true && value !== false) fail(where);
  return value;
}
function nano(value: unknown, where: string): bigint | null {
  if (value !== null && (typeof value !== 'bigint' || value < 0n)) fail(where);
  return value;
}
function share(value: unknown, where: string): number | null {
  if (value !== null && (!isCount(value) || value > 1_000_000)) fail(where);
  return value;
}

// A record whose keys pass a test and whose values a copier checks, copied.
function record<T>(
  value: unknown,
  key: (name: string) => boolean,
  copy: (item: unknown, where: string) => T,
  where: string,
): Record<string, T> {
  const entries: [string, T][] = [];
  for (const [name, item] of Object.entries(plain(value, where))) {
    if (!key(name)) fail(where);
    entries.push([name, copy(item, `${where}.${name}`)]);
  }
  return Object.fromEntries(entries);
}
const gapCounts = (value: unknown, where: string) =>
  record(value, (name) => GAP_KEY.test(name), count, where);
const identifiers = (value: unknown, pattern: RegExp, where: string) =>
  list(value, (item, at) => text(item, pattern, at), where);

/** A valuation total exactly as `sumValuations` returns it, copied. */
export function copyTotal(value: unknown, where: string): ValuationTotal {
  const total = object(
    value,
    ['valued', 'gaps', 'method', 'minNano', 'maxNano', 'longContextPossible'],
    where,
  );
  const gaps = object(total.gaps, VALUATION_GAPS, `${where}.gaps`);
  return {
    valued: count(total.valued, `${where}.valued`),
    gaps: Object.fromEntries(
      VALUATION_GAPS.map((reason) => [reason, count(gaps[reason], `${where}.gaps.${reason}`)]),
    ) as ValuationTotal['gaps'],
    method: oneOf(
      total.method,
      ['exact', 'interval', 'upper', 'lower', null] as const,
      `${where}.method`,
    ),
    minNano: nano(total.minNano, `${where}.minNano`),
    maxNano: nano(total.maxNano, `${where}.maxNano`),
    longContextPossible: count(total.longContextPossible, `${where}.longContextPossible`),
  };
}

function copyFigure(value: unknown, where: string): Analysis['costPerCheckedDelivery'] {
  const figure = object(value, ['deliveries', 'total', 'perDelivery'], where);
  let perDelivery: { minNano: bigint | null; maxNano: bigint | null } | null = null;
  if (figure.perDelivery !== null) {
    const per = object(figure.perDelivery, ['minNano', 'maxNano'], `${where}.perDelivery`);
    perDelivery = {
      minNano: nano(per.minNano, `${where}.perDelivery.minNano`),
      maxNano: nano(per.maxNano, `${where}.perDelivery.maxNano`),
    };
  }
  return {
    deliveries: count(figure.deliveries, `${where}.deliveries`),
    total: copyTotal(figure.total, `${where}.total`),
    perDelivery,
  };
}

function partShares<T extends string>(value: unknown, where: string, parts: readonly T[]) {
  const shares = object(value, parts, where);
  return Object.fromEntries(
    parts.map((part) => [part, share(shares[part], `${where}.${part}`)]),
  ) as Readonly<Record<T, number | null>>;
}

function stateFields(state: Plain, where: string): ProcessState {
  return {
    commit: text(state.commit, fullId, where),
    groups: record(
      state.groups,
      (name) => /^[a-z][a-z0-9-]{0,31}$/u.test(name),
      (digest, at) => (digest === null ? null : text(digest, EVENT_ID, at)),
      where,
    ),
  };
}

function copyState(value: unknown, where: string): ProcessState | null {
  return value === null ? null : stateFields(object(value, ['commit', 'groups'], where), where);
}

function copySize(value: unknown, where: string): ChangeSize {
  const size = object(value, ['files', 'additions', 'deletions'], where);
  if ((size.additions === null) !== (size.deletions === null)) fail(where);
  return {
    files: count(size.files, where),
    additions: size.additions === null ? null : count(size.additions, where),
    deletions: size.deletions === null ? null : count(size.deletions, where),
  };
}

/** The Git snapshot passed to analysis has the same allowed fields as the report. */
export function copyHistory(value: unknown): readonly ProcessRevision[] {
  return list(
    value,
    (item, where) => {
      const entry = object(item, ['commit', 'groups', 'size'], where);
      return {
        ...stateFields(entry, where),
        size: entry.size === null ? null : copySize(entry.size, where),
      };
    },
    'history',
  );
}

function copyProcessFacts(value: unknown, where: string): ProcessFacts {
  const facts = objectWithOptional(
    value,
    ['roles', 'startedAt', 'mergedAt', 'comparisonAt', 'size', 'atStart', 'atMerge'],
    ['confirmedAt', 'mergedFromQueue'],
    where,
  );
  return {
    roles: list(
      facts.roles,
      (item, at) => {
        const run = object(item, ['role', 'client', 'model', 'effort'], at);
        return {
          role: run.role === null ? null : text(run.role, IDENTIFIER, at),
          client: run.client === null ? null : text(run.client, PHASE, at),
          model: run.model === null ? null : text(run.model, MODEL, at),
          effort: run.effort === null ? null : text(run.effort, PHASE, at),
        };
      },
      where,
    ),
    startedAt: facts.startedAt === null ? null : text(facts.startedAt, TIMESTAMP, where),
    mergedAt: facts.mergedAt === null ? null : text(facts.mergedAt, TIMESTAMP, where),
    ...(Object.hasOwn(facts, 'confirmedAt') && {
      confirmedAt: text(facts.confirmedAt, TIMESTAMP, where),
    }),
    ...(Object.hasOwn(facts, 'mergedFromQueue') && {
      mergedFromQueue: bool(facts.mergedFromQueue, where),
    }),
    comparisonAt: facts.comparisonAt === null ? null : text(facts.comparisonAt, TIMESTAMP, where),
    size: facts.size === null ? null : copySize(facts.size, where),
    atStart: copyState(facts.atStart, where),
    atMerge: copyState(facts.atMerge, where),
  };
}

function copyDelivery(value: unknown, where: string): DeliveryAnalysis {
  const item = object(
    value,
    [
      'delivery',
      'processFacts',
      'judgement',
      'cost',
      'costByPart',
      'costShares',
      'secondsByPhase',
      'turnSecondsByRole',
      'waitSecondsByReason',
      'timeShares',
      'openSpans',
      'interventions',
      'origin',
      'coverage',
    ],
    where,
  );
  const levelled = Object.hasOwn(plain(item.judgement, `${where}.judgement`), 'level');
  const judgement = object(
    item.judgement,
    ['checked', 'reasons', ...(levelled ? ['level'] : [])],
    `${where}.judgement`,
  );
  const parts = object(item.costByPart, COST_PARTS, `${where}.costByPart`);
  const origin = object(item.origin, ['link', 'cut'], `${where}.origin`);
  const link = oneOf(origin.link, LINKS, `${where}.origin.link`);
  const coverage = object(
    item.coverage,
    ['sources', 'gapEvents', 'sessionGapEvents', 'runs', 'gapEventIds', 'complete'],
    `${where}.coverage`,
  );
  return {
    delivery: text(item.delivery, IDENTIFIER, `${where}.delivery`),
    processFacts: copyProcessFacts(item.processFacts, `${where}.processFacts`),
    judgement: {
      checked: bool(judgement.checked, `${where}.judgement.checked`),
      reasons: list(
        judgement.reasons,
        (reason, at) => oneOf(reason, REASONS, at),
        `${where}.judgement.reasons`,
      ),
      ...(levelled ? { level: oneOf(judgement.level, LEVELS, `${where}.judgement.level`) } : {}),
    },
    cost: copyTotal(item.cost, `${where}.cost`),
    costByPart: Object.fromEntries(
      COST_PARTS.map((part) => [
        part,
        parts[part] === null ? null : copyTotal(parts[part], `${where}.costByPart.${part}`),
      ]),
    ) as DeliveryAnalysis['costByPart'],
    costShares: partShares(item.costShares, `${where}.costShares`, COST_PARTS),
    secondsByPhase: record(
      item.secondsByPhase,
      (name) => PHASE.test(name),
      seconds,
      `${where}.secondsByPhase`,
    ),
    turnSecondsByRole: record(
      item.turnSecondsByRole,
      (name) => name === '' || IDENTIFIER.test(name),
      seconds,
      `${where}.turnSecondsByRole`,
    ),
    waitSecondsByReason: record(
      item.waitSecondsByReason,
      (name) => (WAIT as readonly string[]).includes(name),
      seconds,
      `${where}.waitSecondsByReason`,
    ),
    timeShares: partShares(item.timeShares, `${where}.timeShares`, PARTS),
    openSpans: count(item.openSpans, `${where}.openSpans`),
    interventions:
      item.interventions === null
        ? null
        : record(
            item.interventions,
            (name) => (INTERVENTIONS as readonly string[]).includes(name),
            count,
            `${where}.interventions`,
          ),
    origin:
      link === 'cut'
        ? { link, cut: text(origin.cut, IDENTIFIER, `${where}.origin.cut`) }
        : origin.cut === null
          ? { link, cut: null }
          : fail(`${where}.origin.cut`),
    coverage: {
      sources: record(
        coverage.sources,
        (name) => ADAPTER_ID.test(name),
        bool,
        `${where}.coverage.sources`,
      ),
      gapEvents: gapCounts(coverage.gapEvents, `${where}.coverage.gapEvents`),
      sessionGapEvents: gapCounts(coverage.sessionGapEvents, `${where}.coverage.sessionGapEvents`),
      runs: record(
        coverage.runs,
        (name) => IDENTIFIER.test(name),
        (run, at) => {
          const entry = object(run, ['adapters', 'gapEvents'], at);
          return {
            adapters: identifiers(entry.adapters, ADAPTER_ID, `${at}.adapters`),
            gapEvents: gapCounts(entry.gapEvents, `${at}.gapEvents`),
          };
        },
        `${where}.coverage.runs`,
      ),
      gapEventIds: identifiers(coverage.gapEventIds, EVENT_ID, `${where}.coverage.gapEventIds`),
      complete: bool(coverage.complete, `${where}.coverage.complete`),
    },
  };
}

function copyCut(value: unknown, where: string): CutAnalysis {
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
  const runs = object(
    cut.runs,
    ['closed', 'open', 'untimedEdges', 'unpairedEdges', 'seconds'],
    `${where}.runs`,
  );
  const amendments = object(cut.amendments, SUBJECTS, `${where}.amendments`);
  const coverage = object(
    cut.coverage,
    ['gapEvents', 'openSpans', 'untimedSpanEdges', 'unpairedSpanEdges', 'complete'],
    `${where}.coverage`,
  );
  return {
    cut: text(cut.cut, IDENTIFIER, `${where}.cut`),
    runs: {
      closed: count(runs.closed, `${where}.runs.closed`),
      open: count(runs.open, `${where}.runs.open`),
      untimedEdges: count(runs.untimedEdges, `${where}.runs.untimedEdges`),
      unpairedEdges: count(runs.unpairedEdges, `${where}.runs.unpairedEdges`),
      seconds: seconds(runs.seconds, `${where}.runs.seconds`),
    },
    secondsByRole: record(
      cut.secondsByRole,
      (name) => IDENTIFIER.test(name),
      seconds,
      `${where}.secondsByRole`,
    ),
    secondsWithoutRole: seconds(cut.secondsWithoutRole, `${where}.secondsWithoutRole`),
    usage: copyTotal(cut.usage, `${where}.usage`),
    amendments: Object.fromEntries(
      SUBJECTS.map((subject) => {
        const classes = object(amendments[subject], CLASSES, `${where}.amendments.${subject}`);
        return [
          subject,
          Object.fromEntries(
            CLASSES.map((name) => [
              name,
              count(classes[name], `${where}.amendments.${subject}.${name}`),
            ]),
          ),
        ];
      }),
    ) as CutAnalysis['amendments'],
    deliveries: identifiers(cut.deliveries, IDENTIFIER, `${where}.deliveries`),
    coverage: {
      gapEvents: gapCounts(coverage.gapEvents, `${where}.coverage.gapEvents`),
      openSpans: count(coverage.openSpans, `${where}.coverage.openSpans`),
      untimedSpanEdges: count(coverage.untimedSpanEdges, `${where}.coverage.untimedSpanEdges`),
      unpairedSpanEdges: count(coverage.unpairedSpanEdges, `${where}.coverage.unpairedSpanEdges`),
      complete: bool(coverage.complete, `${where}.coverage.complete`),
    },
  };
}

/** An analysis exactly as `analyze` returns it, copied. */
export function copyAnalysis(value: unknown): Analysis {
  const analysis = objectWithOptional(
    value,
    [
      'mainLine',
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
      'unlistedModels',
    ],
    ['undecidableSharedUsage'],
    'analysis',
  );
  const deliveries = list(analysis.deliveries, copyDelivery, 'analysis.deliveries');
  if (new Set(deliveries.map((item) => item.delivery)).size !== deliveries.length)
    fail('analysis.deliveries');
  const undecidableSharedUsage = Object.hasOwn(analysis, 'undecidableSharedUsage')
    ? count(analysis.undecidableSharedUsage, 'analysis.undecidableSharedUsage')
    : undefined;
  return {
    mainLine: identifiers(analysis.mainLine, fullId, 'analysis.mainLine'),
    deliveries,
    costPerCheckedDelivery: copyFigure(
      analysis.costPerCheckedDelivery,
      'analysis.costPerCheckedDelivery',
    ),
    fullCostPerSuccessfulDelivery: copyFigure(
      analysis.fullCostPerSuccessfulDelivery,
      'analysis.fullCostPerSuccessfulDelivery',
    ),
    unattributed: copyTotal(analysis.unattributed, 'analysis.unattributed'),
    supersededAttempts: count(analysis.supersededAttempts, 'analysis.supersededAttempts'),
    usageWithoutBasis: count(analysis.usageWithoutBasis, 'analysis.usageWithoutBasis'),
    refusedLines: count(analysis.refusedLines, 'analysis.refusedLines'),
    duplicateEvents: count(analysis.duplicateEvents, 'analysis.duplicateEvents'),
    conflictingEventIds: count(analysis.conflictingEventIds, 'analysis.conflictingEventIds'),
    cuts: list(analysis.cuts, copyCut, 'analysis.cuts'),
    missingCutRecords: count(analysis.missingCutRecords, 'analysis.missingCutRecords'),
    unlistedModels: record(
      analysis.unlistedModels,
      (name) => MODEL.test(name),
      count,
      'analysis.unlistedModels',
    ),
    ...(undecidableSharedUsage === undefined ? {} : { undecidableSharedUsage }),
  };
}

/** The facts of a run exactly (counts, a collector status and adapter ids), copied. */
export function copyRun(value: unknown): RunFacts | null {
  if (value === null) return null;
  const run = object(
    value,
    [
      'collect',
      'sources',
      'sessions',
      'merges',
      'routerResultsAwaitingBinding',
      'olderReadingKept',
    ],
    'run',
  );
  const sources = list(
    run.sources,
    (item, at) => {
      const source = object(
        item,
        ['adapter', 'read', 'refused', 'lines', 'outside', 'outsideMembers'],
        at,
      );
      const members = list(
        source.outsideMembers,
        (name, where) => text(name, MEMBER, where),
        `${at}.outsideMembers`,
      );
      if (members.some((name, index) => index > 0 && !(members[index - 1]! < name)))
        fail(`${at}.outsideMembers`);
      // Members are named only for lines outside the reading, and those lie within the lines judged.
      if (
        (source.outside as number) > (source.lines as number) ||
        (members.length > 0 && source.outside === 0)
      )
        fail(`${at}.outside`);
      return {
        adapter: text(source.adapter, ADAPTER_ID, `${at}.adapter`),
        read: count(source.read, `${at}.read`),
        refused: count(source.refused, `${at}.refused`),
        lines: count(source.lines, `${at}.lines`),
        outside: count(source.outside, `${at}.outside`),
        outsideMembers: members,
      };
    },
    'run.sources',
  );
  if (new Set(sources.map((item) => item.adapter)).size !== sources.length) fail('run.sources');
  const sessions = object(run.sessions, ['placed', 'unplaced'], 'run.sessions');
  const merges = object(run.merges, ['delivered', 'unregistered'], 'run.merges');
  return {
    collect: oneOf(run.collect, COLLECT, 'run.collect'),
    sources,
    sessions: {
      placed: count(sessions.placed, 'run.sessions.placed'),
      unplaced: count(sessions.unplaced, 'run.sessions.unplaced'),
    },
    merges: {
      delivered: count(merges.delivered, 'run.merges.delivered'),
      unregistered: count(merges.unregistered, 'run.merges.unregistered'),
    },
    routerResultsAwaitingBinding: count(
      run.routerResultsAwaitingBinding,
      'run.routerResultsAwaitingBinding',
    ),
    olderReadingKept: count(run.olderReadingKept, 'run.olderReadingKept'),
  };
}

/** A list of journal lines, copied: a plain list of strings (no subclass, getter or extra key). */
export const readJournalLines = (value: unknown, where: string): readonly string[] =>
  list(
    value,
    (line, at) => {
      if (typeof line !== 'string') fail(at);
      return line;
    },
    where,
  );

/**
 * The whole report input, copied once: the outer record plain data with exactly its members, each
 * read once and checked by its exact type (the stream, a count, a UTC time, a plain list of lines,
 * the analysis and the run as above). The report reads only this snapshot, which no caller holds.
 */
export function readReportInput(value: unknown): Readonly<{
  analysis: Analysis;
  journalLines: readonly string[];
  stream: 'operational' | 'evaluation';
  otherStreamEntries: number;
  observedAt: string;
  run: RunFacts | null;
}> {
  const input = object(
    value,
    ['analysis', 'journalLines', 'stream', 'otherStreamEntries', 'observedAt', 'run'],
    'input',
  );
  return Object.freeze({
    analysis: copyAnalysis(input.analysis),
    journalLines: readJournalLines(input.journalLines, 'input.journalLines'),
    stream: oneOf(input.stream, ['operational', 'evaluation'] as const, 'input.stream'),
    otherStreamEntries: count(input.otherStreamEntries, 'input.otherStreamEntries'),
    observedAt: text(input.observedAt, TIMESTAMP, 'input.observedAt'),
    run: copyRun(input.run),
  });
}
