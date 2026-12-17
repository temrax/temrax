import assert from 'node:assert/strict';
import test from 'node:test';
import schema from '@temrax/schema/observer-report-v4.schema.json' with { type: 'json' };
import { decodeJsonText } from '@temrax/schema/json-text';
import { compileResultSchema } from '../../schema/src/schema.ts';
import { checkCatalog } from '@temrax/pricing';
import {
  readObserverEvent,
  readPrivateJournalEntry,
  readJournalEntryV4,
  readJournalEntryV6,
  type ObserverEvent,
} from '@temrax/schema/observer-event';
import { localEntry } from '../src/destination.ts';
import { activityGap, sessionPlace, deliveryActivity } from '../src/architect-events.ts';
import {
  analyze,
  buildReport,
  filterStored,
  journalLines,
  renderReport,
  reportJson,
  reportVersion2,
  reportVersion3,
  teamFacts,
  type UsageMeasurement,
  type ObservationReport,
} from '../src/index.ts';
import { event, reviewRound, sha256, tokens } from './support/events.ts';

const rates = {
  provider: 'anthropic',
  inputPerMillion: 1,
  outputPerMillion: 1,
  reasoningPerMillion: 1,
  cachedInputPerMillion: 0.1,
  cacheWrite5mPerMillion: 1.25,
  cacheWrite1hPerMillion: 2,
  source: 'https://example.invalid/prices',
  retrievedAt: '2026-01-03',
};
// Only the response at second two uses this independently adjustable price.
const pricesAt = (inputPerMillion: number) =>
  checkCatalog({
    schemaVersion: 1,
    models: {
      'invented-author': rates,
      'invented-alternate': { ...rates, inputPerMillion },
    },
  });
const catalog = pricesAt(1);
const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
const clock = { observedAt: at(900), stream: 'operational' } as const;
const session = sha256('toy-session');
const usage = (second: number, usd: number, id = session, model = 'invented-author') =>
  event(
    'usage',
    {
      provider: 'anthropic',
      model,
      billing: null,
      tokens: tokens(usd * 1000000, 0),
    },
    { adapter: 'claude-transcript', at: at(second), context: { session: id } },
  );
const place = (item: ObserverEvent, primary: boolean | null = true) =>
  sessionPlace(item, primary, clock.observedAt)!;
const first = usage(-1, 0);
const anchor = deliveryActivity(clock, 'contract', sha256('first'), 'A', at(0));
const end = deliveryActivity(clock, 'review', sha256('record-2'), 'A', at(8));
const responses = [
  usage(2, 1, session, 'invented-alternate'),
  usage(5, 2),
  usage(6, 4),
  usage(10, 8),
  usage(12, 16),
];
const sample = [
  first,
  place(first),
  anchor,
  end,
  deliveryActivity(clock, 'confirmation', sha256('second'), 'B', at(4)),
  deliveryActivity(clock, 'submit', sha256('submit'), 'B', at(12)),
  ...responses,
];

const account = 'toy-owner';
function replay(
  events: readonly ObserverEvent[],
  ambiguous: string[] = [],
  owner?: string,
  prices = catalog,
) {
  const { lines: stored, refused } = journalLines(null, events, at(1000), false, owner);
  assert.equal(refused, 0);
  const lines = owner
    ? stored.map((line) => JSON.stringify(localEntry(line, false, owner)))
    : stored;
  const measurements = new Map<string, UsageMeasurement>();
  const analysis = analyze(
    {
      journalLines: lines,
      attribution: { attributed: [], ambiguous },
      deliveries: ['A', 'B'].map((delivery) => ({ delivery, merges: [] })),
      predicate: {
        id: 'toy',
        judge: ({ delivery }) => ({ checked: delivery === 'A', reasons: [] }),
      },
      catalog: prices,
      expectedSources: [],
    },
    measurements,
  );
  const result = buildReport({
    analysis,
    journalLines: lines,
    ...clock,
    otherStreamEntries: 0,
    run: null,
  });
  return { result, stored, lines, measurements };
}
function report(events: readonly ObserverEvent[], ambiguous: string[] = []) {
  return replay(events, ambiguous).result;
}

// Hand ledger in whole dollars. No pricing, duration or attribution helper enters this check.
const canary = 'invented prompt text';
function ledger(result: ObservationReport, stored: readonly string[]) {
  const [a, b] = result.deliveries;
  assert.deepEqual([a?.delivery, b?.delivery], ['A', 'B']);
  const outside = result.figures.unattributed;
  assert.deepEqual(
    [Number(a!.cost.maxUsd), Number(b!.cost.maxUsd), Number(outside.maxUsd)],
    [3, 12, 16],
  );
  assert.deepEqual(
    [Number(a!.costByPart.architect?.maxUsd), Number(b!.costByPart.architect?.maxUsd)],
    [3, 12],
  );
  assert.deepEqual([a!.costShares.architect, b!.costShares.architect], [1000000, 1000000]);
  assert.equal(Number(result.figures.fullCostPerSuccessfulDelivery.perDelivery!.maxUsd), 15);
  assert.equal(result.gaps.find((gap) => gap.id === 'unattributed_usage')?.records, 2);
  assert.equal(JSON.stringify(result).includes(canary), false);
  for (const line of stored) assert.equal(line.includes(canary), false);
}

test('half-open split at second six, stable on replay and independent of collection order', () => {
  const local = replay(sample);
  const { result, stored } = local;
  ledger(result, stored);
  const repeated = replay([...sample, ...sample].reverse());
  ledger(repeated.result, repeated.stored);
  assert.match(renderReport(result), /Architect . Worker . Review/u);
  const doubled = structuredClone(result);
  Object.assign(doubled.deliveries[0]!.cost, { maxUsd: '7.000000000' });
  const spread = structuredClone(result);
  Object.assign(spread.figures.unattributed, { maxUsd: '0.000000000' });
  Object.assign(spread.deliveries[1]!.cost, { maxUsd: '28.000000000' });
  for (const mutant of [doubled, spread])
    assert.throws(() => ledger(mutant, stored), assert.AssertionError);
  const wrapped = replay(sample, [], account);
  ledger(wrapped.result, wrapped.stored);
  for (const original of [local, wrapped]) {
    const copy = original.stored.slice();
    const index = copy.findIndex((line) => line.includes(anchor.eventId));
    const entry = JSON.parse(copy[index]!);
    const point = entry.event.observation ?? entry.event;
    point.payload.prompt = canary;
    copy[index] = JSON.stringify(entry);
    assert.throws(() => ledger(original.result, copy), assert.AssertionError);
    ledger(original.result, original.stored);
  }
});

test('a private placement conflict and the resulting missing visit disclose no team fact on replay', () => {
  const ordinary = event('gap', { dimension: 'attribution', reason: 'missing_source', records: 1 });
  const visible = [first, ...responses, ordinary];
  const placement = place(first);
  const conflict = activityGap(placement, placement.eventId, 'missing_source');
  const confirmation = deliveryActivity(clock, 'confirmation', sha256('confirmed'), 'A', at(4));
  const privateEvents = [placement, conflict, confirmation, end];
  const project = (events: readonly ObserverEvent[]) => {
    const { result, lines, measurements } = replay(events, [], account);
    return { result, facts: teamFacts(account, clock.stream, lines, measurements) };
  };
  const expected = project(visible).facts;
  assert.equal(expected.filter((fact) => fact.kind === 'usage').length, 6);
  assert.deepEqual(
    expected.filter((fact) => fact.kind === 'gap').map((fact) => fact.payload),
    [ordinary.payload],
  );
  const entries = [...visible, ...privateEvents];
  for (const events of [entries, [...entries, ...entries]]) {
    const { result, facts } = project(events);
    assert.equal(
      result.gaps.find(
        (gap) => gap.adapter === 'architect-window' && gap.key === 'attribution/missing_source',
      )?.records,
      2,
    );
    assert.deepEqual(facts, expected);
  }
  // A disagreement under the same private ID must not change even the generic refusal count.
  assert.deepEqual(project([...entries, place(first, false)]).facts, expected);
  const bound = project([...visible, placement, confirmation, end]).facts;
  assert.ok(
    bound.some(
      (fact) =>
        fact.kind === 'usage' && fact.context.delivery !== null && fact.context.role !== null,
    ),
  );
});

test('a matching write resolves only its own provisional gap, never an unrelated one', () => {
  const base = [first, place(first), anchor, ...responses];
  const untimed = deliveryActivity(clock, 'review', sha256('record-2'), 'A', undefined);
  const unbound = deliveryActivity(clock, 'submit', sha256('submit'), undefined, at(12));
  for (const [missing, key] of [
    [untimed, 'time/missing_time'],
    [unbound, 'attribution/missing_source'],
  ] as const) {
    const result = report([...base, missing]);
    assert.ok(result.gaps.some((gap) => gap.key === key));
    assert.equal(result.figures.unattributed.maxUsd, '31.000000000');
  }
  const fixed = report([...base, untimed, unbound, end]);
  assert.equal(fixed.deliveries[0]!.cost.maxUsd, '7.000000000');
  assert.ok(fixed.gaps.some((gap) => gap.key === 'attribution/missing_source'));
  assert.ok(!fixed.gaps.some((gap) => gap.key === 'time/missing_time'));
});

test('ambiguous, mismatched and unknown visits never grant attribution', () => {
  const other = usage(-1, 0, sha256('other'));
  const also = [other, place(other), usage(14, 0, sha256('other'))];
  for (const facts of [
    [place(first), ...also],
    [place(first, false)],
    [place(first, null)],
    [{ ...place(first), occurredAt: at(4) }],
  ]) {
    assert.equal(
      report([first, ...facts, anchor, end, ...responses]).figures.unattributed.maxUsd,
      '31.000000000',
    );
  }
  assert.equal(
    report([first, place(first), { ...anchor, stream: 'evaluation' }, end, ...responses]).figures
      .unattributed.maxUsd,
    '31.000000000',
  );
  const proved = [first, place(first), anchor, end, ...responses];
  assert.equal(report(proved, [responses[0]!.eventId]).deliveries[0]!.cost.maxUsd, '6.000000000');
  assert.equal(
    report([...proved, place(responses[1]!, null)]).figures.unattributed.maxUsd,
    '31.000000000',
  );
});

test('a worker turn can delimit, but cannot establish, an architect visit', () => {
  const run = sha256('worker');
  const edges = (['start', 'end'] as const).map((edge) =>
    event(
      'time_span',
      { span: run, edge, activity: 'work', waitReason: null, phase: 'turn' },
      {
        adapter: 'router-work-result',
        at: at(edge === 'start' ? 3 : 8),
        context: { delivery: 'A', run },
      },
    ),
  );
  const base = [first, place(first), ...edges, ...responses];
  assert.equal(report(base).figures.unattributed.maxUsd, '31.000000000');
  const bound = { ...responses[0]!, context: { session, delivery: 'B', role: 'author' } };
  const result = report([...base.filter((item) => item !== responses[0]), anchor, bound]);
  assert.equal(result.deliveries[0]!.costByPart.architect?.maxUsd, '6.000000000');
  assert.equal(result.deliveries[1]!.costByPart.worker?.maxUsd, '1.000000000');
  assert.equal(result.deliveries[1]!.costShares.architect, null);
});

test('only closed primary turns supply time and no gap between turns is bridged', () => {
  const turn = (second: number, edge: 'start' | 'end') =>
    readObserverEvent(
      JSON.stringify({
        ...clock,
        schemaVersion: 3,
        kind: 'time_span',
        eventId: sha256(String(second)),
        occurredAt: at(second),
        source: {
          adapter: 'claude-hook',
          adapterVersion: 1,
          formatVersion: '2',
          clientVersion: null,
        },
        context: { client: 'claude-code', session, worktree: sha256('folder') },
        payload: { span: sha256('turn'), edge, activity: 'work', waitReason: null, phase: 'turn' },
      }),
    );
  const open = turn(-1, 'start'),
    close = turn(3, 'end');
  const next = turn(7, 'start'),
    last = turn(11, 'end');
  const base = [open, place(open), anchor, ...responses, end, next, place(next), last, place(last)];
  for (const missing of [[], [close, place(close, false)], [close, place(close, null)]])
    assert.equal(report([...base, ...missing]).figures.unattributed.maxUsd, '31.000000000');
  assert.equal(report([...base, close, place(close)]).deliveries[0]!.cost.maxUsd, '9.000000000');
});

test('closed point and private schemas preserve the mixed hash chain and reject additional content', () => {
  const { lines, refused } = journalLines(
    null,
    [first, anchor, place(first), first],
    at(100),
    false,
    'toy-owner',
  );
  assert.equal(refused, 0);
  assert.deepEqual(
    lines.map((line) => readPrivateJournalEntry(line).schemaVersion),
    [4, 6, 6, 4],
  );
  for (let i = 1; i < lines.length; i++)
    assert.equal(readPrivateJournalEntry(lines[i]!).previous, sha256(lines[i - 1]!));
  assert.throws(() => readJournalEntryV4(lines[1]!));
  assert.throws(() => readJournalEntryV6(lines[0]!));
  assert.throws(() => localEntry(lines[1]!, false, 'another-owner'));
  assert.equal(localEntry(lines[1]!, false, 'toy-owner').schemaVersion, 5);
  const entry = readJournalEntryV6(lines[1]!);
  for (const observation of [
    first,
    { ...anchor, occurredAt: null },
    { ...anchor, occurredAt: '2026-02-30T00:00:00Z' },
    { ...anchor, payload: { ...anchor.payload, prompt: canary } },
    { ...anchor, context: { delivery: 'A', path: 'toy' } },
  ]) {
    assert.throws(() =>
      readPrivateJournalEntry(JSON.stringify({ ...entry, event: { ...entry.event, observation } })),
    );
  }
  for (const field of ['note', 'prompt']) {
    const candidate = { ...anchor, payload: { ...anchor.payload, [field]: canary } };
    assert.equal(
      filterStored(candidate as ObserverEvent, { freeText: false, paths: 'pseudonymize' }).status,
      'refused',
    );
  }
});

// A single private stream carries the first-write points and the independent
// review, slot, queue and workflow clocks. Only the responses carry charges.
function clocks() {
  function pair(
    adapter: string,
    phase: string,
    span: string,
    from: number,
    until: number,
    run?: string,
  ) {
    const reason =
      phase === 'review_wait' ? 'slot' : phase === 'queue' || phase === 'ci' ? 'ci' : null;
    return (['start', 'end'] as const).map((edge) =>
      event(
        'time_span',
        {
          span,
          phase,
          edge,
          ...(reason
            ? { activity: 'wait' as const, waitReason: reason }
            : { activity: 'work' as const, waitReason: null }),
        },
        {
          adapter,
          context: { delivery: 'A', ...(run ? { run } : {}) },
          at: at(edge === 'start' ? from : until),
        },
      ),
    );
  }
  const rounds = [
    [-72, -69, -29],
    [-19, -17, 8],
  ] as const;
  return [
    ...rounds.flatMap(([slot, start, finish], i) => {
      const run = sha256('result-' + (i + 1));
      return [
        ...reviewRound(i + 1, 'A', clock.observedAt, 'a'.repeat(40), 'b'.repeat(40)),
        ...pair(
          'review-timing',
          'review_wait',
          '1-' + sha256('slot' + i).slice(0, 60),
          slot,
          start,
          run,
        ),
        ...pair(
          'review-timing',
          'review',
          '1-' + sha256('job' + i).slice(0, 60),
          start,
          finish,
          run,
        ),
      ];
    }),
    ...pair('github-pull', 'queue', 'pr-7-queue-1-drop', 20, 140),
    ...pair('github-pull', 'queue', 'pr-7-queue-2-merge', 160, 760),
    ...pair('github-pull', 'ci', 'required', 160, 460),
    ...pair('github-pull', 'ci', 'other', 220, 640),
    ...pair('group-timing', 'gate', sha256('required'), 160, 460, sha256('required')),
    ...pair('group-timing', 'group_ci', sha256('other'), 220, 640, sha256('other')),
  ];
}

test('one report keeps role prices and measured clocks independent across replay and projection', () => {
  const events = [...sample, ...clocks()];
  const matches = compileResultSchema(schema);
  const valid = (value: unknown) =>
    matches(decodeJsonText(JSON.stringify(value), 1000000, (code) => new Error(code)));
  const { result, stored } = replay(events);
  ledger(result, stored);
  const repeated = replay([...events, ...events].reverse());
  ledger(repeated.result, repeated.stored);
  assert.deepEqual(repeated.result.timing, result.timing);
  const amounts = (report: ObservationReport) =>
    report.deliveries.map(({ costByPart, costShares }) => ({ costByPart, costShares }));
  assert.deepEqual(amounts(repeated.result), amounts(result));
  const json = JSON.parse(reportJson(result));
  assert.ok(valid(json));
  assert.equal(json.format, 'temrax-observation-report/4');
  const a = result.deliveries[0]!;
  assert.equal(a.process.ciSeconds, 480);
  assert.equal(a.time.waitSecondsByReason.ci, 720);
  assert.deepEqual(
    [
      a.costByPart.worker?.maxUsd,
      a.costByPart.review?.maxUsd,
      a.costShares.worker,
      a.costShares.review,
    ],
    [null, null, null, null],
  );
  const row = result.timing.deliveries[0]!;
  assert.equal(row.delivery, 'A');
  for (const { review, review_wait, queue, gate, group_ci } of [row.phases, result.timing.totals])
    assert.deepEqual(
      [review.seconds, review_wait.seconds, queue.seconds, gate.seconds, group_ci.seconds],
      [65, 5, 720, 300, 420],
    );
  assert.deepEqual(
    row.intervals.filter((i) => i.phase === 'queue').map((i) => i.outcome),
    ['drop', 'merge'],
  );
  const markdown = renderReport(result);
  assert.match(markdown, /Architect . Worker . Review/u);
  assert.match(markdown, /3\.00 USD .*100\.0 %/u);
  assert.match(markdown, /Review and queue time/u);
  assert.match(markdown, /65 s .*5 s .*720 s .*300 s .*420 s/u);
  for (const legacy of [reportVersion3(result), reportVersion2(result)]) {
    assert.ok(!('timing' in legacy));
    assert.ok(!legacy.gaps.some((g) => g.id === 'unattributed_usage'));
    assert.equal(
      'process' in legacy.deliveries[0]!,
      legacy.format === 'temrax-observation-report/3',
    );
    for (const part of [legacy.deliveries[0]!.costByPart, legacy.deliveries[0]!.costShares])
      assert.deepEqual(Object.keys(part).sort(), ['gate', 'qa', 'review', 'verification']);
    assert.doesNotMatch(renderReport(legacy), /Cost and share by role|Review and queue time/u);
  }
  delete json.deliveries[0].costShares.worker;
  assert.ok(!valid(json));
  const longer = report(
    events.map((item) =>
      item.kind === 'time_span' &&
      item.payload.phase === 'review' &&
      item.context.run === sha256('result-2') &&
      item.payload.edge === 'end'
        ? { ...item, occurredAt: at(9) }
        : item,
    ),
  );
  assert.equal(longer.timing.totals.review.seconds, 66);
  assert.deepEqual(amounts(longer), amounts(result));
  assert.deepEqual(longer.figures, result.figures);
  const changedPrice = pricesAt(2);
  const repriced = replay(events, [], undefined, changedPrice).result;
  assert.equal(repriced.deliveries[0]!.costByPart.architect?.maxUsd, '4.000000000');
  assert.deepEqual(repriced.deliveries[1]!.cost, result.deliveries[1]!.cost);
  assert.deepEqual(repriced.figures.unattributed, result.figures.unattributed);
  assert.deepEqual(repriced.timing, result.timing);
  assert.deepEqual(
    repriced.deliveries.map((d) => [d.time, d.coverage]),
    result.deliveries.map((d) => [d.time, d.coverage]),
  );
});

test('a single-user opening needs one visit and a complete timeline of the exact landing', () => {
  const delivery = 'A';
  const commit = 'a'.repeat(40);
  const merge = { delivery, commit, tree: 'b'.repeat(40), mergedAt: at(3), pullRequest: 41 };
  const digest = sha256('41\n' + commit);
  const adapter = 'github-pull';
  const source = (kind: string, place: string, second: number) => ({
    adapter,
    context: { delivery },
    at: at(second),
    eventId: sha256([adapter, digest, kind, place].join('\n')),
  });
  const span = 'pr-41-opened';
  const edge = (edge: 'start' | 'end', second: number) =>
    event(
      'time_span',
      { span, edge, phase: 'opened_to_merge', activity: 'work', waitReason: null },
      source('time_span', span + '-' + edge, second),
    );
  const landing = event('merge', { delivery, commit }, source('merge', 'landing', 10));
  const observed = [first, place(first), ...responses, landing, edge('start', 0)];
  const complete = [...observed, edge('end', 10)];
  const bill = (items: ObserverEvent[], singleUser = true, record = merge) => {
    const { lines, refused } = journalLines(null, items, at(1000), false);
    assert.equal(refused, 0);
    return (
      analyze({
        journalLines: lines,
        singleUser,
        attribution: { attributed: [], ambiguous: [] },
        deliveries: [{ delivery, merges: [record] }],
        predicate: { id: 'toy', judge: () => ({ checked: true, reasons: [] }) },
        catalog,
        expectedSources: [],
      }).deliveries[0]!.costByPart.architect?.maxNano ?? null
    );
  };
  // The end is exclusive and the committer timestamp is not the platform merge.
  assert.equal(bill(complete), 7_000_000_000n);
  assert.equal(bill(complete, false), null);
  assert.equal(bill(complete, true, { ...merge, commit: 'c'.repeat(40) }), null);
  assert.equal(bill(complete, true, { ...merge, pullRequest: 42 }), null);
  assert.equal(bill(observed), null);
  assert.equal(bill([...observed, edge('end', 11)]), null);
  assert.equal(bill(complete.filter((e) => e !== complete[1])), null);
  const other = usage(-2, 0, sha256('other'));
  assert.equal(bill([...complete, other, place(other), usage(3, 0, sha256('other'))]), null);
});
