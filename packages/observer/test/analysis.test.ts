import assert from 'node:assert/strict';
import test from 'node:test';
import { checkCatalog } from '@temrax/pricing';
import type { ObserverEvent } from '@temrax/schema/observer-event';
import {
  analyze,
  defaultPredicate,
  mergedWithRouterApprovalPredicate,
  type DeliveryFacts,
} from '../src/index.ts';
import { event, journal, routerResult, sha256, tokens } from './support/events.ts';

// Invented models and rates in USD per million tokens; every amount below is calculated by hand.
const catalog = checkCatalog({
  schemaVersion: 1,
  models: {
    'invented-author': {
      provider: 'anthropic',
      inputPerMillion: 3,
      outputPerMillion: 15,
      reasoningPerMillion: 15,
      cachedInputPerMillion: 0.3,
      cacheWrite5mPerMillion: 3.75,
      cacheWrite1hPerMillion: 6,
      source: 'https://example.invalid/prices',
      retrievedAt: '2026-01-03',
    },
    'invented-reviewer': {
      provider: 'openai',
      inputPerMillion: 2,
      outputPerMillion: 10,
      reasoningPerMillion: 10,
      containerSmallPerSession: 0,
      cachedInputPerMillion: 0.2,
      cacheWrite30mPerMillion: 2.5,
      cacheWrite12hPerMillion: 5,
      longContext: {
        thresholdInputTokens: 1_000_000,
        inputPerMillion: 4,
        cachedInputPerMillion: 0.4,
        cacheWrite30mPerMillion: 5,
        cacheWrite12hPerMillion: 10,
        outputPerMillion: 15,
      },
      source: 'https://example.invalid/prices',
      retrievedAt: '2026-01-02',
    },
  },
});

const session = sha256('toy-session\nauthor');
const one = { delivery: 'TOY.1' };
const merged: DeliveryFacts = {
  delivery: 'TOY.1',
  merges: [
    {
      delivery: 'TOY.1',
      commit: 'a'.repeat(40),
      tree: 'b'.repeat(40),
      mergedAt: '2026-01-02T10:00:00.000Z',
      pullRequest: 11,
    },
  ],
};
const open: DeliveryFacts = { delivery: 'TOY.2', merges: [] };
const author = (input: number, output: number, at: string, context = {}) =>
  event(
    'usage',
    {
      provider: 'anthropic',
      model: 'invented-author',
      billing: null,
      tokens: tokens(input, output),
    },
    { adapter: 'claude-transcript', at, context: { session, ...context } },
  );
const span = (name: string, edge: 'start' | 'end', at: string, phase: string, wait = false) =>
  event(
    'time_span',
    wait
      ? { span: sha256(name), edge, phase, activity: 'wait', waitReason: 'owner' }
      : { span: sha256(name), edge, phase, activity: 'work', waitReason: null },
    {
      adapter: 'toy-adapter',
      at,
      context: { ...one, ...(phase === 'delivery' ? { session } : {}) },
    },
  );
const reviewer = (input: number, output: number, recordedUsd: number | null) => ({
  model: 'invented-reviewer',
  input,
  output,
  recordedUsd,
});

test('parallel runs and a queue stay have separate durations and one delivery wait', () => {
  const wait = (
    name: string,
    phase: string,
    from: number,
    until: number,
    context: ObserverEvent['context'] = one,
  ) =>
    (['start', 'end'] as const).map((edge) =>
      event(
        'time_span',
        { span: name, edge, phase, activity: 'wait', waitReason: 'ci' },
        {
          context,
          at: new Date(Date.UTC(2026, 0, 2, 9, 0, edge === 'start' ? from : until)).toISOString(),
        },
      ),
    );
  const [item] = analyze({
    journalLines: journal([
      ...wait('inside', 'ci', 25, 30),
      ...wait('queue', 'queue', 20, 45),
      ...wait('overlaps', 'ci', 10, 23),
      ...wait('later', 'ci', 50, 60),
      ...wait('session', 'ci', 12, 15, { ...one, session }),
    ]),
    attribution: { attributed: [] },
    deliveries: [merged],
    predicate: defaultPredicate,
    catalog,
    expectedSources: [],
  }).deliveries;
  assert.deepEqual(item!.secondsByPhase, { ci: 5 + 13 + 10 + 3, queue: 25 });
  // The union is [10,45] and [50,60]. The three seconds of session wait stay separate.
  assert.deepEqual(item!.waitSecondsByReason, { ci: 35 + 10 + 3 });
});

// One delivery with a failed review round, an approval, a QA call, a verification, an owner wait,
// classified interventions and one expected source that never reported; an open second delivery;
// one usage that no window holds.
function world() {
  const authorUsage = author(1000, 100, '2026-01-02T09:00:00Z');
  const elsewhere = author(10, 0, '2026-01-02T12:00:00Z');
  const events: ObserverEvent[] = [
    span('window', 'start', '2026-01-02T08:00:00Z', 'delivery'),
    authorUsage,
    span('window', 'end', '2026-01-02T10:00:00Z', 'delivery'),
    ...routerResult(
      'r1',
      {
        operation: 'review',
        status: 'finished',
        verdict: 'request_changes',
        findings: { blocker: 0, major: 2, minor: 0 },
      },
      [reviewer(1000, 100, 0.004)],
      { ...one, role: 'review-of-toy' },
    ),
    ...routerResult(
      'r2',
      {
        operation: 'review',
        status: 'finished',
        verdict: 'approve',
        findings: { blocker: 0, major: 0, minor: 1 },
      },
      [reviewer(800, 50, 0.003)],
      { ...one, role: 'review-of-toy' },
    ),
    ...routerResult(
      'qa',
      { operation: 'qa', status: 'finished', verdict: null, findings: null },
      [reviewer(400, 20, 0.001)],
      one,
    ),
    span('review', 'start', '2026-01-02T09:10:00Z', 'review'),
    span('review', 'end', '2026-01-02T09:20:00Z', 'review'),
    span('verify', 'start', '2026-01-02T09:20:00Z', 'verification'),
    span('verify', 'end', '2026-01-02T09:30:00Z', 'verification'),
    span('owner', 'start', '2026-01-02T09:40:00Z', 'owner', true),
    span('owner', 'end', '2026-01-02T09:50:00Z', 'owner', true),
    event(
      'verification_outcome',
      {
        run: sha256('toy-run'),
        status: 'passed',
        complete: true,
        gateValid: true,
        candidate: 'c'.repeat(40),
      },
      { adapter: 'verify-result', at: '2026-01-02T09:30:00Z', context: one },
    ),
    event(
      'intervention',
      { class: 'correction', count: 1 },
      { at: '2026-01-02T09:45:00Z', context: one },
    ),
    event(
      'intervention',
      { class: 'approval', count: 2 },
      { at: '2026-01-02T09:55:00Z', context: one },
    ),
    author(100, 10, '2026-01-03T09:00:00Z', { delivery: 'TOY.2' }),
    elsewhere,
  ];
  return { events, authorUsage, elsewhere };
}

test('a hand-calculated delivery: full cost with the failed round, coverage, interventions and shares', () => {
  const { events, authorUsage } = world();
  const analysis = analyze({
    journalLines: journal(events),
    attribution: { attributed: [{ eventId: authorUsage.eventId, unit: one }] },
    deliveries: [merged, open],
    predicate: mergedWithRouterApprovalPredicate,
    catalog,
    expectedSources: ['claude-transcript', 'router-result', 'codex-rollout'],
  });
  const [first, second] = analysis.deliveries;
  // Author, per response, exact: 1,000 × 3 + 100 × 15 = 4,500 micro-USD.
  // Reviews, from the recorded amounts plus half a micro-USD each: 4,000.5 (the failed round) and
  // 3,000.5; QA 1,000.5. Each is below its usage's bound (1,000 × 5 + 100 × 10 = 6,000; 800 × 5 +
  // 50 × 10 = 4,500; 400 × 5 + 20 × 10 = 2,200 micro-USD).
  // Total: 4,500 + 4,000.5 + 3,000.5 + 1,000.5 = 12,501.5 micro-USD, an upper bound.
  assert.deepEqual(
    [first!.cost.valued, first!.cost.method, first!.cost.minNano, first!.cost.maxNano],
    [4, 'upper', null, 12_501_500n],
  );
  assert.equal(first!.costByPart.review!.maxNano, 7_001_000n);
  assert.equal(first!.costByPart.qa!.maxNano, 1_000_500n);
  assert.deepEqual([first!.costByPart.verification, first!.costByPart.gate], [null, null]);
  // Shares of the upper amount in parts per million: 7,001,000 / 12,501,500 and 1,000,500 /
  // 12,501,500, rounded down.
  assert.deepEqual(first!.costShares, {
    architect: null,
    worker: 359956,
    review: 560_012,
    qa: 80_030,
    verification: null,
    gate: null,
  });
  // Time: the work window is 7,200 s; review and verification 600 s each, 83,333 per million.
  assert.deepEqual(first!.secondsByPhase, {
    delivery: 7200,
    review: 600,
    verification: 600,
    owner: 600,
  });
  assert.deepEqual(first!.waitSecondsByReason, { owner: 600 });
  assert.deepEqual(first!.timeShares, {
    review: 83_333,
    qa: null,
    verification: 83_333,
    gate: null,
  });
  assert.equal(first!.openSpans, 0);
  assert.deepEqual(first!.interventions, { correction: 1, approval: 2 });
  // The expected Codex source never reported: the run's coverage is not complete.
  assert.deepEqual(first!.coverage, {
    sources: { 'claude-transcript': true, 'router-result': true, 'codex-rollout': false },
    gapEvents: {},
    sessionGapEvents: {},
    runs: {},
    gapEventIds: [],
    complete: false,
  });
  assert.deepEqual(first!.judgement, { checked: true, reasons: [] });
  // The open delivery: 100 × 3 + 10 × 15 = 450 micro-USD; no intervention recorded is unknown.
  assert.deepEqual(
    [second!.cost.maxNano, second!.judgement.checked, second!.interventions],
    [450_000n, false, null],
  );
  // Cost per checked delivery: TOY.1 alone. Full cost per successful delivery: both deliveries'
  // cost over the one checked: 12,501.5 + 450 = 12,951.5 micro-USD.
  assert.deepEqual(
    [analysis.costPerCheckedDelivery.deliveries, analysis.costPerCheckedDelivery.perDelivery],
    [1, { minNano: null, maxNano: 12_501_500n }],
  );
  assert.deepEqual(
    [
      analysis.fullCostPerSuccessfulDelivery.deliveries,
      analysis.fullCostPerSuccessfulDelivery.total.maxNano,
    ],
    [1, 12_951_500n],
  );
  // The usage no window holds stays beside both figures: 10 × 3 = 30 micro-USD.
  assert.deepEqual([analysis.unattributed.valued, analysis.unattributed.maxNano], [1, 30_000n]);
  assert.deepEqual(
    [analysis.supersededAttempts, analysis.usageWithoutBasis, analysis.refusedLines],
    [0, 0, 0],
  );
});

test('the default predicate leaves untimed router reviews unordered; the figures follow the predicate', () => {
  const { events, authorUsage } = world();
  const analysis = analyze({
    journalLines: journal(events),
    attribution: { attributed: [{ eventId: authorUsage.eventId, unit: one }] },
    deliveries: [merged, open],
    predicate: defaultPredicate,
    catalog,
    expectedSources: [],
  });
  assert.deepEqual(analysis.deliveries[0]!.judgement, {
    checked: false,
    reasons: ['review_order_unknown'],
  });
  // No successful delivery: no figure, never a division by zero or a zero cost.
  assert.deepEqual(
    [
      analysis.costPerCheckedDelivery.perDelivery,
      analysis.fullCostPerSuccessfulDelivery.perDelivery,
    ],
    [null, null],
  );
  assert.equal(analysis.fullCostPerSuccessfulDelivery.total.maxNano, 12_951_500n);
});

test('per-response usage of a run supersedes the router attempt of the same run, so nothing counts twice', () => {
  const run = 'toy-review-run';
  const reviewerResponse = event(
    'usage',
    { provider: 'openai', model: 'invented-reviewer', billing: 'api', tokens: tokens(1000, 100) },
    { adapter: 'codex-rollout', at: '2026-01-02T09:05:00Z', context: { ...one, run } },
  );
  const events = [
    reviewerResponse,
    ...routerResult(
      'bound',
      {
        operation: 'review',
        status: 'finished',
        verdict: 'approve',
        findings: { blocker: 0, major: 0, minor: 0 },
      },
      [reviewer(1000, 100, 0.003)],
      { ...one, run },
    ),
  ];
  const analysis = analyze({
    journalLines: journal(events),
    attribution: { attributed: [] },
    deliveries: [merged],
    predicate: mergedWithRouterApprovalPredicate,
    catalog,
    expectedSources: [],
  });
  // Only the response: 1,000 × 2 + 100 × 10 = 3,000 micro-USD, exact.
  assert.deepEqual(
    [
      analysis.deliveries[0]!.cost.valued,
      analysis.deliveries[0]!.cost.method,
      analysis.deliveries[0]!.cost.maxNano,
    ],
    [1, 'exact', 3_000_000n],
  );
  assert.equal(analysis.supersededAttempts, 1);
});

test('gaps stay gaps: an unknown model and a refused journal line are counted, never zero', () => {
  const unknown = event(
    'usage',
    { provider: 'anthropic', model: 'invented-none', billing: null, tokens: tokens(10, 1) },
    { adapter: 'claude-transcript', at: '2026-01-02T09:00:00Z', context: one },
  );
  const gapEvent = event(
    'gap',
    { dimension: 'usage', reason: 'missing_usage', records: 2 },
    { context: one },
  );
  const lines = [...journal([unknown, gapEvent]), '{"not":"an entry"}'];
  const analysis = analyze({
    journalLines: lines,
    attribution: { attributed: [] },
    deliveries: [merged],
    predicate: mergedWithRouterApprovalPredicate,
    catalog,
    expectedSources: ['claude-transcript'],
  });
  const [delivery] = analysis.deliveries;
  assert.deepEqual(
    [delivery!.cost.valued, delivery!.cost.maxNano, delivery!.cost.gaps.model_not_in_catalog],
    [0, null, 1],
  );
  assert.deepEqual(delivery!.coverage.gapEvents, { 'usage/missing_usage': 2 });
  assert.equal(delivery!.coverage.complete, false);
  assert.equal(analysis.refusedLines, 1);
});

test('the analysis reads its inputs by their exact shape', () => {
  const base = {
    journalLines: [],
    attribution: { attributed: [] },
    deliveries: [merged],
    predicate: mergedWithRouterApprovalPredicate,
    catalog,
    expectedSources: [],
  };
  for (const attribution of [
    null,
    { attributed: 'none' },
    { attributed: [{ eventId: 'short', unit: one }] },
    { attributed: [{ eventId: 'a'.repeat(64), unit: { delivery: 'has space' } }] },
    { attributed: [{ eventId: 'a'.repeat(64), unit: { delivery: 7 } }] },
  ])
    assert.throws(
      () => analyze({ ...base, attribution: attribution as never }),
      TypeError,
      JSON.stringify(attribution),
    );
  assert.throws(() => analyze({ ...base, expectedSources: [7] as never }), TypeError);
});

test('a delivery its usage names without a known merge is open and still counts in the full cost', () => {
  const usage = author(100, 10, '2026-01-03T09:00:00Z', { delivery: 'TOY.7' });
  const approvedOnly = routerResult(
    'only-approval',
    {
      operation: 'review',
      status: 'finished',
      verdict: 'approve',
      findings: { blocker: 0, major: 0, minor: 0 },
    },
    [],
    one,
  );
  const analysis = analyze({
    journalLines: journal([usage, ...approvedOnly]),
    attribution: { attributed: [] },
    // TOY.1 is merged and approved but has no cost; TOY.7 is not known to Git.
    deliveries: [merged],
    predicate: mergedWithRouterApprovalPredicate,
    catalog,
    expectedSources: [],
  });
  assert.deepEqual(
    analysis.deliveries.map((item) => [item.delivery, item.judgement.checked, item.cost.maxNano]),
    [
      ['TOY.1', true, null],
      ['TOY.7', false, 450_000n],
    ],
  );
  // Cost per checked delivery leaves out a checked delivery without any valued cost; the full cost
  // per successful delivery divides every delivery's cost (450 micro-USD) by the checked one.
  assert.deepEqual(
    [analysis.costPerCheckedDelivery.deliveries, analysis.costPerCheckedDelivery.perDelivery],
    [0, null],
  );
  assert.deepEqual(
    [
      analysis.fullCostPerSuccessfulDelivery.deliveries,
      analysis.fullCostPerSuccessfulDelivery.perDelivery,
    ],
    [1, { minNano: 450_000n, maxNano: 450_000n }],
  );
});

test('an idle session adds neither elapsed time nor a missing usage warning', () => {
  const morning = sha256('morning');
  const window = (session: string, edge: 'start' | 'end', at: string) =>
    event(
      'time_span',
      { span: sha256(session), phase: 'delivery', activity: 'work', edge, waitReason: null },
      { adapter: 'git-work-window', at, context: { ...one, session } },
    );
  const gap = (session: string) =>
    event(
      'gap',
      { dimension: 'usage', reason: 'missing_usage', records: 1 },
      { adapter: 'claude-transcript', context: { session } },
    );
  const present = [
    window(session, 'start', '2026-01-02T09:00:00Z'),
    author(100, 10, '2026-01-02T09:40:00Z'),
  ];
  const idle = [
    author(100, 10, '2026-01-02T00:30:00Z', { session: morning }),
    window(morning, 'start', '2026-01-02T00:40:00Z'),
    window(morning, 'end', '2026-01-02T09:00:00Z'),
    gap(morning),
  ];
  const measure = (...extra: ObserverEvent[]) => {
    const [change] = analyze({
      journalLines: journal([...present, ...extra]),
      attribution: { attributed: [] },
      deliveries: [merged],
      predicate: defaultPredicate,
      catalog,
      expectedSources: [],
    }).deliveries;
    const { startedAt, mergedAt } = change!.processFacts;
    return [
      change!.secondsByPhase,
      (Date.parse(mergedAt!) - Date.parse(startedAt!)) / 60_000,
      change!.coverage.sessionGapEvents,
    ];
  };
  assert.deepEqual(measure(), [{}, 20, {}]);
  assert.deepEqual(measure(...idle), [{}, 20, {}]);
  assert.deepEqual(measure(...idle, author(1, 1, '2026-01-02T09:00:00Z', { session: morning })), [
    {},
    20,
    {},
  ]);
  assert.deepEqual(measure(...idle, gap(session)), [{}, 20, { 'usage/missing_usage': 1 }]);
  const after = author(1, 1, '2026-01-02T10:01:00Z', { session: morning });
  assert.deepEqual(measure(window(morning, 'start', '2026-01-02T00:40:00Z'), after, gap(morning)), [
    {},
    20,
    {},
  ]);
  const working = author(1, 1, '2026-01-02T08:00:00Z', { session: morning });
  assert.deepEqual(measure(...idle, working), [
    { delivery: 30000 },
    120,
    { 'usage/missing_usage': 1 },
  ]);
});

test('a gap event alone leaves the coverage incomplete', () => {
  const usage = author(100, 10, '2026-01-02T09:00:00Z', one);
  const gapEvent = event(
    'gap',
    { dimension: 'time', reason: 'missing_time', records: 1 },
    { context: one },
  );
  const analysis = analyze({
    journalLines: journal([usage, gapEvent]),
    attribution: { attributed: [] },
    deliveries: [merged],
    predicate: mergedWithRouterApprovalPredicate,
    catalog,
    expectedSources: ['claude-transcript'],
  });
  const [delivery] = analysis.deliveries;
  assert.deepEqual(
    [
      delivery!.cost.valued,
      delivery!.coverage.sources,
      delivery!.coverage.gapEvents,
      delivery!.coverage.complete,
    ],
    [1, { 'claude-transcript': true }, { 'time/missing_time': 1 }, false],
  );
});

test('delivery facts and the predicate are read by their exact shape', () => {
  const base = {
    journalLines: [],
    attribution: { attributed: [] },
    deliveries: [merged],
    predicate: mergedWithRouterApprovalPredicate,
    catalog,
    expectedSources: [],
  };
  const merge = merged.merges[0]!;
  for (const deliveries of [
    'TOY.1',
    [null],
    [{ delivery: 'has space', merges: [] }],
    [{ delivery: 'TOY.1', merges: 'none' }],
    [{ delivery: 'TOY.1', merges: [{ ...merge, delivery: 'TOY.2' }] }],
    [{ delivery: 'TOY.1', merges: [{ ...merge, mergedAt: '2026-02-30T10:00:00Z' }] }],
    [{ delivery: 'TOY.1', merges: [{ ...merge, mergedAt: 'yesterday' }] }],
    [{ delivery: 'TOY.1', merges: [{ ...merge, commit: 'HEAD' }] }],
    [{ delivery: 'TOY.1', merges: [{ ...merge, pullRequest: '11' }] }],
    [merged, merged],
  ])
    assert.throws(
      () => analyze({ ...base, deliveries: deliveries as never }),
      TypeError,
      JSON.stringify(deliveries),
    );
  for (const predicate of [null, { id: 'toy' }, { judge: () => ({ checked: true, reasons: [] }) }])
    assert.throws(() => analyze({ ...base, predicate: predicate as never }), TypeError);
  // A predicate checks the facts it is given, also when called directly.
  assert.throws(
    () =>
      defaultPredicate.judge({ delivery: 'TOY.1', merges: [{ ...merge, tree: 'b' }] } as never, []),
    TypeError,
  );
});
