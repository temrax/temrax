// The page of `temrax ui` says what the observation report says and draws every value as text. Every
// name and value is invented.
import assert from 'node:assert/strict';
import { proofFor } from './support/observe-outcome.ts';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import {
  analysisEvents,
  analyze,
  buildReport,
  mergedWithRouterApprovalPredicate,
  type UsageMeasurement,
} from '@temrax/observer';
import { resolveConfig, reviewSettings, workSettings } from '@temrax/core/config';
import { reasonCodes } from '@temrax/gate';
import { checkCatalog } from '@temrax/pricing';
import {
  readJournalEntry,
  type JournalEntry,
  readObserverEvent,
  type ObserverEvent,
} from '@temrax/schema/observer-event';
import {
  event,
  journal,
  reviewRound,
  routerResult,
  sha256,
} from '../../observer/test/support/events.ts';
import {
  costModel,
  type Amount,
  type CostModel,
  type Outcome,
  type Setup,
} from '../src/ui/cost-model.ts';
import type { ConfigHistory } from '../src/ui/config-history.ts';
import { renderPage, type PageData } from '../src/ui/page.ts';
import schemaV1 from '../../schema/verify-result-v1.schema.json' with { type: 'json' };
import schemaV2 from '../../schema/verify-result-v2.schema.json' with { type: 'json' };
import { dataOf } from './support/page.ts';

const PAGE = new URL('../src/ui/page/', import.meta.url);
const read = (name: string) => readFileSync(new URL(name, PAGE), 'utf8');

interface Total {
  readonly valued: number;
  readonly method: string | null;
  readonly min: bigint | null;
  readonly max: bigint | null;
  readonly gaps: Readonly<Record<string, number>>;
}
interface PageFigures {
  totalOf(amounts: readonly Amount[]): Total;
  money(total: Total): string | null;
  select(model: CostModel, filters: object, now: number): object;
  openRoles(outcome: Outcome): readonly string[];
  mergedByHand(outcome: Outcome): boolean;
  fetchHeads(outcome: Outcome, outcomes: readonly Outcome[]): string;
  timingOf(outcome: Outcome): { readonly state: string };
  linesOf(
    outcome: Outcome,
    matrix?: CostModel['matrix'],
  ): readonly {
    readonly role: string;
    readonly name: string | null;
    readonly entry: Outcome['work'][number] | null;
    readonly gap: 'unused' | 'cost' | 'unrecorded' | null;
    readonly why: string | null;
  }[];
  figuresOf(selection: object): Record<'allIn' | 'direct' | 'total' | 'unbound', Total> & {
    readonly unsure: number;
    readonly measured: { readonly count: number; readonly verified: number; readonly allIn: Total };
  };
  setupsOf(outcomes: readonly Outcome[]): readonly {
    readonly implementer: Outcome['implementer'];
    readonly landed: number;
    readonly verified: number;
    readonly total: Total;
    /** What the rows are ranked by, `null` with too few verified outcomes. */
    readonly size: bigint | null;
  }[];
  summaryOf(
    outcomes: readonly Outcome[],
  ): Record<
    'time' | 'reviews' | 'clean' | 'findings',
    { readonly count: number; readonly value: number | null }
  >;
  around(outcomes: readonly Outcome[], moment: number, length: number): readonly Outcome[][];
  rolesOf(outcomes: readonly Outcome[]): readonly {
    readonly role: string;
    readonly total: Total;
    readonly setups: readonly { readonly setup: Setup; readonly total: Total }[];
  }[];
}
const page: PageFigures = runInNewContext(
  `${read('figures.js')};({ totalOf, money, select, openRoles, mergedByHand, fetchHeads, timingOf, linesOf, figuresOf, setupsOf, summaryOf, around, rolesOf })`,
);

test('Enterprise pull links use the chosen host and public projects keep their links', () => {
  for (const githubHost of ['source.example.org', 'org.ghe.com', undefined]) {
    const href = runInNewContext(
      read('detail.js') + "\nlinksOf({pullRequest:7},{id:'cost'}).children[1].attr.href",
      {
        COST: null,
        DATA: { project: { github: 'toy/team', githubHost } },
        h: (tag: string, attr: unknown, ...children: unknown[]) => ({ tag, attr, children }),
      },
    );
    assert.equal(href, 'https://' + (githubHost ?? 'github.com') + '/toy/team/pull/7');
  }
});

const FACTS = {
  format: 'temrax-ui/1',
  generatedAt: '2026-02-01T00:00:00.000Z',
  project: { name: 'toy', github: null },
  journal: { state: 'collected', code: null, message: null, lastCollection: null },
  cost: null,
} as const satisfies PageData;

/** The record as version 2 writes it, with the effort of the call. */
function withEffort(item: ObserverEvent, effort: string): ObserverEvent {
  if (item.kind !== 'usage' || item.schemaVersion !== 1) return item;
  const { source, payload, context } = item;
  const session = source.adapter === 'claude-transcript';
  return readObserverEvent(
    JSON.stringify({
      ...item,
      schemaVersion: 2,
      source: { ...source, clientVersion: null, ...(session && { formatVersion: 'structure-1' }) },
      context: session ? { ...context, client: 'claude-code', session: 'a'.repeat(64) } : context,
      payload: {
        ...{ ...payload, effort },
        ...{ contextWindow: null, contextTokens: null, cacheWriteTiers: null },
      },
    }),
  );
}

/** A small journal and its report. `more` adds what a test needs beside it. */
function view(more: readonly ObserverEvent[] = [], priceSecond = false) {
  const usage = (delivery: string | null, model: string, input: number, cacheWrite: number) =>
    event(
      'usage',
      {
        provider: 'anthropic',
        model,
        billing: null,
        tokens: { input, cachedInput: 0, cacheWrite, output: 0, reasoning: null },
      },
      {
        adapter: 'claude-transcript',
        at: '2026-01-02T09:00:00Z',
        context: delivery === null ? {} : { delivery, role: 'author' },
      },
    );
  const approval = {
    operation: 'review',
    status: 'finished',
    verdict: 'approve',
    findings: { blocker: 0, major: 0, minor: 1 },
  } as const;
  const attempt = { model: 'invented-reviewer', input: 7, output: 3, recordedUsd: null };
  const lines = journal([
    // An upper bound beside an exact amount, and usage without a price.
    usage('TOY.1', 'invented-author', 1_000_001, 0),
    usage('TOY.1', 'invented-unpriced', 5, 0),
    ...routerResult('one', approval, [attempt], { delivery: 'TOY.1' }).map((item) =>
      withEffort(item, 'xhigh'),
    ),
    // The cache write's rate is not certain, so the amount has a range.
    withEffort(usage('TOY.2', 'invented-author', 700_002, 700_001), 'high'),
    withEffort(usage('TOY.2', 'invented-author', 9, 0), 'low'),
    ...routerResult('two', approval, [], { delivery: 'TOY.2' }),
    // Landed without a review, and nothing has a price.
    usage('TOY.3', 'invented-unpriced', 9, 0),
    // Still open, exact, and half of it by each of two setups.
    withEffort(usage('TOY.4', 'invented-author', 1_000_000, 0), 'high'),
    withEffort(usage('TOY.4', 'invented-author', 1_000_000, 0), 'low'),
    usage(null, 'invented-author', 300, 0),
    usage(null, 'invented-unpriced', 1, 0),
    ...more,
  ]);
  const rates = {
    ...{ source: 'https://example.invalid/prices', retrievedAt: '2026-01-02' },
    ...{ inputPerMillion: 3, outputPerMillion: 15, reasoningPerMillion: 15 },
    cachedInputPerMillion: 0.3,
  };
  const catalog = checkCatalog({
    schemaVersion: 1,
    models: {
      'invented-author': {
        ...rates,
        provider: 'anthropic',
        cacheWrite5mPerMillion: 3.75,
        cacheWrite1hPerMillion: 6,
      },
      ...(priceSecond
        ? {
            'invented-unpriced': {
              ...rates,
              provider: 'anthropic',
              inputPerMillion: 900000,
              cacheWrite5mPerMillion: 3.75,
              cacheWrite1hPerMillion: 6,
            },
          }
        : {}),
      'invented-reviewer': {
        ...rates,
        provider: 'openai',
        containerSmallPerSession: 0,
        cacheWrite30mPerMillion: 2.5,
        cacheWrite12hPerMillion: 5,
        longContext: {
          thresholdInputTokens: 1_000_000,
          inputPerMillion: 6,
          cachedInputPerMillion: 0.6,
          cacheWrite30mPerMillion: 5,
          cacheWrite12hPerMillion: 10,
          outputPerMillion: 30,
        },
      },
    },
  });
  const deliveries = ['TOY.1', 'TOY.2', 'TOY.3'].map((delivery, index) => ({
    delivery,
    merges: [
      {
        delivery,
        commit: `${index + 1}`.repeat(40),
        tree: `${index + 4}`.repeat(40),
        mergedAt: `2026-01-1${index}T10:00:00.000Z`,
        pullRequest: index + 11,
      },
    ],
  }));
  const measurements = new Map<string, UsageMeasurement>();
  const analysis = analyze(
    {
      journalLines: lines,
      attribution: { attributed: [] },
      deliveries,
      predicate: mergedWithRouterApprovalPredicate,
      catalog,
      expectedSources: ['claude-transcript'],
    },
    measurements,
  );
  const report = buildReport({
    analysis,
    journalLines: lines,
    stream: 'operational',
    otherStreamEntries: 0,
    observedAt: '2026-02-01T00:00:02.000Z',
    run: null,
  });
  const profile = { id: 'toy', provider: 'openai', family: 'toy', effort: 'xhigh' } as const;
  const defaults = resolveConfig();
  const config = {
    ...defaults,
    models: [{ ...profile, model: 'invented-reviewer' }],
    router: { ...defaults.router, assignments: [{ role: 'review', profiles: ['toy'] }] },
  } as typeof defaults;
  const stored = {
    landingProofs: new Map(
      deliveries.slice(0, 2).map(({ merges }) => {
        const { commit, tree } = merges[0]!;
        return [
          commit,
          {
            state: 'verified' as const,
            record: proofFor({ base: 'b'.repeat(40), head: commit, tree }, true),
          },
        ];
      }),
    ),
    proofsSince: '2026-01-01T00:00:00Z',
    decisions: [],
    refused: [],
    runs: null,
  };
  const none = { unfetched: 0, headless: new Set<number>(), unnamed: [] };
  return { report, analysis, measurements, lines, deliveries, ...stored, config, ...none };
}

/** Each kind of record was read and names no run. */
const NOTHING_USED = {
  worker: 'unused',
  qa: 'unused',
  review: 'unused',
  other: 'unused',
} as const;
const ALL = { period: 'all', result: '', implementer: '', reviewer: '', search: '' };
const usd = (nano: bigint | null) =>
  nano === null
    ? null
    : `${nano / 1_000_000_000n}.${String(nano % 1_000_000_000n).padStart(9, '0')}`;
const ends = (total: Total) => ({ minUsd: usd(total.min), maxUsd: usd(total.max) });
const whole = (total: Total) => ({
  ...ends(total),
  ...{ valued: total.valued, method: total.method, gaps: { ...total.gaps } },
});
const reported = ({ minUsd, maxUsd, valued, method, gaps }: ReturnType<typeof whole>) => ({
  ...{ minUsd, maxUsd, valued, method, gaps: { ...gaps } },
});

test('the page adds up to the figures of the report for the same journal', () => {
  const { report, ...rest } = view();
  const model = costModel({ report, ...rest });
  const figures = page.figuresOf(page.select(model, ALL, 0));
  const { fullCostPerSuccessfulDelivery: full, costPerCheckedDelivery: direct } = report.figures;
  assert.deepEqual(ends(figures.allIn), full.perDelivery);
  assert.deepEqual(ends(figures.direct), direct.perDelivery);
  assert.deepEqual(whole(figures.total), reported(full.total));
  assert.deepEqual(whole(figures.unbound), reported(report.figures.unattributed));

  const rows = model.outcomes.map((item) => [item.id, page.totalOf([item.cost]), item] as const);
  for (const [id, total, item] of rows) {
    assert.deepEqual(
      whole(total),
      reported(report.deliveries.find((other) => other.delivery === id)!.cost),
    );
    assert.deepEqual(page.totalOf(item.work.flatMap((entry) => entry.cost ?? [])), total);
  }
  // Unknown is no amount, a bound says so, and a range is rounded outward.
  assert.deepEqual(
    rows.map(([id, total, item]) => [id, item.state, page.money(total), Object.keys(total.gaps)]),
    [
      ['TOY.1', 'verified', '≤ 3.01', ['model_not_in_catalog']],
      ['TOY.2', 'verified', '2.62–4.21', []],
      ['TOY.3', 'not_verified', null, ['model_not_in_catalog']],
      ['TOY.4', 'open', '6.00', []],
    ],
  );
});

test('the page asks for the heads of changes that somebody merged by hand, the latest first', () => {
  const [, second, third] = costModel({ ...view(), headless: new Set([12]) }).outcomes as [
    ...[Outcome, Outcome, Outcome],
  ];
  assert.deepEqual([second.headless, third.headless], [true, false]);
  const byHand = (pullRequest: number, day = pullRequest): Outcome => ({
    ...{ ...third, pullRequest, headless: true, implementer: null },
    landedAt: new Date(Date.UTC(2026, 0, day)).toISOString(),
    evidence: { ...third.evidence, gate: [] },
  });
  const change = byHand(1);
  assert.ok(page.mergedByHand(change));
  // Its head or its author is known, or the gate decided it and named the head itself.
  assert.ok(!page.mergedByHand({ ...change, headless: false }));
  assert.ok(!page.mergedByHand({ ...change, implementer: 'several' }));
  const gate = [{ decision: 'merge', reasons: [], digest: null, at: null }];
  assert.ok(!page.mergedByHand({ ...change, evidence: { ...change.evidence, gate } }));

  const others = Array.from({ length: 30 }, (_, index) => byHand(index + 2));
  const numbers = [...Array.from({ length: 19 }, (_, index) => 31 - index), 1];
  const heads = numbers.map((number) => `"refs/pull/${number}/head*:refs/pull/${number}/head*"`);
  assert.equal(
    page.fetchHeads(change, [change, third, ...others]),
    `git fetch origin ${heads.join(' ')}`,
  );
});

test('the page says that a change may be missing only when main got a commit without a name since', () => {
  const whole = view();
  const days = costModel(whole).unbound.flatMap(({ day }) => day ?? []);
  assert.ok(days.length > 0);
  const day = Date.parse(days.toSorted()[0]!);
  const at = (hours: number) => new Date(day + hours * 3_600_000).toISOString();
  const shows = (...unnamed: string[]) => costModel({ ...whole, unnamed }).unnamed;
  assert.deepEqual([shows(), shows(at(-1)), shows(at(-1), at(24))], [false, false, true]);
  // Without such usage nothing is missing that somebody could look for.
  const bound = new Map(
    [...whole.measurements].filter(([, { delivery }]) => delivery !== undefined),
  );
  const nothing = costModel({ ...whole, measurements: bound, unnamed: [at(24)] });
  assert.deepEqual([nothing.unbound.length, nothing.unnamed], [0, false]);
});

test('a project with 200,000 answers from before Temrax gets its page', () => {
  const whole = view();
  const [name] = [...whole.measurements].find(([, { delivery }]) => delivery === undefined)!;
  const line = whole.lines.find((text) => readJournalEntry(text).event.eventId === name)!;
  const entry = readJournalEntry(line);
  const names = Array.from({ length: 200_000 }, (_, index) => sha256(`answer ${index}`));
  const model = costModel({
    ...whole,
    lines: names,
    readEntry: (eventId) => ({ ...entry, event: { ...entry.event, eventId } }) as JournalEntry,
    measurements: new Map(names.map((id) => [id, whole.measurements.get(name)!])),
    unnamed: ['2026-01-03T00:00:00Z'],
  });
  const [day, ...others] = model.unbound;
  assert.deepEqual([day!.cost.valued, others.length, model.unnamed], [200_000, 0, true]);
});

/** What the page's own pieces draw, as text. */
function drawn(script: string, data: object): string {
  const node = () => {
    const self = {
      textContent: '',
      setAttribute() {},
      addEventListener() {},
      append(...children: (string | { textContent: string })[]) {
        for (const child of children)
          self.textContent += typeof child === 'string' ? child : child.textContent;
      },
    };
    return self;
  };
  const document = {
    getElementById: () => ({ textContent: JSON.stringify(data) }),
    createElement: node,
  };
  const pieces = runInNewContext(`${read('parts.js')};[${script}].flat(Infinity)`, { document });
  return [...pieces].flatMap((piece) => piece?.textContent ?? []).join('\n');
}

test('the page says since when it reads, and that another collection is still running', () => {
  const setup = { setUpAt: '2026-06-10T10:00:00.000Z', since: '2026-06-09T10:00:00.000Z' };
  const standing = (journal: object, cost: object | null = { setup: null }) =>
    drawn('standing()', { ...FACTS, journal: { ...FACTS.journal, ...journal }, cost });
  assert.match(
    standing({}, { setup }),
    /\nTemrax was set up on 2026-06-10 UTC\. Sessions last used before 2026-06-09 10:00 UTC are not read\.$/u,
  );
  assert.doesNotMatch(standing({}), /set up/u);
  assert.doesNotMatch(standing({}, null), /set up/u);
  const busy = { state: 'stored', code: 'busy' };
  assert.match(
    standing(busy),
    /still running.*Nothing was stored before, so costs are missing here\./su,
  );
  const last = { ...busy, lastCollection: '2026-06-11T10:00:00.000Z' };
  assert.match(standing(last), /still running.*from 2026-06-11 10:00 UTC\. Run temrax ui again/su);
  assert.match(standing({ ...last, code: 'failed' }), /Not refreshed.*stopped with failed/su);
});

test('the page names what lists the merged pull requests, and only where a change can be missing', () => {
  const words = (unnamed: boolean, github: string | null) =>
    runInNewContext(`${read('figures.js')};${read('outcomes.js')};missingChange()`, {
      ...{ DATA: { cost: { unnamed }, project: { github } } },
      code: (text: string) => text,
    }) as readonly string[] | null;
  const shown = words(true, 'toy-org/toy-repo')?.join('');
  assert.match(shown ?? '', /merged on GitHub is missing here .* gh pr list --state merged/u);
  assert.deepEqual([words(false, 'toy-org/toy-repo'), words(true, null)], [null, null]);
});

test('the page has plain words for every reason to refuse a delivery', () => {
  const words = runInNewContext(`${read('figures.js')};${read('outcomes.js')};REFUSALS`, {
    DATA: { cost: null },
  }) as Readonly<Record<string, string>>;
  const [first, second] = [schemaV1, schemaV2].map((schema) => JSON.stringify(schema));
  const codes = Object.keys(words);
  // The codes of a test run are those of its two formats, and the rest are those of the gate.
  const ofTests = codes.filter((name) => `${first}${second}`.includes(`"${name}"`));
  assert.deepEqual(
    codes.filter((name) => !ofTests.includes(name)).toSorted(),
    [...reasonCodes].toSorted(),
  );
  assert.equal(ofTests.length, 14);
  for (const [name, text] of Object.entries(words))
    assert.ok(/^[A-Z][^_]+\.$/u.test(text), `${name}: ${text}`);

  const why = runInNewContext(`${read('figures.js')};${read('outcomes.js')};whyRefused`, {
    DATA: { cost: null },
  }) as (item: object) => readonly string[];
  const reasons = ['red_evidence', 'a_reason_of_a_newer_gate'];
  assert.deepEqual(
    [...why({ state: 'refused', reasons })],
    ['A test failed.', 'a_reason_of_a_newer_gate'],
  );
});

test('a sum is an upper bound only when nothing in it is unknown', () => {
  const [first, , , open] = costModel(view()).outcomes as [Outcome, Outcome, Outcome, Outcome];
  // The same outcome with every price, and with a QA engineer known as not used.
  const cost = { ...first.cost, gaps: {} };
  const known: Outcome = {
    ...first,
    cost,
    absence: NOTHING_USED,
    complete: true,
    reviewsKept: true,
  };
  const figures = (...outcomes: Outcome[]) => page.figuresOf({ outcomes, unbound: [] });
  const shown = (...outcomes: Outcome[]) => {
    const { allIn, unsure, measured } = figures(...outcomes);
    return [page.money(allIn), unsure, measured.count, measured.verified];
  };
  assert.deepEqual(shown(known, known), ['≤ 3.01', 0, 2, 2]);
  assert.deepEqual(shown(known, first), ['3.01', 1, 1, 1]);
  // Nothing says whether QA ran, so its cost may be missing.
  assert.deepEqual(shown(known, { ...known, absence: { ...NOTHING_USED, qa: 'earlier' } }), [
    '3.01',
    1,
    1,
    1,
  ]);
  // The figure over the measured outcomes leaves the others out, and what they cost.
  const mixed = figures(known, known, open);
  assert.equal(page.money(mixed.measured.allIn), '≤ 3.01');
  assert.equal(page.money(mixed.allIn), '6.01');
});

test('the rows of the setups and of the roles each add up to the total of the report', () => {
  const { report, ...rest } = view();
  const { outcomes } = costModel({ report, ...rest });
  const setups = [...page.setupsOf(outcomes)];
  const roles = [...page.rolesOf(outcomes)];
  const { maxUsd, valued, gaps, method } = report.figures.fullCostPerSuccessfulDelivery.total;
  // The bound makes the whole a bound, so the upper end is the one that all rows share.
  assert.equal(method, 'upper');
  for (const rows of [setups, roles, roles.flatMap(({ setups: own }) => [...own])]) {
    const totals = rows.map((row) => row.total);
    assert.equal(usd(totals.reduce((sum, { max }) => sum + (max ?? 0n), 0n)), maxUsd);
    assert.equal(
      totals.reduce((sum, total) => sum + total.valued, 0),
      valued,
    );
    const missing = totals.map((total) => total.gaps.model_not_in_catalog ?? 0);
    assert.equal(
      missing.reduce((sum, count) => sum + count, 0),
      gaps.model_not_in_catalog,
    );
  }
  assert.deepEqual(
    setups.map(({ implementer, landed, verified }) => [implementer, landed, verified]),
    [
      ['several', 2, 2],
      [{ model: 'invented-unpriced', effort: null }, 1, 0],
      ['several', 0, 0],
    ],
  );
});

test('attribution follows each participating implementer setup, including its effort', () => {
  const { report, ...rest } = view();
  const model = costModel({ report, ...rest });
  const [first, second, third, open] = model.outcomes as [Outcome, Outcome, Outcome, Outcome];
  // The first has two models, the second two efforts of the same model.
  assert.equal(first.implementer, 'several');
  assert.equal(second.implementer, 'several');
  // The only implementer counts, with or without a price.
  assert.deepEqual(third.implementer, { model: 'invented-unpriced', effort: null });
  assert.equal(open.implementer, 'several');
  // The review names no reviewer itself. The call behind the same result does.
  const reviewer = { model: 'invented-reviewer', effort: 'xhigh' };
  assert.deepEqual(first.evidence.reviews[0]?.reviewer, reviewer);
  assert.equal(second.evidence.reviews[0]?.reviewer, null);
  assert.deepEqual(model.current, [{ role: 'review', name: 'review', ...reviewer }]);
  // The reviewer of one author's work is set as well.
  const own = { model: 'invented-second', effort: 'low' };
  const other = { model: 'invented-third', effort: 'high' };
  const { config } = rest;
  const profile = { ...config.models.find(({ model: name }) => name === reviewer.model)!, ...own };
  const more = {
    ...{ ...config, schemaVersion: 10 },
    models: [
      ...config.models,
      { ...profile, id: 'second' },
      { ...profile, ...other, id: 'third', family: 'other' },
    ],
    review: {
      ...reviewSettings(config),
      writtenBy: [
        { role: 'review', family: 'toy', profiles: ['second', config.models[0]!.id] },
        { role: 'review', family: 'other', profiles: ['third', 'second'] },
      ],
    },
    work: workSettings(config),
  } as unknown as typeof config;
  assert.deepEqual(costModel({ report, ...rest, config: more }).current, [
    ...[reviewer, own, other].map((setup) => ({ role: 'review', name: 'review', ...setup })),
  ]);
  // Two verified outcomes are too few for a figure, three are enough.
  const sizeFor = (...items: Outcome[]) => page.setupsOf(items)[0]!.size;
  const single = {
    ...second,
    implementer: { model: 'invented-author', effort: 'high' },
    level: 'tests + review' as const,
  };
  assert.equal(sizeFor(single, single), null);
  assert.equal(sizeFor(single, single, single), BigInt(second.cost.max));
  assert.equal(sizeFor(second, second, second), null);
});

/** The stored record of a review or a QA plan, as the reader of the record store returns it. */
function storedRun(
  result: string,
  delivery: string,
  pullRequest: number,
  role: string,
  profile?: { readonly model: string; readonly effort: string },
) {
  const [, record] = reviewRound(
    1,
    delivery,
    '2026-02-01T00:00:00Z',
    'a'.repeat(40),
    'b'.repeat(40),
  );
  assert.ok(record?.schemaVersion === 2 && record.payload.binding);
  const { payload, source } = record;
  const binding = { ...payload.binding!, pullRequest };
  const qa = { operation: 'qa', verdict: null, findings: null, roleState: 'finished' } as const;
  return readObserverEvent(
    JSON.stringify({
      ...record,
      eventId: sha256(`stored-${result}`),
      source: role === 'qa-engineer' ? { ...source, adapter: 'role-result' } : source,
      context: { delivery, role },
      payload: {
        ...{ ...payload, ...(role === 'qa-engineer' && qa), result, binding },
        ...(profile && { profile: { ...payload.profile, ...profile } }),
      },
    }),
  );
}

test('an opened outcome names every role, and its lines add up to the cost in its row', () => {
  const { runs: _, ...rest } = view();
  const events = [
    // The same review as its result with a usage, and one whose usage is not recorded.
    storedRun(sha256('toy-result-one'), 'TOY.1', 11, 'review'),
    storedRun('e'.repeat(64), 'TOY.1', 11, 'second-review'),
    storedRun('f'.repeat(64), 'TOY.2', 12, 'qa-engineer'),
  ];
  const { outcomes, matrix } = costModel({ ...rest, runs: { events, unread: new Set() } });
  const shown = outcomes.map((item) => {
    const lines = [...page.linesOf(item, matrix)];
    const sum = page.totalOf(lines.flatMap(({ entry }) => entry?.cost ?? []));
    assert.deepEqual(sum, page.totalOf([item.cost]));
    const [worked, idle] = [
      lines.filter(({ entry }) => entry),
      lines.filter(({ entry }) => !entry),
    ];
    // What worked stands before what did not.
    assert.deepEqual(lines, [...worked, ...idle]);
    return [
      page.money(sum),
      ...worked.map(({ role, entry, gap }) =>
        [role, entry?.name, entry?.model, entry?.effort, gap].filter(Boolean).join(' '),
      ),
      idle.map(({ role, name, gap, why }) => [name ?? role, gap, why].filter(Boolean).join(' ')),
    ];
  });
  const unsure = ['architect unrecorded architect', 'advisor unrecorded advisor'];
  const clients = [...unsure, 'helper unrecorded helper'];
  assert.deepEqual(shown, [
    [
      ...['≤ 3.01', 'implementer invented-author', 'implementer invented-unpriced'],
      'review review invented-reviewer xhigh',
      'review second-review toy-reviewer high cost',
      // Its pull request is older than the first QA record, so nothing says whether QA ran.
      [...clients, 'qa unrecorded earlier'],
    ],
    [
      ...['2.62–4.21', 'implementer invented-author high', 'implementer invented-author low'],
      'qa qa-engineer toy-reviewer high cost',
      // Its result names no reviewer, no key and no usage.
      'review cost',
      [...clients, 'review unrecorded keyless'],
    ],
    [null, 'implementer invented-unpriced', [...clients, 'review unused']],
    [
      ...['6.00', 'implementer invented-author high', 'implementer invented-author low'],
      [...clients, 'qa unrecorded open', 'review unrecorded open'],
    ],
  ]);
  assert.deepEqual(
    outcomes.map((item) => item.complete),
    [false, false, false, true],
  );

  // No store was read, or one of its records was not readable: then nothing is called unused.
  const unread = { events, unread: new Set(['verdict', 'role-result'] as const) };
  for (const [runs, why] of [[null, 'unread'] as const, [unread, 'damaged'] as const])
    assert.equal(costModel({ ...rest, runs }).outcomes[2]!.absence.review, why);
});

test('the matrix of the configuration decides which lines an outcome has', () => {
  const { config, ...rest } = view();
  const assigned = (role: string) => ({ role, profiles: ['toy'] });
  const roles = ['first-review', 'toy-worker', 'toy-qa', 'second-review'];
  const { matrix, outcomes } = costModel({
    ...rest,
    config: {
      ...{ ...config, schemaVersion: 8 },
      router: { ...config.router, assignments: roles.map(assigned) },
      review: reviewSettings(config),
      work: { ...workSettings(config), roles: ['toy-worker'] },
      qa: { required: [{ role: 'toy-qa', paths: ['toy/'] }] },
    } as typeof config,
  });
  assert.deepEqual(
    matrix.map(({ role, name }) => name ?? role),
    ['architect', 'implementer', 'advisor', 'helper', ...roles],
  );
  const [first] = outcomes as [Outcome];
  const [review] = first.work.filter((entry) => entry.role === 'review');
  const linesWith = (work: Outcome['work'], demanded: Outcome['demanded'] = []) =>
    [...page.linesOf({ ...first, work, demanded, absence: NOTHING_USED }, matrix)].map(
      ({ role, name, gap, why }) => [name ?? role, gap, why].filter(Boolean).join(' '),
    );
  // The key of a worker stands beside the session, since both implement.
  const unsure = [
    ...['architect unrecorded architect', 'implementer unrecorded implementer'],
    ...['toy-worker unused', 'advisor unrecorded advisor', 'helper unrecorded helper'],
  ];
  assert.deepEqual(linesWith([]), [
    ...unsure,
    ...['toy-qa unused', 'first-review unused', 'second-review unused'],
  ]);
  // A further role stands by its name, and one that the gate missed says so.
  const further = { ...review!, role: 'other', name: 'toy-security' } as const;
  const missed = { role: 'review', name: 'second-review' } as const;
  assert.deepEqual(linesWith([{ ...review!, name: 'first-review' }, further], [missed]), [
    ...['first-review', 'toy-security', ...unsure],
    ...['toy-qa unused', 'second-review unrecorded demanded'],
  ]);
});

test('a role that the project did not have when a change landed was not used', () => {
  const { deliveries, config, ...rest } = view();
  const base = 'c'.repeat(40);
  const based = deliveries.map((item) => ({
    ...item,
    merges: item.merges.map((merge) => ({ ...merge, base })),
  }));
  const without = { ...config, router: { ...config.router, assignments: [] } } as typeof config;
  const linesWith = (history: ConfigHistory) => {
    const model = costModel({ ...rest, config, deliveries: based }, history);
    return model.outcomes.map((item) => [
      item.absence.review,
      ...[...page.linesOf(item, model.matrix)]
        .filter(({ role }) => role === 'review')
        .map(({ entry, gap }) => (entry ? 'worked' : gap)),
    ]);
  };
  // No store was read, so without the configuration of that time nothing is known. A review without
  // its key stands in the first two, and the line of the key stands beside it.
  assert.deepEqual(linesWith(new Map()), [
    ['unread', 'worked', 'unrecorded'],
    ['unread', 'worked', 'unrecorded'],
    ['unread', 'unrecorded'],
    ['unread', 'unrecorded'],
  ]);
  assert.deepEqual(linesWith(new Map([[base, config]])), linesWith(new Map()));
  // What is recorded stays, and a change that has not landed proves nothing.
  assert.deepEqual(linesWith(new Map([[base, without]])), [
    ['unused', 'worked', 'unused'],
    ['unused', 'worked', 'unused'],
    ['unused', 'unused'],
    ['unread', 'unrecorded'],
  ]);
});

test('an advisor and a helper have lines of their own under the session that called them', () => {
  const { measurements, lines, ...rest } = view();
  const { events } = analysisEvents(lines);
  const own = events.filter((item) => item.kind === 'usage' && item.context.delivery === 'TOY.2');
  // The calls of one session: its own, one to an advisor and one of a helper.
  const calls = [...measurements].map(([id, item]) => {
    const role = [undefined, 'advisor', 'helper'][own.findIndex((event) => event.eventId === id)];
    return [id, role ? { ...item, role } : item] as const;
  });
  const model = costModel({ ...rest, lines, measurements: new Map(calls) });
  const { work, implementer, cost } = model.outcomes[1]!;
  assert.deepEqual(
    work.filter((entry) => entry.cost).map(({ role, name, caller }) => [role, name, caller]),
    [
      ['implementer', null, null],
      ['advisor', null, 'implementer'],
    ],
  );
  // The advisor's model is no model of the implementer, and its cost stays in the outcome.
  assert.deepEqual(implementer, { model: 'invented-author', effort: 'high' });
  assert.deepEqual(cost, costModel(view()).outcomes[1]!.cost);
});

test('only the sessions of a change prove that nobody planned it, advised or helped', () => {
  const { lines, measurements, ...rest } = view();
  const session = 'd'.repeat(64);
  const provenWith = (adapterVersion: number, role: string, ...more: ObserverEvent[]) => {
    const read = analysisEvents(lines).events.map((item) =>
      item.kind === 'usage' && item.context.delivery === 'TOY.4'
        ? readObserverEvent(
            JSON.stringify({
              ...{ ...item, source: { ...item.source, adapterVersion } },
              context: { ...item.context, session },
            }),
          )
        : item,
    );
    const said = [...measurements].map(
      ([id, item]) => [id, item.delivery === 'TOY.4' ? { ...item, role } : item] as const,
    );
    const { absence } = costModel({
      ...{ ...rest, lines: journal([...read, ...more]) },
      measurements: new Map(said),
    }).outcomes[3]!;
    return [absence.architect, absence.advisor, absence.helper];
  };
  // A session that says nothing goes as the author, and an older reader knew no advisor.
  assert.deepEqual(provenWith(3, 'author'), [undefined, 'unused', 'unused']);
  assert.deepEqual(provenWith(2, 'author'), [undefined, undefined, undefined]);
  assert.deepEqual(provenWith(2, 'implementer'), ['unused', undefined, undefined]);
  // An answer that nobody could read may have been the one that asked for advice.
  const refused = event(
    'gap',
    { dimension: 'usage', reason: 'invalid_record', records: 1 },
    { adapter: 'claude-transcript', context: { session } },
  );
  assert.deepEqual(provenWith(3, 'implementer', refused), ['unused', undefined, undefined]);
});

test('an unknown amount paid is no gap of an attempt whose API equivalent is recorded', () => {
  const outcome = { operation: 'review', status: 'finished', verdict: 'approve' } as const;
  const findings = { blocker: 0, major: 0, minor: 0 };
  type Attempt = Parameters<typeof routerResult>[2][number];
  const attempt: Attempt = {
    ...{ model: 'invented-reviewer', input: 7, output: 3, recordedUsd: 0.000066 },
    billing: 'subscription',
    paidUsd: null,
  };
  const openWith = (attempts: readonly Attempt[], drop = '') => {
    const events = routerResult('paid', { ...outcome, findings }, attempts, { delivery: 'TOY.4' });
    const kept = events.filter((item) => item.eventId !== drop);
    const { complete, missing } = costModel(view(kept)).outcomes[3]!;
    return [complete, missing];
  };
  assert.deepEqual(openWith([attempt]), [true, {}]);
  assert.deepEqual(openWith([attempt, attempt]), [true, {}]);
  // One attempt of the same run without an equivalent, without a price or without tokens.
  const partial = [false, { 'cost/missing_cost': 1 }];
  assert.deepEqual(openWith([attempt, { ...attempt, recordedUsd: null }]), partial);
  assert.deepEqual(openWith([attempt, { ...attempt, model: 'invented-unpriced' }]), partial);
  const second = [sha256('toy-result-paid'), 'usage', 'attempt-1'];
  const tokens = sha256(['router-result', ...second].join('\n'));
  assert.deepEqual(openWith([attempt, attempt], tokens), partial);
});

test('a missing time leaves the cost complete, and a missing cost leaves the time complete', () => {
  const stateWith = (dimension: 'time' | 'cost', reason: 'missing_time' | 'missing_cost') => {
    const about = { adapter: 'github-pull', at: null, context: { delivery: 'TOY.4' } };
    const gap = event('gap', { dimension, reason, records: 1 }, about);
    const outcome = costModel(view([gap])).outcomes[3]!;
    const timed = { ...outcome, startToLandedSeconds: 60, sessionSeconds: { implementer: 30 } };
    return [outcome.complete, outcome.missing, page.timingOf(timed).state];
  };
  assert.deepEqual(stateWith('time', 'missing_time'), [true, {}, 'complete']);
  assert.deepEqual(stateWith('cost', 'missing_cost'), [
    false,
    { 'cost/missing_cost': 1 },
    'complete',
  ]);
});

test('a line says what its runs were paid by, and for how many that is known', () => {
  const { runs: _, ...rest } = view();
  const paidWith = (...events: ReturnType<typeof storedRun>[]) =>
    costModel({ ...rest, runs: { events, unread: new Set() } })
      .outcomes[0]!.work.filter(({ role }) => role === 'review')
      .map(({ paidBy, billed, runs }) => [paidBy, billed, runs]);
  const reviewer = { model: 'invented-reviewer', effort: 'xhigh' };
  const known = storedRun(sha256('toy-result-one'), 'TOY.1', 11, 'review', reviewer);
  const without = storedRun('e'.repeat(64), 'TOY.1', 11, 'review', reviewer);
  assert.deepEqual(paidWith(known, without), [[['api'], 1, 2]]);
  // A session does not say it.
  const [session] = costModel(view()).outcomes[0]!.work;
  assert.deepEqual([session?.paidBy, session?.billed], [[], 0]);
});

/** What the gate's record says about TOY.1, from the queue or from this computer. */
function gateEvent(
  kind: 'gate_decision' | 'gate_reason',
  name: string,
  payload: object,
  queue = false,
) {
  return readObserverEvent(
    JSON.stringify({
      ...{ schemaVersion: 2, kind, eventId: sha256(name), stream: 'operational' },
      ...{ occurredAt: null, observedAt: '2026-02-01T00:00:00Z' },
      source: {
        ...{ adapter: queue ? 'gate-queue' : 'gate-local', adapterVersion: 1 },
        ...{ formatVersion: queue ? 'queue-run-1' : '1', clientVersion: null },
      },
      context: { delivery: 'TOY.1', ...(queue && { run: sha256('toy-queue-run') }) },
      payload,
    }),
  );
}
const SUBJECT = {
  ...{ repository: sha256('toy-repo'), pullRequest: 11 },
  ...{ base: 'a'.repeat(40), head: 'b'.repeat(40), tree: '4'.repeat(40) },
};

test('the decision of the merge queue for the landed commit shows that the tests passed', () => {
  const { lines, ...rest } = view();
  const queuedWith = (decision: 'would-merge' | 'would-block') => {
    const reasonCount = decision === 'would-merge' ? 0 : 1;
    const group = {
      origin: 'queue',
      group: '1'.repeat(40),
      attempt: 1,
      digest: sha256('decision'),
    };
    const payload = { ...group, subject: SUBJECT, effectLevel: 'observing', decision, reasonCount };
    const judged = gateEvent('gate_decision', `queued-${decision}`, payload, true);
    return costModel({ ...rest, lines: [...lines, ...journal([judged])] }).outcomes.map(
      (item) => item.queued,
    );
  };
  assert.deepEqual(queuedWith('would-merge'), [true, false, false, false]);
  assert.deepEqual(queuedWith('would-block'), [false, false, false, false]);
});

test('the decision that let a change land stands last, whatever order the records come in', () => {
  const { lines, ...rest } = view();
  const decided = (decision: 'merge' | 'block', reasonCount: number) =>
    gateEvent('gate_decision', decision, {
      ...{ origin: 'local', group: null, attempt: null, digest: sha256(`toy-${decision}`) },
      ...{ subject: SUBJECT, effectLevel: 'required', decision, reasonCount },
    });
  const blocked = decided('block', 1);
  const reason = gateEvent('gate_reason', 'toy-reason', {
    ...{ decisionId: blocked.eventId, position: 1, code: 'assignment_missing' },
    ...{ role: 'second-review', surface: null, record: null },
  });
  const records = journal([decided('merge', 0), blocked, reason]);
  const landed = costModel({ ...rest, lines: [...lines, ...records] }).outcomes[0]!;
  assert.deepEqual(
    landed.evidence.gate.map((item) => item.decision),
    ['block', 'merge'],
  );
  assert.deepEqual(landed.demanded, []);
  // The store of this computer also holds what the gate said about an earlier commit. A decision on
  // another pull request, or one that the journal has already, adds nothing.
  const stored = (digest: string, pullRequest: number, decidedAt: string | null) => ({
    ...{ digest, pullRequest, decidedAt, head: 'c'.repeat(40), merge: null },
    said: { decision: 'block', reasons: ['record_stale'] },
  });
  const decisions = [
    stored('d'.repeat(64), 11, '2026-01-09T10:00:00Z'),
    stored('e'.repeat(64), 12, '2026-01-09T10:00:00Z'),
    stored(sha256('toy-block'), 11, '2026-01-09T11:00:00Z'),
  ];
  const all = costModel({ ...rest, lines: [...lines, ...records], decisions }).outcomes[0]!;
  assert.deepEqual(
    all.evidence.gate.map(({ digest, reasons }) => [digest, reasons]),
    [
      ['d'.repeat(64), ['record_stale']],
      [sha256('toy-block'), ['assignment_missing']],
      [sha256('toy-merge'), []],
    ],
  );
  // Where no decision let it through, the page names the review that the gate asked for.
  const context = { delivery: 'TOY.3' };
  const asked = [blocked, reason].map((item) =>
    readObserverEvent(JSON.stringify({ ...item, context })),
  );
  const unreviewed = costModel({ ...rest, lines: [...lines, ...journal(asked)] }).outcomes[2]!;
  assert.deepEqual(unreviewed.demanded, [{ role: 'review', name: 'second-review' }]);
});

test('known reviews are all of them only when the store held a verdict before the landing', () => {
  const { runs: _, ...rest } = view();
  const verdict = (delivery: string, pull: number) =>
    storedRun(sha256(`toy-verdict-${pull}`), delivery, pull, 'review');
  const keptWith = (events: ReturnType<typeof storedRun>[], unread: 'verdict'[] = []) =>
    costModel({ ...rest, runs: { events, unread: new Set(unread) } }).outcomes.map((item) => [
      item.reviewsKept,
      page
        .openRoles({ ...item, demanded: [], work: item.work.filter((entry) => entry.cost) })
        .includes('review'),
    ]);
  // TOY.1 has a review with its cost and landed first, TOY.2 and TOY.3 landed after it.
  assert.deepEqual(keptWith([verdict('TOY.2', 12)])[0], [false, true]);
  assert.deepEqual(keptWith([verdict('TOY.1', 11)])[0], [true, false]);
  assert.deepEqual(
    keptWith([verdict('TOY.1', 11)]).map(([kept]) => kept),
    [true, true, true, false],
  );
  // Without any verdict, or with one that nobody can read, nothing is proven.
  assert.deepEqual(keptWith([])[0], [false, true]);
  assert.deepEqual(keptWith([verdict('TOY.1', 11)], ['verdict'])[0], [false, true]);
});

test('a cost that only some runs of a setup have says for how many it is known', () => {
  const { runs: _, ...rest } = view();
  const reviewer = { model: 'invented-reviewer', effort: 'xhigh' };
  const reviewWith = (...events: ReturnType<typeof storedRun>[]) => {
    const [outcome] = costModel({ ...rest, runs: { events, unread: new Set() } }).outcomes;
    const lines = page.linesOf(outcome!).filter(({ role }) => role === 'review');
    return [
      ...lines.map(({ entry }) => [entry!.priced, entry!.runs, entry!.tokens!.open]),
      page.openRoles(outcome!).includes('review'),
    ];
  };
  const known = storedRun(sha256('toy-result-one'), 'TOY.1', 11, 'review', reviewer);
  assert.deepEqual(reviewWith(known), [[1, 1, 0], false]);
  // The second review left a record and no usage.
  const without = storedRun('e'.repeat(64), 'TOY.1', 11, 'review', reviewer);
  assert.deepEqual(reviewWith(known, without), [[1, 2, 1], true]);
});

test('an outcome without a usage of its implementer before the landing is partly unknown', () => {
  const { measurements, analysis, ...rest } = view();
  // What the implementer did after the landing belongs to no outcome. The review came before it.
  const before = [...measurements].filter(
    ([, { delivery, part }]) => delivery !== 'TOY.1' || part !== 'worker',
  );
  const complete = analysis.deliveries.map((item) => ({
    ...item,
    coverage: { ...item.coverage, complete: true },
  }));
  const outcomeWith = (known: typeof measurements) =>
    costModel({
      ...rest,
      analysis: { ...analysis, deliveries: complete },
      measurements: known,
    }).outcomes[0]!;
  const whole = outcomeWith(measurements);
  assert.equal(whole.implementer, 'several');
  assert.equal(whole.complete, true);
  const reviewed = outcomeWith(new Map(before));
  assert.deepEqual([reviewed.implementer, reviewed.complete], [null, false]);
  assert.ok(reviewed.cost.valued > 0);
});

test('a plan needed no implementer, unless work was left out of the change', () => {
  const seen = (plans: readonly string[], ...more: ObserverEvent[]) => {
    const { measurements, analysis, ...rest } = view(more);
    const planned = [...measurements].map(
      ([id, item]) =>
        [
          id,
          item.delivery === 'TOY.1' && item.part === 'worker'
            ? { ...item, part: 'architect' as const, role: 'architect' }
            : item,
        ] as const,
    );
    const complete = analysis.deliveries.map((item) => ({
      ...item,
      coverage: { ...item.coverage, complete: more.length === 0 },
    }));
    const outcome = costModel(
      {
        ...rest,
        analysis: { ...analysis, deliveries: complete },
        measurements: new Map(planned),
      },
      new Map(),
      new Set(plans),
    ).outcomes[0]!;
    const matrix = [{ role: 'implementer', name: null }] as const;
    const line = page.linesOf(outcome, matrix).find(({ role }) => role === 'implementer')!;
    const [row] = page.setupsOf([outcome]);
    return [
      ...[outcome.complete, line.gap, line.why, page.openRoles(outcome).includes('implementer')],
      row!.implementer,
    ];
  };
  const unrecorded = [false, 'unrecorded', 'implementer', true, null];
  assert.deepEqual(seen(['TOY.1']), [true, 'unused', null, false, 'unused']);
  // The same session and the same landing, but the change holds more than its plan.
  assert.deepEqual(seen(['TOY.2']), unrecorded);
  const leftOut = event(
    'gap',
    { dimension: 'attribution', reason: 'missing_source', records: 1 },
    { adapter: 'architect-window', context: { delivery: 'TOY.1' } },
  );
  assert.deepEqual(seen(['TOY.1'], leftOut), unrecorded);
});

test('a plan with an untied attribution gap before landing is partial, while a later gap leaves it complete', () => {
  const check = (gap: ObserverEvent | null) => {
    const { measurements, analysis, ...rest } = view(gap ? [gap] : []);
    const planned = [...measurements].map(
      ([id, item]) =>
        [
          id,
          item.delivery === 'TOY.1' && item.part === 'worker'
            ? { ...item, part: 'architect' as const, role: 'architect' }
            : item,
        ] as const,
    );
    const complete = analysis.deliveries.map((item) => ({
      ...item,
      coverage: { ...item.coverage, complete: true },
    }));
    const outcome = costModel(
      {
        ...rest,
        analysis: { ...analysis, deliveries: complete },
        measurements: new Map(planned),
      },
      new Map(),
      new Set(['TOY.1']),
    ).outcomes[0]!;
    return {
      complete: outcome.complete,
      implementer: outcome.implementer,
      missing: outcome.missing,
      costMax: outcome.cost.max,
      openImplementer: page.openRoles(outcome).includes('implementer'),
    };
  };
  const clean = check(null);
  assert.equal(clean.complete, true);
  assert.equal(clean.implementer, 'unused');
  assert.deepEqual(clean.missing, {});
  assert.equal(clean.openImplementer, false);

  // Unattributed attribution/missing_source gap before/at landing marks the plan partial without losing cost.
  const untiedBefore = event(
    'gap',
    { dimension: 'attribution', reason: 'missing_source', records: 1 },
    { adapter: 'architect-window', context: {}, at: '2026-01-01T00:00:00Z' },
  );
  const partial = check(untiedBefore);
  assert.equal(partial.complete, false);
  assert.equal(partial.implementer, null);
  assert.equal(partial.missing['attribution/missing_source'], 1);
  assert.equal(partial.openImplementer, true);
  assert.equal(partial.costMax, clean.costMax);

  // Valid twin: an untied attribution gap strictly after the plan landed leaves the plan complete.
  const untiedAfter = event(
    'gap',
    { dimension: 'attribution', reason: 'missing_source', records: 1 },
    { adapter: 'architect-window', context: {}, at: '2099-01-01T00:00:00Z' },
  );
  const later = check(untiedAfter);
  assert.equal(later.complete, true);
  assert.equal(later.implementer, 'unused');
  assert.deepEqual(later.missing, {});
  assert.equal(later.costMax, clean.costMax);
});

test('speed and reviews count only what is known, and a change has the same time on both sides', () => {
  const { report, ...rest } = view();
  const [reviewed, , unreviewed] = costModel({ report, ...rest }).outcomes as Outcome[];
  const [approval] = reviewed!.evidence.reviews;
  const outcome = (day: number, seconds: number | null, ...verdicts: string[]): Outcome => ({
    ...unreviewed!,
    landedAt: `2026-01-${day}T00:00:00.000Z`,
    startToLandedSeconds: seconds,
    findings: verdicts.length === 0 ? null : verdicts.length - 1,
    evidence: {
      ...unreviewed!.evidence,
      reviews: verdicts.map((verdict) => ({
        ...approval!,
        verdict,
      })) as Outcome['evidence']['reviews'],
    },
  });
  const outcomes = [
    outcome(10, 60, 'approve'),
    outcome(12, 600, 'request_changes', 'approve'),
    outcome(14, null, 'approve', 'approve', 'approve'),
    outcome(16, 120),
    outcome(18, 240, 'request_changes', 'approve'),
  ];
  const { time, reviews, clean, findings } = page.summaryOf(outcomes);
  // The middle of 60, 120, 240 and 600. An outcome without a review counts for no review figure.
  assert.deepEqual({ ...time }, { count: 4, value: 180 });
  assert.deepEqual({ ...reviews }, { count: 4, value: 2 });
  assert.deepEqual({ ...clean }, { count: 4, value: 0.5 });
  assert.deepEqual({ ...findings }, { count: 4, value: 1 });
  assert.equal(page.summaryOf(outcomes.slice(0, 2)).time.value, null);

  // What landed at the moment is the change itself. What lies further away is on no side.
  const day = 86_400_000;
  const sides = page.around(outcomes, Date.parse('2026-01-14T00:00:00Z'), 3 * day);
  assert.deepEqual(
    [...sides].map((side) => [...side].map((item) => item.landedAt!.slice(8, 10))),
    [['12'], ['16']],
  );
});

test('a hostile name is text in the page, and the page can neither load nor send', () => {
  const hostile = '</script><script>alert(1)</script><img src=x onerror=alert(1)>';
  const html = renderPage({ ...FACTS, project: { name: hostile, github: null } });
  assert.equal(dataOf(html).project.name, hostile);
  assert.equal(html.match(/<script/gu)?.length, 2);
  assert.ok(!html.includes('<img src=x'));
  const policy = /Content-Security-Policy" content="([^"]+)"/u.exec(html)![1]!;
  const hashOf = (tag: string) => {
    const body = new RegExp(`<${tag}>(.*?)</${tag}>`, 'su').exec(html)![1]!;
    return `${tag}-src 'sha256-${createHash('sha256').update(body).digest('base64')}'`;
  };
  assert.deepEqual(policy.split('; '), [
    "default-src 'none'",
    hashOf('style'),
    hashOf('script'),
    'font-src data:',
    'img-src data:',
    "base-uri 'none'",
    "form-action 'none'",
  ]);
  const scripts = readdirSync(PAGE).filter((name) => name.endsWith('.js'));
  for (const name of scripts)
    assert.doesNotMatch(
      read(name),
      /innerHTML|outerHTML|insertAdjacentHTML|createContextualFragment|document\.write|\beval\b/u,
    );
});

test('the page carries the brand files unchanged', () => {
  const brand = new URL('../../../docs/brand/', import.meta.url);
  const places: Readonly<Record<string, string>> = {
    'favicon.svg': 'icons/favicon.svg',
    'temrax-horizontal-dark.svg': 'logos/svg/temrax-horizontal-dark.svg',
    'temrax-horizontal-light.svg': 'logos/svg/temrax-horizontal-light.svg',
  };
  const copied = readdirSync(new URL('brand/', PAGE), { recursive: true, encoding: 'utf8' })
    .map((name) => name.replaceAll('\\', '/'))
    .filter((name) => name !== 'fonts');
  assert.ok(copied.includes('brand.css') && copied.includes('temrax-ui.css'));
  for (const name of copied)
    assert.ok(
      readFileSync(new URL(`brand/${name}`, PAGE)).equals(
        readFileSync(new URL(places[name] ?? name, brand)),
      ),
      name,
    );
});

test('V1.119: drawArea distinguishes default-branch vs --config-dir config_refused and stays quiet when healthy', () => {
  interface FakeNode {
    readonly tag: string;
    readonly children: (FakeNode | string)[];
    append(...items: (FakeNode | string)[]): void;
    setAttribute(name: string, value: string): void;
    addEventListener(name: string, handler: unknown): void;
    textContent: string;
  }
  const makeNode = (tag: string): FakeNode => {
    const children: (FakeNode | string)[] = [];
    return {
      tag,
      children,
      append(...items) {
        children.push(...items);
      },
      setAttribute() {},
      addEventListener() {},
      get textContent() {
        return children
          .map((child) => (typeof child === 'string' ? child : child.textContent))
          .join('');
      },
      set textContent(value: string) {
        children.length = 0;
        children.push(value);
      },
    };
  };
  const renderAreaText = (data: PageData): string => {
    const html = renderPage(data);
    const json = dataOf(html);
    const fakeDocument = {
      getElementById: (id: string) =>
        id === 'data' ? { textContent: JSON.stringify(json) } : makeNode('div'),
      createElement: (tag: string) => makeNode(tag),
      createElementNS: (_ns: string, tag: string) => makeNode(tag),
    };
    const nodes: FakeNode[] = runInNewContext(
      `${read('parts.js')}\n${read('figures.js')}\n${read('outcomes.js')}\ndrawArea({ id: 'cost', title: 'Cost', lead: '', columns: [] }, [], '')`,
      { document: fakeDocument, Intl, Date, Math, Object, Array, Set, Map, JSON, String, Number },
    );
    return nodes.map((node) => node.textContent).join('\n');
  };

  // Default-branch malformed config blames default branch and instructs fix + commit + rerun.
  const defaultBranchText = renderAreaText({
    ...FACTS,
    journal: {
      state: 'unreadable',
      code: 'config_refused',
      message:
        'Could not read temrax.config.json on the default branch (invalid_document, project). Check the file syntax and settings, or pass --config-dir with a valid configuration folder.',
      lastCollection: null,
    },
  });
  assert.match(
    defaultBranchText,
    /Temrax could not read temrax\.config\.json on the default branch/u,
  );
  assert.match(
    defaultBranchText,
    /Fix temrax\.config\.json on the default branch, commit it, and run temrax ui again\./u,
  );

  // Explicit --config-dir malformed config blames --config-dir and NEVER blames default branch or asks to commit it.
  const configDirText = renderAreaText({
    ...FACTS,
    journal: {
      state: 'unreadable',
      code: 'config_refused',
      message:
        'Could not read temrax.config.json from --config-dir (invalid_document, project). Check the file syntax and settings, or omit --config-dir to use the default branch.',
      lastCollection: null,
    },
  });
  assert.match(configDirText, /Temrax could not read temrax\.config\.json from --config-dir/u);
  assert.match(configDirText, /Run temrax ui again after fixing the configuration folder\./u);
  assert.doesNotMatch(configDirText, /on the default branch|commit it/u);

  // Explicit --config-dir missing file (not_set_up) blames --config-dir, NOT main branch / temrax init.
  const missingConfigDirText = renderAreaText({
    ...FACTS,
    journal: {
      state: 'not_set_up',
      code: 'config_refused',
      message:
        'Could not find temrax.config.json in --config-dir (source_unavailable, project). Check the folder path, or omit --config-dir to use the default branch.',
      lastCollection: null,
    },
  });
  assert.match(missingConfigDirText, /Could not find temrax\.config\.json in --config-dir/u);
  assert.doesNotMatch(
    missingConfigDirText,
    /Your main branch holds no Temrax configuration yet|temrax init/u,
  );

  // Healthy collected journal renders neither unreadable config banner.
  const healthyText = renderAreaText(FACTS);
  assert.doesNotMatch(healthyText, /No figures|could not read temrax\.config\.json/u);
});

test('Major 4: the UI page labels image-checker runs as Image checker and image phase as Image check', () => {
  const outcomesJs = read('outcomes.js');
  const performanceJs = read('performance.js');
  const helpers = runInNewContext(
    `const DATA = { cost: null }; ${read('figures.js')}; ${outcomesJs}; ({ roleName, roleOf, ROLE_ORDER })`,
  ) as {
    roleName(role: string): string;
    roleOf(entry: { role: string; name: string | null }): string;
    ROLE_ORDER: readonly string[];
  };
  assert.equal(helpers.roleOf({ role: 'other', name: 'image-checker' }), 'image-checker');
  assert.equal(helpers.roleName('image-checker'), 'Image checker');
  assert.ok(helpers.ROLE_ORDER.includes('image-checker'));
  assert.match(performanceJs, /image:\s*'Image check'/u);
});

test('an unbound implementer is never marked unused in UI data, while plan-only and routed workers stay exact', () => {
  const { measurements, analysis, deliveries, config, ...rest } = view();
  const base = 'd'.repeat(40);
  const based = deliveries.map((item) => ({
    ...item,
    merges: item.merges.map((merge) => ({ ...merge, base })),
  }));
  const unbound = new Map(
    [...measurements].filter(([, { delivery, part }]) => delivery !== 'TOY.1' || part !== 'worker'),
  );
  const plainConfig = {
    ...config,
    router: { ...config.router, assignments: [] },
  } as typeof config;
  const plainHistory: ConfigHistory = new Map([[base, plainConfig]]);

  // Without a bound implementer session (with or without config history), UI data must not claim
  // the implementer was unused, and must omit routed-worker absence when no work roles exist.
  for (const history of [new Map() as ConfigHistory, plainHistory]) {
    const model = costModel(
      { ...rest, config: plainConfig, deliveries: based, analysis, measurements: unbound },
      history,
    );
    const outcome = model.outcomes[0]!;
    assert.equal(outcome.implementer, null);
    assert.equal(outcome.complete, false);
    assert.equal(outcome.absence.implementer, undefined);
    assert.equal('implementer' in outcome.absence, false);
    assert.equal('worker' in outcome.absence, false);
    const html = renderPage({
      format: 'temrax-ui/1',
      generatedAt: '2026-02-01T00:00:02.000Z',
      project: { name: 'toy', github: null },
      journal: { state: 'collected', code: null, message: null, lastCollection: null },
      cost: model,
    });
    assert.equal(html.includes('"implementer":"unused"'), false);
    const line = page
      .linesOf(outcome, model.matrix)
      .find(({ role, name }) => role === 'implementer' && name === null)!;
    assert.deepEqual([line.gap, line.why], ['unrecorded', 'implementer']);
  }

  // Positive proof (plan-only change written by an architect without missing_source) marks both
  // outcome.implementer and outcome.absence.implementer as unused; missing_source withdraws both.
  const planned = new Map(
    [...measurements].map(
      ([id, item]) =>
        [
          id,
          item.delivery === 'TOY.1' && item.part === 'worker'
            ? { ...item, part: 'architect' as const, role: 'architect' }
            : item,
        ] as const,
    ),
  );
  const planOnly = costModel(
    { ...rest, config: plainConfig, deliveries: based, analysis, measurements: planned },
    plainHistory,
    new Set(['TOY.1']),
  ).outcomes[0]!;
  assert.equal(planOnly.implementer, 'unused');
  assert.equal(planOnly.absence.implementer, 'unused');

  const leftOutEvent = event(
    'gap',
    { dimension: 'attribution', reason: 'missing_source', records: 1 },
    { adapter: 'architect-window', context: { delivery: 'TOY.1' } },
  );
  const leftOutView = view([leftOutEvent]);
  const leftOut = costModel(
    {
      ...leftOutView,
      config: plainConfig,
      measurements: new Map(
        [...leftOutView.measurements].map(
          ([id, item]) =>
            [
              id,
              item.delivery === 'TOY.1' && item.part === 'worker'
                ? { ...item, part: 'architect' as const, role: 'architect' }
                : item,
            ] as const,
        ),
      ),
    },
    new Map(),
    new Set(['TOY.1']),
  ).outcomes[0]!;
  assert.equal(leftOut.implementer, null);
  assert.equal(leftOut.absence.implementer, undefined);

  // Configured routed worker roles track absence under `worker`, never under `implementer`, so the
  // session implementer remains unrecorded when unbound while the named worker role follows routed history.
  const withWorkerConfig = {
    ...config,
    schemaVersion: 8,
    router: { ...config.router, assignments: [{ role: 'toy-worker', profiles: ['toy'] }] },
    review: reviewSettings(config),
    work: { ...workSettings(config), roles: ['toy-worker'] },
  } as typeof config;
  const routedWork = event(
    'usage',
    {
      provider: 'anthropic',
      model: 'invented-author',
      tokens: { input: 10, cachedInput: 0, cacheWrite: 0, output: 5, reasoning: null },
      billing: null,
    },
    {
      adapter: 'claude-transcript',
      at: '2026-01-11T09:00:00Z',
      context: { delivery: 'TOY.2', client: 'router', role: 'implementer' },
    },
  );
  const routedView = view([routedWork]);
  const routedBased = routedView.deliveries.map((item) => ({
    ...item,
    merges: item.merges.map((merge) => ({ ...merge, base })),
  }));
  const routedUnbound = new Map(
    [...routedView.measurements].filter(
      ([, { delivery, part }]) => delivery !== 'TOY.1' || part !== 'worker',
    ),
  );
  const routedModel = costModel({
    ...routedView,
    config: withWorkerConfig,
    deliveries: routedBased,
    measurements: routedUnbound,
  });
  const [first, second, third, open] = routedModel.outcomes as [Outcome, Outcome, Outcome, Outcome];
  assert.equal(first.implementer, null);
  assert.equal(first.absence.implementer, undefined);
  assert.equal(first.absence.worker, 'earlier');
  assert.equal(second.absence.implementer, undefined);
  assert.equal(second.absence.worker, 'unused');
  assert.equal(third.absence.worker, 'unused');
  assert.equal(open.absence.worker, 'open');
  const firstLines = [...page.linesOf(first, routedModel.matrix)];
  assert.deepEqual(
    firstLines
      .filter(({ role }) => role === 'implementer')
      .map(({ name, gap, why }) => `${name ?? 'session'} ${gap} ${why}`),
    ['session unrecorded implementer', 'toy-worker unrecorded earlier'],
  );
  // Base config without work.roles rules out the routed worker (notYet + worker: 'unused') without
  // marking the unbound session implementer as unused.
  const preWorker = costModel(
    {
      ...routedView,
      config: withWorkerConfig,
      deliveries: routedBased,
      measurements: routedUnbound,
    },
    plainHistory,
  ).outcomes[0]!;
  assert.equal(preWorker.implementer, null);
  assert.equal(preWorker.absence.implementer, undefined);
  assert.equal(preWorker.absence.worker, 'unused');
  assert.deepEqual(preWorker.notYet, ['toy-worker']);
});

test('the page shows one line for undecidable multi-project responses without USD and omits it at zero', () => {
  const runStanding = (undecidableSharedUsage?: number) => {
    const data = {
      ...FACTS,
      cost: {
        setup: null,
        ...(undecidableSharedUsage === undefined ? {} : { undecidableSharedUsage }),
      },
    };
    const textOf = (node: unknown): string => {
      if (node == null || typeof node === 'boolean') return '';
      if (typeof node === 'string' || typeof node === 'number') return String(node);
      if (Array.isArray(node)) return node.map(textOf).join('');
      return textOf((node as { children?: unknown }).children);
    };
    const nodes = runInNewContext(read('parts.js') + '\nstanding()', {
      document: {
        getElementById: () => ({ textContent: JSON.stringify(data) }),
        createElement: (tag: string) => ({
          tag,
          children: [] as unknown[],
          setAttribute() {},
          addEventListener() {},
          append(...items: unknown[]) {
            this.children.push(...items);
          },
        }),
      },
    }) as unknown[];
    return nodes.filter(Boolean).map(textOf);
  };
  assert.equal(
    runStanding(undefined).some((line) => line.includes('other projects')),
    false,
  );
  assert.equal(
    runStanding(0).some((line) => line.includes('other projects')),
    false,
  );
  const shown = runStanding(7);
  assert.ok(
    shown.includes(
      'Not counted: 7 responses from sessions used in other projects could not be assigned to this project.',
    ),
  );
  assert.equal(
    shown.some((line) => line.includes('USD')),
    false,
  );
  const singular = runStanding(1);
  assert.ok(
    singular.includes(
      'Not counted: 1 response from sessions used in other projects could not be assigned to this project.',
    ),
  );
});

test('two implementer models share the change even when a missing price is added', () => {
  const before = view();
  const after = view([], true);
  const first = costModel(before).outcomes[0]!;
  const updated = costModel(after).outcomes[0]!;
  assert.equal(first.cost.gaps.model_not_in_catalog, 1);
  assert.deepEqual(updated.cost.gaps, {});
  assert.ok(BigInt(updated.cost.max) > 2n * BigInt(first.cost.max));
  assert.equal(first.implementer, 'several');
  assert.equal(updated.implementer, 'several');
  assert.equal(first.state, updated.state);
});

test('only the approving profile of this change names the reviewer and the shared provider', () => {
  const head = '1'.repeat(40);
  const [, record] = reviewRound(2, 'TOY.1', '2026-01-10T09:59:59Z', 'b'.repeat(40), head);
  assert.ok(record?.schemaVersion === 2 && record.payload.profile && record.payload.binding);
  const named = (provider: string, pullRequest: number, candidate = head) => {
    const review = readObserverEvent(
      JSON.stringify({
        ...record,
        payload: {
          ...record.payload,
          profile: { ...record.payload.profile, provider },
          binding: { ...record.payload.binding, pullRequest, head: candidate },
        },
      }),
    );
    return costModel({ ...view(), runs: { events: [review], unread: new Set() } }).outcomes[0]!
      .proof?.who;
  };
  const tests = "Your project's tests ran on the delivered version. ";
  assert.equal(
    named('anthropic', 11),
    tests +
      'toy-reviewer, another model of the same vendor, compared the criteria with your request.',
  );
  assert.equal(
    named('example', 11),
    tests + 'toy-reviewer compared the criteria with your request.',
  );
  for (const text of [named('anthropic', 12), named('anthropic', 11, '9'.repeat(40))])
    assert.equal(text, tests + 'A second model compared the criteria with your request.');
});

test('V1.382: lower-bound totals omit shares and role bars, and mark upper child rows with ≤', () => {
  const renderCost = (outcomes: Outcome[], unbound: CostModel['unbound'] = []) => {
    const model: CostModel = {
      outcomes,
      proofsStarted: true,
      earlier: 0,
      startKnown: true,
      unfetched: 0,
      unbound,
      setup: null,
      unnamed: false,
      current: [],
      matrix: [],
      changes: [],
    };
    const data = { ...FACTS, cost: model };
    const makeEl = (tag: string) => {
      const attrs: Record<string, string> = {};
      const styles: Record<string, string> = {};
      return {
        tag,
        attrs,
        styles,
        classList: {
          names: new Set<string>(),
          add(...cls: string[]) {
            for (const c of cls) this.names.add(c);
          },
        },
        style: {
          setProperty(k: string, v: unknown) {
            styles[k] = String(v);
          },
        },
        children: [] as unknown[],
        setAttribute(k: string, v: string) {
          attrs[k] = v;
        },
        addEventListener() {},
        append(...items: unknown[]) {
          this.children.push(...items);
        },
        querySelector() {
          return { setAttribute() {}, append() {} };
        },
      };
    };
    const textOf = (node: unknown): string => {
      if (node == null || typeof node === 'boolean') return '';
      if (typeof node === 'string' || typeof node === 'number') return String(node);
      if (Array.isArray(node)) return node.map(textOf).join('');
      return textOf((node as { children?: unknown }).children);
    };
    const findAll = (
      node: unknown,
      pred: (el: Record<string, unknown>) => boolean,
    ): Record<string, unknown>[] => {
      const out: Record<string, unknown>[] = [];
      const walk = (n: unknown) => {
        if (!n || typeof n !== 'object') return;
        if (Array.isArray(n)) {
          for (const item of n) walk(item);
          return;
        }
        const el = n as Record<string, unknown>;
        if (pred(el)) out.push(el);
        walk(el.children);
      };
      walk(node);
      return out;
    };
    const src = [
      read('parts.js'),
      read('figures.js'),
      read('outcomes.js'),
      read('detail.js'),
      read('cost.js'),
      '({ figs: keyFigures(figuresOf({ outcomes: COST.outcomes, unbound: COST.unbound, proofsStarted: true }), COST), roles: rolePanel({ outcomes: COST.outcomes }), detail: COST.outcomes[0] ? costByRole(COST.outcomes[0]) : null })',
    ].join('\n');
    const res = runInNewContext(src, {
      document: {
        getElementById: () => ({ textContent: JSON.stringify(data) }),
        createElement: makeEl,
      },
      location: { hash: '#/cost', protocol: 'http:' },
      Intl,
      URLSearchParams,
    }) as { figs: unknown; roles: unknown; detail: unknown };
    return {
      figsText: textOf(res.figs),
      rolesNode: res.roles,
      detailNode: res.detail,
      textOf,
      findAll,
    };
  };

  const makeOutcome = (
    id: string,
    state: Outcome['state'],
    cost: Amount,
    work: Outcome['work'],
  ): Outcome => ({
    id,
    pullRequest: 1,
    state,
    level: state === 'verified' ? 'tests + review' : null,
    queued: false,
    direct: false,
    reasons: [],
    landedAt: state === 'verified' ? '2026-01-20T00:00:00.000Z' : null,
    refusedAt: null,
    lastUsageAt: '2026-01-20T00:00:00.000Z',
    cost,
    work,
    absence: { ...NOTHING_USED, qa: 'earlier', review: 'earlier' },
    reviewsKept: true,
    notYet: [],
    demanded: [],
    implementer: { model: 'claude-opus-5-6', effort: 'high' },
    sessionSeconds: {},
    findings: 0,
    startToLandedSeconds: null,
    secondsByPhase: {},
    secondsWaited: {},
    spans: {},
    complete: Object.keys(cost.gaps).length === 0,
    begunBefore: false,
    headless: false,
    missing: {},
    evidence: { verification: [], reviews: [], gate: [], merges: [] },
  });

  const workEntry = (
    role: 'implementer' | 'review',
    model: string,
    effort: string,
    cost: Amount,
  ): Outcome['work'][number] => ({
    role,
    name: null,
    caller: null,
    model,
    effort,
    client: role === 'review' ? 'router' : 'claude-code',
    runs: 1,
    priced: 1,
    paidBy: [role === 'review' ? 'api' : 'subscription'],
    billed: 1,
    switched: 0,
    tokens: { input: 1000, cached: 0, output: 100, open: 0 },
    cost,
    from: '2026-01-20T00:00:00.000Z',
    to: '2026-01-20T00:01:00.000Z',
    seconds: 60,
    timed: 1,
  });

  const exact100: Amount = {
    valued: 1,
    min: '1000000000',
    max: '1000000000',
    upper: 0,
    lower: 0,
    interval: false,
    gaps: {},
  };
  const upper225: Amount = {
    valued: 1,
    min: '0',
    max: '2250000000',
    upper: 1,
    lower: 0,
    interval: false,
    gaps: {},
  };
  const lower010: Amount = {
    valued: 1,
    min: '100000000',
    max: '0',
    upper: 0,
    lower: 1,
    interval: false,
    gaps: { missing_usage: 1 },
  };
  const verifiedLowerCost: Amount = {
    valued: 2,
    min: '1100000000',
    max: '1000000000',
    upper: 0,
    lower: 1,
    interval: false,
    gaps: { missing_usage: 1 },
  };

  // Case A (with a lower-bound Google partial attempt): lost ($2.25 upper) > recorded (>= $1.10 lower),
  // and Review group (>= $0.10 lower) has upper child gpt-6.3-astra ($2.25 upper).
  const lowerView = renderCost([
    makeOutcome('P-1', 'verified', verifiedLowerCost, [
      workEntry('implementer', 'claude-opus-5-6', 'high', exact100),
      workEntry('review', 'gemini-helium', 'high', lower010),
    ]),
    makeOutcome('P-2', 'open', upper225, [
      workEntry('review', 'gpt-6.3-astra', 'medium', upper225),
    ]),
  ]);

  assert.doesNotMatch(lowerView.figsText, /\d+\s*%\s*of the recorded cost/u);
  const lowerBars = lowerView.findAll(lowerView.rolesNode, (el) =>
    ((el.attrs as Record<string, string> | undefined)?.class ?? '').includes('ui-bar'),
  );
  assert.equal(lowerBars.length, 0);
  const lowerRows = lowerView
    .findAll(lowerView.rolesNode, (el) => el.tag === 'tr')
    .slice(1)
    .map((tr) =>
      lowerView
        .findAll(tr, (el) => el.tag === 'th' || el.tag === 'td')
        .map((cell) => lowerView.textOf(cell)),
    );
  for (const row of lowerRows) {
    assert.doesNotMatch(
      row[2] ?? '',
      /%/u,
      `expected no percent share for row ${JSON.stringify(row)}`,
    );
    assert.equal(row[2], '–unknown', `expected dash share for row ${JSON.stringify(row)}`);
  }
  const astraRow = lowerRows.find((r) => (r[0] ?? '').includes('gpt-6.3-astra'));
  assert.ok(astraRow, 'gpt-6.3-astra row present');
  assert.equal(astraRow[1], '≤ 2.25');

  // Case B (valid counterparts with NO lower-bound attempt): shares, bars, and non-lower rendering unchanged.
  const completeOutcome = (
    id: string,
    state: Outcome['state'],
    cost: Amount,
    work: Outcome['work'],
  ): Outcome => ({
    ...makeOutcome(id, state, cost, work),
    absence: NOTHING_USED,
    implementer: work.some((w) => w.role === 'implementer')
      ? { model: 'claude-opus-5-6', effort: 'high' }
      : 'unused',
  });
  const upperOnlyView = renderCost([
    completeOutcome('P-1', 'verified', exact100, [
      workEntry('implementer', 'claude-opus-5-6', 'high', exact100),
    ]),
    completeOutcome('P-2', 'open', upper225, [
      workEntry('review', 'gpt-6.3-astra', 'medium', upper225),
    ]),
  ]);
  assert.match(upperOnlyView.figsText, /69 %\s+of the recorded cost/u);
  const upperBars = upperOnlyView.findAll(upperOnlyView.rolesNode, (el) =>
    ((el.attrs as Record<string, string> | undefined)?.class ?? '').includes('ui-bar'),
  );
  assert.equal(upperBars.length, 2);
  const upperRows = upperOnlyView
    .findAll(upperOnlyView.rolesNode, (el) => el.tag === 'tr')
    .slice(1)
    .map((tr) =>
      upperOnlyView
        .findAll(tr, (el) => el.tag === 'th' || el.tag === 'td')
        .map((cell) => upperOnlyView.textOf(cell)),
    );
  const astraUpper = upperRows.find((r) => (r[0] ?? '').includes('gpt-6.3-astra'));
  assert.ok(astraUpper);
  assert.equal(astraUpper[1], '≤ 2.25');
  assert.equal(astraUpper[2], '69 %');

  // Incomplete non-lower outcome keeps shares, bars, and sure=false upper display (no ≤) unchanged.
  const incompleteOutcome = makeOutcome(
    'P-3',
    'verified',
    { ...exact100, gaps: { 'cost/unpriced_model': 1 } },
    [workEntry('implementer', 'claude-opus-5-6', 'high', exact100)],
  );
  const incompleteView = renderCost([
    incompleteOutcome,
    makeOutcome('P-2', 'open', upper225, [
      workEntry('review', 'gpt-6.3-astra', 'medium', upper225),
    ]),
  ]);
  assert.match(incompleteView.figsText, /69 %\s+of the recorded cost/u);
  const incompleteRows = incompleteView
    .findAll(incompleteView.rolesNode, (el) => el.tag === 'tr')
    .slice(1)
    .map((tr) =>
      incompleteView
        .findAll(tr, (el) => el.tag === 'th' || el.tag === 'td')
        .map((cell) => incompleteView.textOf(cell)),
    );
  const astraIncomplete = incompleteRows.find((r) => (r[0] ?? '').includes('gpt-6.3-astra'));
  assert.ok(astraIncomplete);
  assert.equal(astraIncomplete[1], '2.25');
  assert.equal(astraIncomplete[2], '69 %');

  // Case C (expanded outcome detail.js costByRole): lower-bound outcome ($1.00 lower + $2.25 upper)
  // must omit >100 % shares (render dash) while exact/upper non-lower outcome keeps shares unchanged.
  const mixedOutcomeCost: Amount = {
    valued: 2,
    min: '1000000000',
    max: '2250000000',
    upper: 1,
    lower: 1,
    interval: false,
    gaps: { missing_usage: 1 },
  };
  const lowerDetailView = renderCost([
    {
      ...makeOutcome('P-4', 'verified', mixedOutcomeCost, [
        workEntry('implementer', 'gemini-helium', 'high', {
          ...lower010,
          min: '1000000000',
        }),
        workEntry('review', 'gpt-6.3-astra', 'medium', upper225),
      ]),
      absence: NOTHING_USED,
    },
  ]);
  const lowerDetailRows = lowerDetailView
    .findAll(lowerDetailView.detailNode, (el) => el.tag === 'tr')
    .slice(1, -1)
    .map((tr) =>
      lowerDetailView
        .findAll(tr, (el) => el.tag === 'th' || el.tag === 'td')
        .map((cell) => lowerDetailView.textOf(cell)),
    );
  assert.equal(lowerDetailRows.length, 2);
  for (const row of lowerDetailRows) {
    assert.doesNotMatch(
      row[6] ?? '',
      /%/u,
      `expected no percent in detail row ${JSON.stringify(row)}`,
    );
    assert.equal(row[6], '–unknown', `expected dash share in detail row ${JSON.stringify(row)}`);
  }

  const exactDetailCost: Amount = {
    valued: 2,
    min: '1000000000',
    max: '3250000000',
    upper: 1,
    lower: 0,
    interval: false,
    gaps: {},
  };
  const validDetailView = renderCost([
    completeOutcome('P-5', 'verified', exactDetailCost, [
      workEntry('implementer', 'claude-opus-5-6', 'high', exact100),
      workEntry('review', 'gpt-6.3-astra', 'medium', upper225),
    ]),
  ]);
  const validDetailRows = validDetailView
    .findAll(validDetailView.detailNode, (el) => el.tag === 'tr')
    .slice(1, -1)
    .map((tr) =>
      validDetailView
        .findAll(tr, (el) => el.tag === 'th' || el.tag === 'td')
        .map((cell) => validDetailView.textOf(cell)),
    );
  assert.equal(validDetailRows[0]?.[6], '31 %');
  assert.equal(validDetailRows[1]?.[6], '69 %');
});

test('V1.384: Cost card counts post-update proof_open and not_verified changes while excluding earlier cost', () => {
  const exact900: Amount = {
    valued: 1,
    min: '9000000000',
    max: '9000000000',
    upper: 0,
    lower: 0,
    interval: false,
    gaps: {},
  };
  const exact200: Amount = {
    valued: 1,
    min: '2000000000',
    max: '2000000000',
    upper: 0,
    lower: 0,
    interval: false,
    gaps: {},
  };
  const mkOutcome = (id: string, state: Outcome['state'], cost: Amount): Outcome => ({
    id,
    pullRequest: 1,
    state,
    level: state === 'earlier' ? 'tests' : null,
    queued: false,
    direct: false,
    reasons: [],
    landedAt: '2026-12-30T10:00:00.000Z',
    refusedAt: null,
    lastUsageAt: '2026-12-30T10:00:00.000Z',
    cost,
    work: [],
    absence: { ...NOTHING_USED, qa: 'unused', review: 'unused' },
    reviewsKept: true,
    notYet: [],
    demanded: [],
    implementer: { model: 'claude-opus-5-6', effort: 'high' },
    sessionSeconds: {},
    findings: 0,
    startToLandedSeconds: null,
    secondsByPhase: {},
    secondsWaited: {},
    spans: {},
    complete: true,
    begunBefore: false,
    headless: false,
    missing: {},
    evidence: { verification: [], reviews: [], gate: [], merges: [] },
  });
  const renderCard = (outcomes: Outcome[], proofsStarted: boolean) => {
    const model: CostModel = {
      outcomes,
      proofsStarted,
      earlier: 0,
      startKnown: true,
      unfetched: 0,
      unbound: [],
      setup: null,
      unnamed: false,
      current: [],
      matrix: [],
      changes: [],
    };
    const data = { ...FACTS, cost: model };
    const makeEl = (tag: string) => ({
      tag,
      classList: { add() {} },
      style: { setProperty() {} },
      children: [] as unknown[],
      setAttribute() {},
      addEventListener() {},
      append(...items: unknown[]) {
        this.children.push(...items);
      },
      querySelector() {
        return { setAttribute() {}, append() {} };
      },
    });
    const textOf = (node: unknown): string => {
      if (node == null || typeof node === 'boolean') return '';
      if (typeof node === 'string' || typeof node === 'number') return String(node);
      if (Array.isArray(node)) return node.map(textOf).join(' ');
      return textOf((node as { children?: unknown }).children);
    };
    const src = [
      read('parts.js'),
      read('figures.js'),
      read('outcomes.js'),
      read('detail.js'),
      read('cost.js'),
      '(() => { const f = figuresOf({ outcomes: COST.outcomes, unbound: COST.unbound, proofsStarted: COST.proofsStarted }); return [keyFigures(f, COST), proofNotes(f)]; })()',
    ].join('\n');
    const res = runInNewContext(src, {
      document: {
        getElementById: () => ({ textContent: JSON.stringify(data) }),
        createElement: makeEl,
      },
      location: { hash: '#/cost', protocol: 'http:' },
      Intl,
      URLSearchParams,
    });
    return textOf(res);
  };

  const earlier = mkOutcome('OLD-1', 'earlier', exact900);
  const poCard = renderCard([earlier, mkOutcome('NEW-PO', 'proof_open', exact200)], true);
  assert.match(poCard, /0 of 1 landed/u);
  assert.match(poCard, /1 change passed its checks with the proof open\./u);
  assert.match(poCard, /1 change landed before 1\.6\.0 under the earlier rule\./u);
  assert.match(poCard, /2\.00/u);
  assert.doesNotMatch(poCard, /9\.00|11\.00/u);

  const nvCard = renderCard([earlier, mkOutcome('NEW-NV', 'not_verified', exact200)], true);
  assert.match(nvCard, /0 of 1 landed/u);
  assert.match(nvCard, /1 landed without a proof recorded here\./u);
  assert.match(nvCard, /2\.00/u);
  assert.doesNotMatch(nvCard, /9\.00|11\.00/u);

  const pureEarlierCard = renderCard([earlier], true);
  assert.match(pureEarlierCard, /Changes with passed checks/u);
  assert.match(pureEarlierCard, /1 of 1 landed/u);
  assert.match(pureEarlierCard, /9\.00/u);
});
