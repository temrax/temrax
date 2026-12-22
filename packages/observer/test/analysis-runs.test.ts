import assert from 'node:assert/strict';
import test from 'node:test';
import { checkCatalog } from '@temrax/pricing';
import type { ObserverEvent } from '@temrax/schema/observer-event';
import {
  analyze,
  mergedWithRouterApprovalPredicate,
  readCommitDeliveries,
  readDeliveryMerges,
  readWorkWindows,
  stretchesOf,
  type DeliveryFacts,
} from '../src/index.ts';
import { git, ID_PATTERN, MAIN, toy } from './support/deliveries.ts';
import { event, journal, reviewRound, routerResult, sha256, tokens } from './support/events.ts';

// Invented models and rates in USD per million tokens; amounts calculated by hand.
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
      source: 'https://example.invalid/prices',
      retrievedAt: '2026-01-02',
    },
  },
});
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
const session = sha256('toy-session\nauthor');
const base = {
  deliveries: [merged],
  predicate: mergedWithRouterApprovalPredicate,
  catalog,
  expectedSources: [],
};
const reviewerResponse = (context: object) =>
  event(
    'usage',
    {
      provider: 'openai',
      model: 'invented-reviewer',
      billing: 'api',
      tokens: { input: 1000, cachedInput: 0, cacheWrite: 0, output: 100, reasoning: 0 },
    },
    { adapter: 'codex-rollout', at: '2026-01-02T09:05:00Z', context: { session, ...context } },
  );
const approval = (run: string) =>
  routerResult(
    `review-${run}`,
    {
      operation: 'review',
      status: 'finished',
      verdict: 'approve',
      findings: { blocker: 0, major: 0, minor: 0 },
    },
    [{ model: 'invented-reviewer', input: 1000, output: 100, recordedUsd: null }],
    { ...one, run },
  );

test('a run the attribution gives supersedes the router attempt of that run, and keeps its part', () => {
  const response = reviewerResponse({});
  const analysis = analyze({
    ...base,
    journalLines: journal([response, ...approval('toy-run')]),
    attribution: {
      attributed: [{ eventId: response.eventId, unit: { delivery: 'TOY.1', run: 'toy-run' } }],
    },
  });
  const [delivery] = analysis.deliveries;
  // The response alone: 1,000 × 2 + 100 × 10 = 3,000 micro-USD, exact, as review cost.
  assert.deepEqual(
    [delivery!.cost.valued, delivery!.cost.maxNano, delivery!.costByPart.review!.maxNano],
    [1, 3_000_000n, 3_000_000n],
  );
  assert.equal(delivery!.costShares.review, 1_000_000);
  assert.equal(analysis.supersededAttempts, 1);
  // Coverage per run: the run's adapters.
  assert.deepEqual(delivery!.coverage.runs, {
    'toy-run': { adapters: ['codex-rollout', 'router-result'], gapEvents: {} },
  });
});

test('a stored review or QA run is one open cost of its part until its result is read', () => {
  const at = '2026-02-01T00:00:00Z';
  const [result, verdict] = reviewRound(1, 'TOY.1', at, 'c'.repeat(40), 'd'.repeat(40));
  assert.ok(result && verdict?.schemaVersion === 2);
  const { source, payload } = verdict;
  // The record of a blocked run does not say whether a model was called before it ended.
  const plan: ObserverEvent = {
    ...verdict,
    eventId: sha256('toy-plan'),
    source: { ...source, adapter: 'role-result' },
    payload: {
      ...payload,
      operation: 'qa',
      verdict: null,
      findings: null,
      roleState: 'blocked',
      result: sha256('toy-plan-result'),
    },
  };
  function open(...events: ObserverEvent[]) {
    const [row] = analyze({
      ...base,
      journalLines: journal(events),
      attribution: { attributed: [] },
    }).deliveries;
    const { review, qa } = row!.costByPart;
    const gaps = [review!, qa!, row!.cost].map((total) => total.gaps.missing_usage);
    return [...gaps, row!.coverage.complete];
  }
  assert.deepEqual(open(verdict, plan), [1, 1, 2, false]);
  // Another record of the same result adds nothing.
  const again = { ...verdict, eventId: sha256('toy-verdict-again') };
  assert.deepEqual(open(verdict, again), [1, 0, 1, false]);
  // This result was read and shows no call.
  for (const events of [
    [result, verdict],
    [verdict, result],
  ])
    assert.deepEqual(open(...events), [0, 0, 0, true]);
});

test('a priced turn covers its rollout once in either order and an unpriced one preserves a measured response', () => {
  const adapter = 'router-work-result';
  const run = sha256('work-job\ntoy-turn');
  const response = reviewerResponse({});
  const attribution = {
    attributed: [{ eventId: response.eventId, unit: { ...one, run, role: 'author' } }],
  };
  for (const priced of [true, false]) {
    const turn = event(
      'usage',
      {
        provider: 'openai',
        model: priced ? 'invented-reviewer' : 'invented-unlisted',
        billing: 'subscription',
        tokens: tokens(2000, 200),
      },
      {
        adapter,
        context: { ...one, role: 'author', run, session, client: 'router' },
        eventId: sha256([adapter, run, 'usage', 'attempt-0'].join('\n')),
      },
    );
    for (const events of [
      [response, turn],
      [turn, response],
    ]) {
      const analysis = analyze({ ...base, attribution, journalLines: journal(events) });
      const row = analysis.deliveries[0]!;
      // At 2 and 10 USD per million, 6,000 micro-USD for the whole turn or 3,000
      // for just the response that is known. Neither belongs to the review share.
      assert.equal(row.cost.valued, 1);
      assert.equal(row.cost.maxNano, priced ? 6_000_000n : 3_000_000n);
      assert.equal(row.costByPart.review!.valued, 0);
      assert.equal(row.cost.gaps.model_not_in_catalog, priced ? 0 : 1);
      assert.equal(analysis.unattributed.valued, 0);
    }
  }
});

test('a priced job without a clock covers only responses outside other jobs of its conversation', () => {
  const adapter = 'router-work-result';
  const attempt = (run: string, priced: boolean) =>
    event(
      'usage',
      {
        provider: 'openai',
        model: priced ? 'invented-reviewer' : 'invented-unlisted',
        billing: 'subscription',
        tokens: tokens(2000, 200),
      },
      { adapter, context: { ...one, role: 'author', run, session } },
    );
  const timed = sha256('timed');
  const untimed = sha256('untimed');
  const edges = (['start', 'end'] as const).map((edge) =>
    event(
      'time_span',
      { span: timed, edge, activity: 'work', phase: 'turn', waitReason: null },
      {
        adapter,
        context: { ...one, run: timed, session },
        at: edge === 'start' ? '2026-01-02T09:04:00Z' : '2026-01-02T09:06:00Z',
      },
    ),
  );
  const inside = reviewerResponse({});
  const outside = { ...reviewerResponse({}), occurredAt: '2026-01-02T09:06:00.000000001Z' };
  const unrelated = reviewerResponse({ session: sha256('unrelated') });
  for (const state of ['priced', 'unpriced', 'missing']) {
    const events = [inside, outside, unrelated, ...edges, attempt(untimed, true)];
    if (state !== 'missing') events.push(attempt(timed, state === 'priced'));
    for (const order of [events, events.toReversed()]) {
      const analysis = analyze({
        ...base,
        journalLines: journal(order),
        attribution: { attributed: [] },
      });
      // The timed response keeps its value on the delivery unless its own
      // attempt is priced. Only the unrelated conversation stays unassigned.
      assert.equal(
        analysis.deliveries[0]!.cost.maxNano,
        state === 'priced' ? 12_000_000n : 9_000_000n,
      );
      assert.equal(analysis.unattributed.maxNano, 3_000_000n);
    }
  }
});

test('an unpriced job without a clock assigns the measured response to its delivery', () => {
  const usage = reviewerResponse({});
  const turn = event(
    'usage',
    {
      provider: 'openai',
      model: 'invented-unlisted',
      billing: 'subscription',
      tokens: tokens(2000, 200),
    },
    {
      adapter: 'router-work-result',
      context: { ...one, role: 'author', run: sha256('job'), session },
    },
  );
  const analysis = analyze({
    ...base,
    journalLines: journal([turn, usage]),
    attribution: { attributed: [] },
  });
  assert.equal(analysis.unattributed.valued, 0);
  assert.equal(analysis.deliveries[0]!.cost.maxNano, 3_000_000n);
  assert.equal(analysis.deliveries[0]!.cost.gaps.model_not_in_catalog, 1);
});

test('a response outside a work window belongs to the conversation even without attempt usage', () => {
  const adapter = 'router-work-result';
  const run = sha256('first');
  const context = { ...one, session, run, role: 'author' };
  const missing = (job: typeof context) =>
    event(
      'gap',
      {
        dimension: 'usage',
        reason: 'missing_usage',
        records: 1,
      },
      { adapter, context: job },
    );
  const edges = (['start', 'end'] as const).map((edge) =>
    event(
      'time_span',
      { span: run, edge, activity: 'work', phase: 'turn', waitReason: null },
      { adapter, context, at: edge === 'start' ? '2026-01-02T09:00:00Z' : '2026-01-02T09:01:00Z' },
    ),
  );
  const response = reviewerResponse({});
  const analyzeJobs = (...jobs: ObserverEvent[]) =>
    analyze({
      ...base,
      journalLines: journal([response, ...edges, ...jobs]),
      attribution: { attributed: [] },
    });
  const first = missing(context);
  const second = missing({ ...context, run: sha256('second') });
  for (const reading of [analyzeJobs(first), analyzeJobs(first, second)]) {
    assert.equal(reading.deliveries[0]!.cost.maxNano, 3_000_000n);
    assert.equal(reading.unattributed.valued, 0);
  }
  const other = missing({ ...context, run: sha256('another'), delivery: 'TOY.2' });
  for (const reading of [analyzeJobs(first, other), analyzeJobs(other, first)]) {
    assert.equal(reading.deliveries[0]!.cost.valued, 0);
    assert.equal(reading.unattributed.maxNano, 3_000_000n);
  }
});

test('an event repeated in the journal is valued once; an id with two contents is left out', () => {
  const usage = event(
    'usage',
    { provider: 'anthropic', model: 'invented-author', billing: null, tokens: tokens(100, 10) },
    { adapter: 'claude-transcript', at: '2026-01-02T09:00:00Z', context: one },
  );
  // The same event observed again later is the same event.
  const again = { ...usage, observedAt: '2026-02-02T00:00:00Z' } as ObserverEvent;
  const repeated = analyze({
    ...base,
    journalLines: journal([usage, again]),
    attribution: { attributed: [] },
  });
  // 100 × 3 + 10 × 15 = 450 micro-USD, once.
  assert.deepEqual(
    [
      repeated.deliveries[0]!.cost.valued,
      repeated.deliveries[0]!.cost.maxNano,
      repeated.duplicateEvents,
    ],
    [1, 450_000n, 1],
  );
  const other = {
    ...usage,
    payload: { ...usage.payload, tokens: tokens(200, 10) },
  } as ObserverEvent;
  const conflicting = analyze({
    ...base,
    journalLines: journal([usage, other]),
    attribution: { attributed: [] },
  });
  assert.deepEqual(
    [conflicting.deliveries[0]!.cost.valued, conflicting.conflictingEventIds],
    [0, 1],
  );
});

test('an event read again under other versions is valued once; with other content it is left out', () => {
  const usage = event(
    'usage',
    { provider: 'anthropic', model: 'invented-author', billing: null, tokens: tokens(100, 10) },
    { adapter: 'claude-transcript', at: '2026-01-02T09:00:00Z', context: one },
  );
  // A version is an attribute: a newer adapter and another format version name the same event.
  const reread = {
    ...usage,
    observedAt: '2026-02-02T00:00:00Z',
    source: { ...usage.source, adapterVersion: 2, formatVersion: '2' },
  } as ObserverEvent;
  const repeated = analyze({
    ...base,
    journalLines: journal([usage, reread]),
    attribution: { attributed: [] },
  });
  assert.deepEqual(
    [
      repeated.deliveries[0]!.cost.valued,
      repeated.deliveries[0]!.cost.maxNano,
      repeated.duplicateEvents,
      repeated.conflictingEventIds,
    ],
    [1, 450_000n, 1, 0],
  );
  const changed = {
    ...reread,
    payload: { ...usage.payload, tokens: tokens(200, 10) },
  } as ObserverEvent;
  const conflicting = analyze({
    ...base,
    journalLines: journal([usage, changed]),
    attribution: { attributed: [] },
  });
  assert.deepEqual(
    [conflicting.deliveries[0]!.cost.valued, conflicting.conflictingEventIds],
    [0, 1],
  );
});

test("a gap that names only one of the delivery's sessions marks its coverage, without being given to it", () => {
  const usage = event(
    'usage',
    { provider: 'anthropic', model: 'invented-author', billing: null, tokens: tokens(100, 10) },
    { adapter: 'claude-transcript', at: '2026-01-02T09:00:00Z', context: { session } },
  );
  const sessionGap = event(
    'gap',
    { dimension: 'usage', reason: 'missing_usage', records: 3 },
    { adapter: 'claude-transcript', context: { session } },
  );
  const otherGap = event(
    'gap',
    { dimension: 'usage', reason: 'missing_usage', records: 5 },
    { adapter: 'claude-transcript', context: { session: sha256('toy-session\nother') } },
  );
  const analysis = analyze({
    ...base,
    expectedSources: ['claude-transcript'],
    journalLines: journal([usage, sessionGap, otherGap]),
    attribution: { attributed: [{ eventId: usage.eventId, unit: one }] },
  });
  const [delivery] = analysis.deliveries;
  assert.deepEqual(
    [
      delivery!.coverage.gapEvents,
      delivery!.coverage.sessionGapEvents,
      delivery!.coverage.complete,
    ],
    [{}, { 'usage/missing_usage': 3 }, false],
  );
});

test('expected sources are adapter ids, so no path or branch name can enter the output', () => {
  for (const expectedSources of [
    ['C:/toy/folder'],
    ['toy/branch'],
    ['Has Space'],
    ['claude-transcript', 'claude-transcript'],
    [''],
    ['-toy'],
  ])
    assert.throws(
      () =>
        analyze({ ...base, expectedSources, journalLines: [], attribution: { attributed: [] } }),
      TypeError,
      JSON.stringify(expectedSources),
    );
  for (const unit of [{ run: 'has space' }, { run: 7 }, null])
    assert.throws(
      () =>
        analyze({
          ...base,
          journalLines: [],
          attribution: { attributed: [{ eventId: 'a'.repeat(64), unit }] } as never,
        }),
      TypeError,
    );
});

test('a reviewed commit binds to the delivery its own branch line delivered, never through the main line', async (t) => {
  const repo = toy(t);
  const start = git(repo.repository, null, 'rev-parse', 'HEAD').trim();
  const worktree = repo.worktree('toy-bind', 'toy/bind', '2026-01-01T01:00:00Z');
  repo.commitIn(worktree, '2026-01-01T01:10:00Z', 'claim.txt', 'claim\n', 'TOY.1 Claim');
  const reviewed = git(worktree, null, 'rev-parse', 'HEAD').trim();
  repo.squash('toy/bind', '2026-01-01T02:00:00Z', 'TOY.1 Bind (#31)');
  const { merges } = await readDeliveryMerges(repo.repository, {
    main: MAIN,
    idPattern: ID_PATTERN,
  });
  const unknown = 'f'.repeat(40);
  const bound = await readCommitDeliveries(repo.repository, {
    commits: [reviewed, start, unknown],
    merges,
    main: MAIN,
  });
  // The branch's own commit binds; the main line's start commit is in the branch too, but it binds
  // nothing; an unknown commit binds nothing.
  assert.deepEqual(
    [bound.get(reviewed), bound.get(start), bound.get(unknown)],
    ['TOY.1', null, null],
  );
});

test('a worktree whose reflog holds nothing gives no window, whatever it has checked out', async (t) => {
  const repo = toy(t);
  const worktree = repo.worktree('toy-expired', 'toy/expired', '2026-01-01T01:00:00Z');
  repo.commitIn(worktree, '2026-01-01T01:10:00Z', 'claim.txt', 'claim\n', 'TOY.1 Claim');
  repo.squash('toy/expired', '2026-01-01T02:00:00Z', 'TOY.1 Expired (#41)');
  const { merges } = await readDeliveryMerges(repo.repository, {
    main: MAIN,
    idPattern: ID_PATTERN,
  });
  const read = () =>
    readWorkWindows(repo.repository, {
      sessions: [{ session, worktree, since: '2026-01-01T00:30:00Z' }],
      merges,
      main: MAIN,
      observedAt: '2026-01-02T00:00:00Z',
      stream: 'operational',
    });
  // With its reflog, the window opens at the oldest entry, not at the session's earlier start.
  const before = await read();
  assert.equal(before.lines.length > 0, true);
  const first = JSON.parse(before.lines[0]!) as ObserverEvent;
  assert.equal(first.occurredAt! > '2026-01-01T00:30:00Z', true);
  git(worktree, null, 'reflog', 'expire', '--expire=all', '--all');
  const after = await read();
  assert.deepEqual([after.lines.length, after.placed], [0, 0]);
});

test('a branch name deleted and reused for another delivery gives the old stretch no window', async (t) => {
  const repo = toy(t);
  // An abandoned line under a name, then the name deleted and reused for a delivery elsewhere.
  const old = repo.worktree('toy-old', 'toy/reuse', '2026-01-01T01:00:00Z');
  repo.commitIn(old, '2026-01-01T01:10:00Z', 'abandoned.txt', 'abandoned\n', 'Abandoned work');
  git(old, '2026-01-01T01:20:00Z', 'checkout', '--quiet', '--detach', 'main');
  git(repo.repository, null, 'branch', '-D', '--quiet', 'toy/reuse');
  const fresh = repo.worktree('toy-new', 'toy/reuse', '2026-01-01T02:00:00Z');
  repo.commitIn(fresh, '2026-01-01T02:10:00Z', 'claim.txt', 'claim\n', 'TOY.5 Claim');
  repo.squash('toy/reuse', '2026-01-01T03:00:00Z', 'TOY.5 Reused name (#51)');
  const { merges } = await readDeliveryMerges(repo.repository, {
    main: MAIN,
    idPattern: ID_PATTERN,
  });
  const windows = await readWorkWindows(repo.repository, {
    sessions: [
      { session, worktree: old, since: '2026-01-01T01:00:00Z' },
      { session: sha256('toy-session\nnew'), worktree: fresh, since: '2026-01-01T02:00:00Z' },
    ],
    merges,
    main: MAIN,
    observedAt: '2026-01-02T00:00:00Z',
    stream: 'operational',
  });
  const edges = windows.lines.map((line) => JSON.parse(line) as ObserverEvent);
  // Only the worktree whose HEAD held the merged head gets the delivery's window.
  assert.deepEqual(
    [...new Set(edges.map((edge) => edge.context.session))],
    [sha256('toy-session\nnew')],
  );
  assert.deepEqual(
    edges.map((edge) => edge.context.delivery),
    ['TOY.5'],
  );
});

test('lists with holes are refused wherever a list is read', async (t) => {
  const repo = toy(t);
  const hole = new Array(1);
  assert.throws(
    () => mergedWithRouterApprovalPredicate.judge({ delivery: 'TOY.1', merges: hole } as never, []),
    TypeError,
  );
  for (const changed of [
    { deliveries: [{ delivery: 'TOY.1', merges: hole }] },
    { deliveries: hole },
    { expectedSources: hole },
    { journalLines: hole },
    { attribution: { attributed: hole } },
  ])
    assert.throws(
      () =>
        analyze({
          ...base,
          journalLines: [],
          attribution: { attributed: [] },
          ...changed,
        } as never),
      TypeError,
      Object.keys(changed)[0],
    );
  await assert.rejects(
    readWorkWindows(repo.repository, {
      sessions: hole,
      merges: [],
      main: MAIN,
      observedAt: '2026-01-02T00:00:00Z',
      stream: 'operational',
    }),
    TypeError,
  );
  await assert.rejects(
    readCommitDeliveries(repo.repository, { commits: hole, merges: [], main: MAIN }),
    TypeError,
  );
  await assert.rejects(
    readCommitDeliveries(repo.repository, { commits: [], merges: hole, main: MAIN }),
    TypeError,
  );
});

test("a session with only a window and a gap still marks its delivery's coverage", () => {
  const other = sha256('toy-session\ngap-only');
  const usage = event(
    'usage',
    { provider: 'anthropic', model: 'invented-author', billing: null, tokens: tokens(100, 10) },
    { adapter: 'claude-transcript', at: '2026-01-02T09:00:00Z', context: { ...one, session } },
  );
  const window = (edge: 'start' | 'end', at: string) =>
    event(
      'time_span',
      { span: sha256('toy-window'), edge, phase: 'delivery', activity: 'work', waitReason: null },
      { adapter: 'git-work-window', at, context: { ...one, session: other } },
    );
  const gap = event(
    'gap',
    { dimension: 'usage', reason: 'missing_usage', records: 2 },
    { adapter: 'claude-transcript', context: { session: other } },
  );
  const analysis = analyze({
    ...base,
    expectedSources: ['claude-transcript'],
    journalLines: journal([
      usage,
      window('start', '2026-01-02T08:00:00Z'),
      window('end', '2026-01-02T10:00:00Z'),
      gap,
    ]),
    attribution: { attributed: [] },
  });
  const [delivery] = analysis.deliveries;
  assert.deepEqual(
    [delivery!.coverage.sources, delivery!.coverage.sessionGapEvents, delivery!.coverage.complete],
    [{ 'claude-transcript': true }, { 'usage/missing_usage': 2 }, false],
  );
});

test('a commit binds only to merged heads that descend from it, and to exactly one delivery', async (t) => {
  const repo = toy(t);
  const worktree = repo.worktree('toy-parts', 'toy/parts', '2026-01-01T01:00:00Z');
  repo.commitIn(worktree, '2026-01-01T01:10:00Z', 'claim.txt', 'claim\n', 'Claim both');
  const early = git(worktree, null, 'rev-parse', 'HEAD').trim();
  repo.squash('toy/parts', '2026-01-01T02:00:00Z', 'TOY.1 First part (#61)');
  // The same branch continues after the first merge into a second delivery.
  git(worktree, '2026-01-01T02:10:00Z', 'merge', '--quiet', '--no-edit', 'main');
  repo.commitIn(worktree, '2026-01-01T02:20:00Z', 'second.txt', 'second\n', 'Second part');
  const second = git(worktree, null, 'rev-parse', 'HEAD').trim();
  repo.squash('toy/parts', '2026-01-01T03:00:00Z', 'TOY.2 Second part (#62)');
  // A commit after the last merge descends from no merged head.
  repo.commitIn(worktree, '2026-01-01T03:10:00Z', 'after.txt', 'after\n', 'After the merges');
  const after = git(worktree, null, 'rev-parse', 'HEAD').trim();
  const { merges } = await readDeliveryMerges(repo.repository, {
    main: MAIN,
    idPattern: ID_PATTERN,
  });
  const bound = await readCommitDeliveries(repo.repository, {
    commits: [early, second, after],
    merges,
    main: MAIN,
  });
  // The early commit leads to both deliveries: ambiguous. The second part's head binds to TOY.2.
  // The commit after the merges is contained by the branch, but no merged head descends from it.
  assert.deepEqual([bound.get(early), bound.get(second), bound.get(after)], [null, 'TOY.2', null]);
});

test('only entries known to keep the line extend a stretch: a reset to a spaced revision ends it', () => {
  const [held, later] = ['e', 'f'].map((x) => x.repeat(40));
  const [heldTree, laterTree] = ['5', '6'].map((x) => x.repeat(40));
  const text = [
    `HEAD@{1767241200}\0reset: moving to HEAD@{1 hour ago}\0${later}\0${laterTree}`,
    `HEAD@{1767240600}\0commit (amend): toy\0${held}\0${heldTree}`,
    '',
  ].join('\n');
  // The reset ends the stretch that held the amended commit; the commit after it is a stretch of
  // its own.
  assert.deepEqual(
    stretchesOf(text).map((stretch) => [
      stretch.from,
      stretch.to,
      stretch.held.map((item) => item.commit),
    ]),
    [
      ['2026-01-01T04:10:00.000Z', '2026-01-01T04:20:00.000Z', [held]],
      ['2026-01-01T04:20:00.000Z', null, [later]],
    ],
  );
  // An entry this list does not know ends the stretch too.
  const unknown = [
    `HEAD@{1767241200}\0toy-tool: moved somewhere\0${later}\0${laterTree}`,
    `HEAD@{1767240600}\0commit (merge): toy\0${held}\0${heldTree}`,
    '',
  ].join('\n');
  assert.deepEqual(
    stretchesOf(unknown).map((stretch) => stretch.held.map((item) => item.commit)),
    [[held], [later]],
  );
});

test('a reset away from a delivered head gives the stretch after it no window', async (t) => {
  const repo = toy(t);
  const worktree = repo.worktree('toy-reset', 'toy/reset', '2026-01-01T01:00:00Z');
  repo.commitIn(worktree, '2026-01-01T01:10:00Z', 'claim.txt', 'claim\n', 'TOY.1 Claim');
  repo.squash('toy/reset', '2026-01-01T02:00:00Z', 'TOY.1 Reset (#71)');
  // Back to the start of the main line, then new work that no merge holds.
  git(worktree, '2026-01-01T03:00:00Z', 'reset', '--hard', '--quiet', 'HEAD~1');
  repo.commitIn(worktree, '2026-01-01T03:10:00Z', 'unrelated.txt', 'unrelated\n', 'Unrelated work');
  const { merges } = await readDeliveryMerges(repo.repository, {
    main: MAIN,
    idPattern: ID_PATTERN,
  });
  const windows = await readWorkWindows(repo.repository, {
    sessions: [{ session, worktree, since: '2026-01-01T01:00:00Z' }],
    merges,
    main: MAIN,
    observedAt: '2026-01-02T00:00:00Z',
    stream: 'operational',
  });
  const edges = windows.lines.map(
    (line) => JSON.parse(line) as Extract<ObserverEvent, { kind: 'time_span' }>,
  );
  // The window ends at the reset; nothing after it is TOY.1's.
  assert.deepEqual(
    edges.map((edge) => [edge.payload.edge, edge.occurredAt]),
    [
      ['start', '2026-01-01T01:00:00.000Z'],
      ['end', '2026-01-01T03:00:00.000Z'],
    ],
  );
});

test('a pull ends a stretch, also one whose subject names a rebase checkout', () => {
  const [before, after] = ['a', 'b'].map((x) => x.repeat(40));
  const [beforeTree, afterTree] = ['1', '2'].map((x) => x.repeat(40));
  for (const subject of [
    `pull --rebase (start): checkout ${after}`,
    'pull: Fast-forward',
    'pull --ff-only: Fast-forward',
  ])
    assert.deepEqual(
      stretchesOf(
        [
          `HEAD@{1767241200}\0${subject}\0${after}\0${afterTree}`,
          `HEAD@{1767240600}\0commit: toy\0${before}\0${beforeTree}`,
          '',
        ].join('\n'),
      ).map((stretch) => stretch.held.map((item) => item.commit)),
      [[before], [after]],
      subject,
    );
});
