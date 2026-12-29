// The observation report from a recorded, visibly invented journal (REQ-OBS-003, REQ-OBS-011):
// every amount with its coverage and gaps, an unknown never zero; the SPEC part from a
// pre-calculated journal (REQ-SPEC-013); evaluation entries absent from the operational report
// (REQ-OBS-012); and the report written only below the observation namespace. Every amount below
// is calculated by hand from the invented rates.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkCatalog } from '@temrax/pricing';
import { parseJournalEntry, type ObserverEvent } from '@temrax/schema/observer-event';
import {
  analyze,
  buildReport,
  mergedWithRouterApprovalPredicate,
  ObservationPathError,
  renderReport,
  selectStream,
  writeReport,
  type DeliveryFacts,
  type ObservationReport,
} from '../src/index.ts';
import { event, journal, routerResult, sha256, tokens } from './support/events.ts';

// The same invented rates as the analysis tests, in USD per million tokens.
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

const recorded = readFileSync(new URL('fixtures/recorded-journal.jsonl', import.meta.url), 'utf8')
  .split('\n')
  .filter((line) => line !== '');
const merge = (delivery: string, digit: string, pullRequest: number) => ({
  delivery,
  commit: digit.repeat(40),
  tree: digit.repeat(40),
  mergedAt: '2026-01-02T10:00:00.000Z',
  pullRequest,
});
const deliveries: DeliveryFacts[] = [
  { delivery: 'TOY.1', merges: [merge('TOY.1', 'a', 11)] },
  { delivery: 'TOY.3', merges: [merge('TOY.3', 'c', 13)] },
];

function reportOf(lines: readonly string[], stream: 'operational' | 'evaluation' = 'operational') {
  const selected = selectStream(lines, stream);
  const analysis = analyze({
    journalLines: selected.lines,
    attribution: { attributed: [] },
    deliveries,
    predicate: mergedWithRouterApprovalPredicate,
    catalog,
    expectedSources: ['claude-transcript', 'router-result'],
  });
  return buildReport({
    analysis,
    journalLines: selected.lines,
    stream,
    otherStreamEntries: selected.otherStream,
    observedAt: '2026-02-01T00:00:02.000Z',
    run: null,
  });
}

test('the recorded journal is a valid chain of invented events', () => {
  assert.equal(recorded.length, 24);
  for (const [sequence, line] of recorded.entries())
    assert.equal(parseJournalEntry(line).sequence, sequence);
  assert.doesNotMatch(recorded.join('\n'), /[A-Za-z]:\\|\/home\/|\/Users\//u);
});

test('a report from the recorded journal: figures with coverage and gaps, deliveries by fixed id', () => {
  const report = reportOf(recorded);
  assert.equal(report.format, 'temrax-observation-report/4');
  assert.deepEqual(report.journal, {
    lines: 24,
    refusedLines: 0,
    duplicateEvents: 0,
    conflictingEventIds: 0,
    otherStreamEntries: 0,
  });
  // TOY.1: 1,000,000 input × 3 + 100,000 output × 15 = 4.5 USD exact; the router attempt without a
  // recorded amount is bounded by its usage: 100,000 input at the highest input rate (a 12-hour
  // write, 5) = 0.5 and 10,000 output × 10 = 0.1, so 0.6 upper. Together ≤ 5.1 USD.
  const figures = report.figures;
  assert.deepEqual(figures.costPerCheckedDelivery.perDelivery, {
    minUsd: null,
    maxUsd: '5.100000000',
  });
  assert.equal(figures.costPerCheckedDelivery.deliveries, 1);
  // The checked delivery has two gap events of its own, so the figure is partial, not known.
  assert.equal(figures.costPerCheckedDelivery.state, 'partial');
  assert.deepEqual(figures.costPerCheckedDelivery.coverage, {
    complete: 0,
    incomplete: 1,
    costUnknown: 0,
    gapEvents: { 'usage/missing_usage': 2, 'cost/missing_cost': 1 },
  });
  // Full cost: TOY.1 5.1 + TOY.2 (10,000 × 3 + 1,000 × 15 = 0.045) over one checked delivery.
  assert.deepEqual(figures.fullCostPerSuccessfulDelivery.perDelivery, {
    minUsd: null,
    maxUsd: '5.145000000',
  });
  assert.equal(figures.fullCostPerSuccessfulDelivery.coverage.incomplete, 3);
  // Unattributed: 200,000 × 3 = 0.6 and the cut's response 100,000 × 3 + 10,000 × 15 = 0.45,
  // with the response of the unlisted model as a gap beside it, never as zero.
  assert.equal(figures.unattributed.minUsd, '1.050000000');
  assert.equal(figures.unattributed.maxUsd, '1.050000000');
  assert.equal(figures.unattributed.state, 'partial');
  assert.deepEqual(figures.unattributed.gaps, { model_not_in_catalog: 1 });

  const [one, three, two] = report.deliveries;
  assert.deepEqual(
    [one!.delivery, one!.state, one!.reasons, one!.origin],
    ['TOY.1', 'checked', [], { link: 'cut', cut: 'CUT-TOY-1' }],
  );
  assert.equal(one!.cost.maxUsd, '5.100000000');
  // Review 0.6 of 5.1 upper: 117,647 parts per million.
  assert.equal(one!.costShares.review, 117_647);
  assert.equal(one!.time.secondsByPhase['delivery'], 7200);
  assert.equal(one!.time.timeShares.review, null);
  assert.deepEqual(one!.interventions, { state: 'recorded', byClass: { approval: 1 } });
  assert.deepEqual(one!.coverage.sources, { 'claude-transcript': true, 'router-result': true });
  assert.equal(one!.coverage.complete, false);
  // TOY.3 is merged and nothing is recorded: every value unknown, none zero.
  assert.deepEqual(
    [three!.delivery, three!.state, three!.reasons, three!.origin.link],
    ['TOY.3', 'not_checked', ['pinned_approval_missing'], 'unknown'],
  );
  assert.deepEqual(
    [three!.cost.state, three!.cost.minUsd, three!.cost.maxUsd, three!.cost.valued],
    ['unknown', null, null, 0],
  );
  assert.deepEqual(three!.interventions, { state: 'unknown' });
  assert.deepEqual(
    [two!.delivery, two!.reasons, two!.origin.link, two!.cost.minUsd, two!.cost.maxUsd],
    ['TOY.2', ['merge_unknown'], 'no_spec', '0.045000000', '0.045000000'],
  );
});

test('named gaps: the probe gate, an unlisted model, unrecorded time, cost and interventions', () => {
  const ids = reportOf(recorded).gaps.map((gap) =>
    [gap.id, gap.adapter ?? null, gap.key ?? null, gap.records].join(' '),
  );
  for (const expected of [
    'source_gap claude-transcript usage/missing_usage 2',
    'probe_gate_cost router-probe-gate cost/missing_cost 1',
    'valuation_gap  model_not_in_catalog 1',
    'model_not_in_catalog  invented-unpriced 1',
    'time_not_recorded  review 3',
    'time_not_recorded  verification 3',
    'cost_not_recorded  gate 3',
    'interventions_not_recorded   2',
    'origin_unknown   1',
  ])
    assert.ok(ids.includes(expected), `${expected} in ${ids.join('; ')}`);
});

test('the SPEC run of the pre-calculated journal: runs, role time and usage once per cut, origin and classes', () => {
  const report = reportOf(recorded);
  assert.deepEqual(report.spec.origins, { cut: 1, no_spec: 1, unknown: 1, conflicting: 0 });
  assert.equal(report.spec.cuts.length, 1);
  const [cut] = report.spec.cuts;
  assert.equal(cut!.cut, 'CUT-TOY-1');
  // 07:00 to 07:30.
  assert.deepEqual(cut!.runs, {
    closed: 1,
    open: 0,
    untimedEdges: 0,
    unpairedEdges: 0,
    seconds: 1800,
  });
  assert.deepEqual(cut!.secondsByRole, { author: 1200, reviewer: 600 });
  assert.equal(cut!.secondsWithoutRole, 0);
  // 100,000 × 3 + 10,000 × 15 = 0.45 USD, once.
  assert.deepEqual(
    [cut!.usage.minUsd, cut!.usage.maxUsd, cut!.usage.valued],
    ['0.450000000', '0.450000000', 1],
  );
  assert.deepEqual(cut!.amendments, {
    amendment: { avoidable: 2, unavoidable: 1, unknown: 0 },
    late_question: { avoidable: 0, unavoidable: 0, unknown: 1 },
  });
  assert.deepEqual(cut!.deliveries, ['TOY.1']);
  assert.deepEqual(cut!.coverage, {
    gapEvents: {},
    openSpans: 0,
    untimedSpanEdges: 0,
    unpairedSpanEdges: 0,
    complete: true,
  });
});

test('missing SPEC information is unknown, disagreement is conflicting, never no SPEC', () => {
  const lines = journal([
    event(
      'delivery_cut',
      { delivery: 'TOY.1', link: 'cut', cut: 'CUT-TOY-1' },
      { adapter: 'toy-spec' },
    ),
    event(
      'delivery_cut',
      { delivery: 'TOY.1', link: 'no_spec', cut: null },
      { adapter: 'toy-spec' },
    ),
    event(
      'spec_run',
      { cut: 'CUT-TOY-2', edge: 'start' },
      { adapter: 'toy-spec', at: '2026-01-02T07:00:00Z' },
    ),
    event('spec_run', { cut: 'CUT-TOY-2', edge: 'end' }, { adapter: 'toy-spec' }),
  ]);
  const report = reportOf(lines);
  assert.deepEqual(
    report.deliveries.map((item) => [item.delivery, item.origin.link]),
    [
      ['TOY.1', 'conflicting'],
      ['TOY.3', 'unknown'],
    ],
  );
  const cut = report.spec.cuts.find((item) => item.cut === 'CUT-TOY-2')!;
  assert.deepEqual(cut.runs, { closed: 0, open: 1, untimedEdges: 1, unpairedEdges: 0, seconds: 0 });
  assert.equal(cut.coverage.complete, false);
  assert.equal(cut.usage.state, 'unknown');
});

test('operation coverage follows the cut link, but never a sibling, a conflict or a gap', () => {
  const adapter = 'observe-emit';
  const cut = 'plan';
  const link = (delivery: string) =>
    event('delivery_cut', { delivery, cut, link: 'cut' }, { adapter, context: { delivery, cut } });
  const start = event('spec_run', { cut, edge: 'start' }, { adapter, context: { cut } });
  const change = event(
    'amendment',
    { cut, subject: 'amendment', class: 'unavoidable' },
    { adapter, context: { delivery: 'TOY.1', cut } },
  );
  const events = [link('TOY.1'), link('TOY.3'), start, change];
  const coverage = (items: readonly ObserverEvent[]) =>
    reportOf(journal(items)).deliveries.map((item) => item.coverage.operations);
  assert.deepEqual(coverage(events), [
    ['amendment', 'delivery_cut', 'spec_run.start'],
    ['delivery_cut', 'spec_run.start'],
  ]);
  const conflicting = event(
    'delivery_cut',
    { delivery: 'TOY.3', link: 'no_spec', cut: null },
    { adapter, context: { delivery: 'TOY.3' } },
  );
  const gap = event(
    'gap',
    { dimension: 'source', reason: 'invalid_record', records: 1 },
    { adapter, context: { delivery: 'TOY.3' } },
  );
  assert.deepEqual(coverage([...events, conflicting, gap])[1], ['delivery_cut']);
  const other = { ...change, payload: { ...change.payload, class: 'unknown' as const } };
  assert.deepEqual(coverage([...events, other])[0], ['delivery_cut', 'spec_run.start']);
});

test('parallel operations on the same span name keep their own role times and the report remains readable', () => {
  const delivery = 'TOY.1';
  const cut = 'plan';
  const edge = (role: string, edge: 'start' | 'end', at: string) =>
    event(
      'time_span',
      { span: 'one', edge, phase: 'review', activity: 'work', waitReason: null },
      { adapter: 'observe-emit', context: { delivery, cut, role }, at },
    );
  const start = '2030-03-02T08:00:00Z';
  const end = '2030-03-02T08:01:00Z';
  const work = (edge: 'start' | 'end', at: string) =>
    event(
      'time_span',
      { span: 'one', edge, phase: 'delivery', activity: 'work', waitReason: null },
      { context: { delivery }, at },
    );
  const report = reportOf(
    journal([
      work('start', start),
      edge('author', 'start', start),
      edge('reviewer', 'start', start),
      edge('reviewer', 'end', '2030-03-02T08:00:45Z'),
      edge('author', 'end', end),
      work('end', end),
    ]),
  );
  assert.deepEqual(report.spec.cuts[0]!.secondsByRole, { author: 60, reviewer: 45 });
  const { time } = report.deliveries[0]!;
  assert.deepEqual(time.secondsByPhase, { delivery: 60, review: 105 });
  assert.equal(time.timeShares.review, null);
});

test('intervention totals outside the exact count range are unknown and disclosed', () => {
  const intervention = (count: number) =>
    event(
      'intervention',
      { class: 'stop', count },
      { adapter: 'observe-emit', context: { delivery: 'TOY.1' } },
    );
  const high = intervention(Number.MAX_SAFE_INTEGER);
  const count = reportOf(journal([high])).deliveries[0]!.interventions;
  assert.deepEqual(count, { state: 'recorded', byClass: { stop: Number.MAX_SAFE_INTEGER } });
  const report = reportOf(journal([high, intervention(1)]));
  assert.deepEqual(report.deliveries[0]!.interventions, { state: 'unknown' });
  assert.ok(
    report.gaps.some((gap) => gap.id === 'interventions_not_recorded' && gap.records === 2),
  );
});

test('evaluation entries are absent from the operational report and counted, and the reverse', () => {
  const evaluation = (line: string) => {
    const entry = JSON.parse(line);
    entry.event.stream = 'evaluation';
    entry.event.eventId = sha256(`evaluation-${entry.event.eventId}`);
    return entry.event;
  };
  const extra = [
    event(
      'usage',
      {
        provider: 'anthropic',
        model: 'invented-author',
        billing: null,
        tokens: tokens(7_000_000, 0),
      },
      {
        adapter: 'claude-transcript',
        at: '2026-01-05T00:00:00Z',
        context: { delivery: 'TOY.9' },
        eventId: sha256('report-test-evaluation-usage'),
      },
    ),
  ].map((item) => evaluation(JSON.stringify({ event: item })));
  const mixed = journal([...recorded.map((line) => parseJournalEntry(line).event), ...extra]);
  const operational = reportOf(mixed, 'operational');
  assert.equal(operational.journal.otherStreamEntries, 1);
  assert.equal(operational.journal.lines, 24);
  assert.ok(!operational.deliveries.some((item) => item.delivery === 'TOY.9'));
  assert.deepEqual(operational.figures, reportOf(recorded).figures);
  assert.ok(operational.gaps.some((gap) => gap.id === 'other_stream_entries' && gap.records === 1));
  assert.doesNotMatch(renderReport(operational), /TOY\.9/u);
  const evaluated = reportOf(mixed, 'evaluation');
  assert.equal(evaluated.journal.otherStreamEntries, 24);
  assert.deepEqual(
    evaluated.deliveries.map((item) => item.delivery),
    ['TOY.1', 'TOY.3', 'TOY.9'],
  );
});

test('a journal without usage shows unknown, never zero, in JSON and in Markdown', () => {
  const report = reportOf([]);
  assert.equal(report.figures.costPerCheckedDelivery.state, 'unknown');
  assert.equal(report.figures.costPerCheckedDelivery.perDelivery, null);
  assert.deepEqual(
    [report.figures.unattributed.state, report.figures.unattributed.maxUsd],
    ['unknown', null],
  );
  const text = renderReport(report);
  assert.match(text, /`cost_per_checked_delivery`: `unknown` per delivery over 0 · `unknown`/u);
  assert.doesNotMatch(text, /\b0\.00\b|\b0 USD/u);
});

test('the report names runs by digest and holds no session pseudonym, run id or note', () => {
  // A run id of the client-identifier form, built at run time.
  const run = ['0f0e0d0c', '0b0a', '4908', '8706', '050403020100'].join('-');
  const session = sha256('toy-session\nauthor');
  const lines = journal([
    ...recorded.map((line) => parseJournalEntry(line).event),
    event(
      'usage',
      { provider: 'anthropic', model: 'invented-author', billing: null, tokens: tokens(1, 1) },
      {
        adapter: 'claude-transcript',
        at: '2026-01-02T09:10:00Z',
        context: { delivery: 'TOY.1', run, session },
        eventId: sha256('report-test-run-canary'),
      },
    ),
  ]);
  const report = reportOf(lines);
  const text = `${renderReport(report)}\n${JSON.stringify(report)}`;
  assert.ok(!text.includes(session));
  assert.ok(!text.includes(run));
  const runs = report.deliveries[0]!.coverage.runs;
  assert.equal(runs.length, 1);
  assert.match(runs[0]!.run, /^run-[0-9a-f]{12}$/u);
});

function rootOf(t: { after(fn: () => void): void }) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-report-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('the report is written as two new files below the stream, and nowhere else', (t) => {
  const root = rootOf(t);
  const report: ObservationReport = reportOf(recorded);
  const settings = { namespace: 'observation' };
  const written = writeReport(root, settings, report);
  assert.deepEqual(written, {
    markdown: '.temrax/observation/operational/reports/20260201T000002000Z.md',
    json: '.temrax/observation/operational/reports/20260201T000002000Z.json',
  });
  assert.equal(readFileSync(join(root, written.markdown), 'utf8'), renderReport(report));
  assert.deepEqual(
    JSON.parse(readFileSync(join(root, written.json), 'utf8')),
    JSON.parse(JSON.stringify(report)),
  );
  assert.deepEqual(readdirSync(root), ['.temrax']);
  assert.equal(readFileSync(join(root, '.temrax', 'observation', '.gitignore'), 'utf8'), '*\n');
  // A second report of the same time never replaces the first.
  assert.throws(() => writeReport(root, settings, report), { code: 'EEXIST' });
});

test('a link inside the namespace stops the write before any file', (t) => {
  const root = rootOf(t);
  const elsewhere = join(root, 'elsewhere');
  mkdirSync(elsewhere);
  mkdirSync(join(root, '.temrax', 'observation', 'operational'), { recursive: true });
  symlinkSync(
    elsewhere,
    join(root, '.temrax', 'observation', 'operational', 'reports'),
    'junction',
  );
  assert.throws(
    () => writeReport(root, { namespace: 'observation' }, reportOf(recorded)),
    ObservationPathError,
  );
  assert.deepEqual(readdirSync(elsewhere), []);
  assert.equal(existsSync(join(elsewhere, '20260201T000002000Z.md')), false);
});

test('only a missing cost of the probe-gate adapter is the probe gate gap; its other gaps are source gaps', () => {
  const lines = journal([
    event(
      'gap',
      { dimension: 'cost', reason: 'missing_cost', records: 2 },
      { adapter: 'router-probe-gate', eventId: sha256('report-test-probe-cost') },
    ),
    event(
      'gap',
      { dimension: 'source', reason: 'invalid_record', records: 1 },
      { adapter: 'router-probe-gate', eventId: sha256('report-test-probe-invalid') },
    ),
  ]);
  assert.deepEqual(
    reportOf(lines).gaps.filter((gap) => gap.adapter === 'router-probe-gate'),
    [
      { id: 'probe_gate_cost', adapter: 'router-probe-gate', key: 'cost/missing_cost', records: 2 },
      { id: 'source_gap', adapter: 'router-probe-gate', key: 'source/invalid_record', records: 1 },
    ],
  );
});

test('a cut without a closed run is incomplete, whatever else it holds', () => {
  const lines = journal([
    event(
      'amendment',
      { cut: 'CUT-TOY-3', subject: 'late_question', class: 'avoidable' },
      { adapter: 'toy-spec', at: '2026-01-02T11:00:00Z', eventId: sha256('report-test-cut-3') },
    ),
  ]);
  const [cut] = reportOf(lines).spec.cuts;
  assert.deepEqual(
    [cut!.cut, cut!.runs.closed, cut!.runs.open, cut!.coverage],
    [
      'CUT-TOY-3',
      0,
      0,
      {
        gapEvents: {},
        openSpans: 0,
        untimedSpanEdges: 0,
        unpairedSpanEdges: 0,
        complete: false,
      },
    ],
  );
});

test('unattributed usage with gap events that name no delivery is partial, not known', () => {
  const priced = event(
    'usage',
    {
      provider: 'anthropic',
      model: 'invented-author',
      billing: null,
      tokens: tokens(1_000, 0),
    },
    {
      adapter: 'claude-transcript',
      at: '2026-01-04T09:00:00Z',
      eventId: sha256('report-test-unattributed'),
    },
  );
  const alone = reportOf(journal([priced])).figures.unattributed;
  assert.deepEqual([alone.state, alone.gapEvents], ['known', {}]);
  const gap = event(
    'gap',
    { dimension: 'source', reason: 'unknown_format_version', records: 3 },
    { adapter: 'toy-adapter', eventId: sha256('report-test-unbound-gap') },
  );
  const marked = reportOf(journal([priced, gap])).figures.unattributed;
  assert.deepEqual(
    [marked.state, marked.gapEvents, marked.maxUsd],
    ['partial', { 'source/unknown_format_version': 3 }, '0.003000000'],
  );
});

test('a report never replaces an earlier one, and a time that is no UTC time names no file', (t) => {
  const root = rootOf(t);
  const settings = { namespace: 'observation' };
  const first = reportOf(recorded);
  const written = writeReport(root, settings, first);
  const second = { ...first, journal: { ...first.journal, lines: 1 } };
  assert.throws(() => writeReport(root, settings, second), { code: 'EEXIST' });
  assert.equal(readFileSync(join(root, written.markdown), 'utf8'), renderReport(first));
  assert.equal(
    readFileSync(join(root, written.json), 'utf8'),
    `${JSON.stringify(first, null, 2)}\n`,
  );
  for (const observedAt of ['../../escape', '2026-02-01T00:00:02', 'yesterday'])
    assert.throws(() => writeReport(root, settings, { ...first, observedAt }), TypeError);
  assert.deepEqual(
    readdirSync(join(root, '.temrax', 'observation', 'operational', 'reports')).sort(),
    ['20260201T000002000Z.json', '20260201T000002000Z.md'],
  );
  // An existing JSON file alone refuses with EEXIST without leaving an orphan markdown file behind.
  const orphan = { ...first, observedAt: '2026-02-01T00:00:03.000Z' };
  const reports = join(root, '.temrax', 'observation', 'operational', 'reports');
  writeFileSync(join(reports, '20260201T000003000Z.json'), '{"kept":true}\n');
  assert.throws(() => writeReport(root, settings, orphan), { code: 'EEXIST' });
  assert.equal(existsSync(join(reports, '20260201T000003000Z.md')), false);
  assert.equal(readFileSync(join(reports, '20260201T000003000Z.json'), 'utf8'), '{"kept":true}\n');
});

function analysisOf(lines: readonly string[], expectedSources: readonly string[]) {
  return analyze({
    journalLines: lines,
    attribution: { attributed: [] },
    deliveries,
    predicate: mergedWithRouterApprovalPredicate,
    catalog,
    expectedSources,
  });
}
const buildOf = (lines: readonly string[], expectedSources: readonly string[]) =>
  buildReport({
    analysis: analysisOf(lines, expectedSources),
    journalLines: lines,
    stream: 'operational',
    otherStreamEntries: 0,
    observedAt: '2026-02-01T00:00:02.000Z',
    run: null,
  });

test('without expected sources, a delivery whose cost is unknown makes the full-cost figure partial', () => {
  // TOY.1 is checked and priced without any gap; TOY.3 is merged and has nothing at all.
  const lines = journal(
    recorded
      .map((line) => parseJournalEntry(line).event)
      .filter(
        (item) =>
          item.context.delivery === 'TOY.1' && item.kind !== 'gap' && item.kind !== 'intervention',
      ),
  );
  const report = buildOf(lines, []);
  assert.deepEqual(
    report.deliveries.map((item) => [item.delivery, item.coverage.complete, item.cost.state]),
    [
      ['TOY.1', true, 'known'],
      ['TOY.3', true, 'unknown'],
    ],
  );
  assert.equal(report.figures.costPerCheckedDelivery.state, 'known');
  assert.equal(report.figures.fullCostPerSuccessfulDelivery.state, 'partial');
  assert.equal(report.figures.fullCostPerSuccessfulDelivery.coverage.costUnknown, 1);
});

test('a gap of a session two deliveries share counts once in a figure, and marks both', () => {
  const session = sha256('toy-session\nshared');
  const usage = (delivery: string, name: string) =>
    event(
      'usage',
      { provider: 'anthropic', model: 'invented-author', billing: null, tokens: tokens(1_000, 0) },
      {
        adapter: 'claude-transcript',
        at: '2026-01-02T09:00:00Z',
        context: { delivery, session },
        eventId: sha256(name),
      },
    );
  const lines = journal([
    usage('TOY.1', 'report-test-shared-1'),
    usage('TOY.3', 'report-test-shared-3'),
    event(
      'gap',
      { dimension: 'usage', reason: 'missing_usage', records: 4 },
      {
        adapter: 'claude-transcript',
        context: { session },
        eventId: sha256('report-test-shared-gap'),
      },
    ),
  ]);
  const report = buildOf(lines, []);
  for (const item of report.deliveries)
    assert.deepEqual(item.coverage.sessionGapEvents, { 'usage/missing_usage': 4 });
  assert.deepEqual(report.figures.fullCostPerSuccessfulDelivery.coverage.gapEvents, {
    'usage/missing_usage': 4,
  });
});

test('a cut with an open role span or a span edge without time is incomplete', () => {
  const cut = 'CUT-TOY-4';
  const span = (name: string, edge: 'start' | 'end', at: string | null) =>
    event(
      'time_span',
      { span: sha256(name), edge, phase: 'spec', activity: 'work', waitReason: null },
      {
        adapter: 'toy-clock',
        at,
        context: { cut, role: 'author' },
        eventId: sha256(`${name}-${edge}`),
      },
    );
  const run = (edge: 'start' | 'end', at: string) =>
    event('spec_run', { cut, edge }, { adapter: 'toy-spec', at, eventId: sha256(`cut-4-${edge}`) });
  const base = [run('start', '2026-01-02T07:00:00Z'), run('end', '2026-01-02T07:30:00Z')];
  const complete = reportOf(
    journal([
      ...base,
      span('a', 'start', '2026-01-02T07:00:00Z'),
      span('a', 'end', '2026-01-02T07:10:00Z'),
    ]),
  ).spec.cuts[0]!;
  assert.deepEqual([complete.coverage.complete, complete.secondsByRole], [true, { author: 600 }]);
  const open = reportOf(journal([...base, span('b', 'start', '2026-01-02T07:00:00Z')])).spec
    .cuts[0]!;
  assert.deepEqual([open.coverage.openSpans, open.coverage.complete], [1, false]);
  const untimed = reportOf(journal([...base, span('c', 'start', null)])).spec.cuts[0]!;
  assert.deepEqual([untimed.coverage.untimedSpanEdges, untimed.coverage.complete], [1, false]);
});

test('report input is read exactly: a wrong count, state or identifier refuses the whole input', () => {
  const analysis = analysisOf(recorded, ['claude-transcript', 'router-result']);
  const run = {
    collect: 'collected',
    sources: [
      {
        adapter: 'claude-transcript',
        read: 1,
        refused: 0,
        lines: 0,
        outside: 0,
        outsideMembers: [],
      },
    ],
    sessions: { placed: 1, unplaced: 0 },
    merges: { delivered: 2, unregistered: 0 },
    routerResultsAwaitingBinding: 0,
    olderReadingKept: 0,
  } as const;
  const input = {
    analysis,
    journalLines: recorded,
    stream: 'operational' as const,
    otherStreamEntries: 0,
    observedAt: '2026-02-01T00:00:02.000Z',
    run,
  };
  assert.equal(buildReport(input).run!.sources[0]!.read, 1);
  // Lines outside a structure reading are shown with their member names, sorted and unique.
  const outside = {
    ...run,
    olderReadingKept: 2,
    sources: [
      {
        ...run.sources[0],
        lines: 40,
        outside: 3,
        outsideMembers: ['message.example_part', 'toolLimits', '(other)'].sort(),
      },
    ],
  };
  const shown = buildReport({ ...input, run: outside });
  assert.deepEqual(shown.run!.sources[0]!.outsideMembers, [
    '(other)',
    'message.example_part',
    'toolLimits',
  ]);
  assert.equal(shown.run!.olderReadingKept, 2);
  const text = renderReport(shown);
  assert.ok(text.includes('older readings kept 2'));
  assert.ok(
    text.includes(
      'outside the reading 3 of 40 lines (`(other)`, `message.example_part`, `toolLimits`)',
    ),
  );
  const first = analysis.deliveries[0]!;
  const processFacts = {
    ...first.processFacts,
    roles: [{ role: 'author', client: 'editor', model: 'a/path', effort: null }],
  };
  const twins: [string, unknown, unknown][] = [
    ['a path in a role', { ...analysis, deliveries: [{ ...first, processFacts }] }, run],
    ['older readings kept as text', analysis, { ...run, olderReadingKept: '1' }],
    ['no count of older readings', analysis, (({ olderReadingKept, ...rest }) => rest)(run)],
    [
      'a member name holding a value',
      analysis,
      {
        ...run,
        sources: [
          { ...run.sources[0], lines: 1, outside: 1, outsideMembers: ['note=hello there'] },
        ],
      },
    ],
    [
      'member names out of order',
      analysis,
      {
        ...run,
        sources: [
          { ...run.sources[0], lines: 5, outside: 2, outsideMembers: ['toolLimits', 'message.x'] },
        ],
      },
    ],
    [
      'a member name twice',
      analysis,
      {
        ...run,
        sources: [{ ...run.sources[0], lines: 5, outside: 2, outsideMembers: ['a', 'a'] }],
      },
    ],
    [
      'more lines outside than judged',
      analysis,
      { ...run, sources: [{ ...run.sources[0], lines: 1, outside: 2, outsideMembers: ['a'] }] },
    ],
    [
      'member names without a line outside',
      analysis,
      { ...run, sources: [{ ...run.sources[0], lines: 1, outside: 0, outsideMembers: ['a'] }] },
    ],
    [
      'a judged line count as text',
      analysis,
      { ...run, sources: [{ ...run.sources[0], lines: '1' }] },
    ],
    [
      'an outside count as text',
      analysis,
      { ...run, sources: [{ ...run.sources[0], outside: '1' }] },
    ],
    ['a count as text', analysis, { ...run, routerResultsAwaitingBinding: '1' }],
    [
      'a refused count as text',
      analysis,
      { ...run, sources: [{ ...run.sources[0], refused: '2' }] },
    ],
    [
      'an adapter with a path',
      analysis,
      { ...run, sources: [{ ...run.sources[0], adapter: 'C:/x' }] },
    ],
    ['an unknown collector state', analysis, { ...run, collect: 'done' }],
    ['an extra member', analysis, { ...run, note: 'x' }],
    ['a sparse source list', analysis, { ...run, sources: [, run.sources[0]] }],
    ['an analysis count as text', { ...analysis, refusedLines: '0' }, run],
    ['a negative count', { ...analysis, duplicateEvents: -1 }, run],
    [
      'an amount as a number',
      { ...analysis, unattributed: { ...analysis.unattributed, maxNano: 5 } },
      run,
    ],
    [
      'a delivery id with a path',
      { ...analysis, deliveries: [{ ...analysis.deliveries[0]!, delivery: '../TOY.1' }] },
      run,
    ],
    [
      'an unknown predicate reason',
      {
        ...analysis,
        deliveries: [
          { ...analysis.deliveries[0]!, judgement: { checked: false, reasons: ['looks_fine'] } },
        ],
      },
      run,
    ],
  ];
  for (const [what, badAnalysis, badRun] of twins)
    assert.throws(
      () => buildReport({ ...input, analysis: badAnalysis as never, run: badRun as never }),
      TypeError,
      what,
    );
});

test('report input records are plain data: no Date, Map, getter, symbol key or array subclass', () => {
  const analysis = analysisOf(recorded, ['claude-transcript', 'router-result']);
  const base = {
    analysis,
    journalLines: recorded,
    stream: 'operational' as const,
    otherStreamEntries: 0,
    observedAt: '2026-02-01T00:00:02.000Z',
    run: null,
  };
  const [first, ...rest] = analysis.deliveries;
  const withCoverage = (coverage: object) => ({
    ...analysis,
    deliveries: [{ ...first!, coverage: { ...first!.coverage, ...coverage } }, ...rest],
  });
  // A record without a prototype is plain data and is read.
  assert.equal(
    buildReport({
      ...base,
      analysis: withCoverage({
        sources: Object.assign(Object.create(null), first!.coverage.sources),
      }) as never,
    }).deliveries[0]!.coverage.sources['router-result'],
    true,
  );
  class Reasons extends Array<string> {}
  const getter = { ...first!.coverage.sources };
  Object.defineProperty(getter, 'router-result', { enumerable: true, get: () => true });
  const symbol = { ...first!.coverage.sources, [Symbol('extra')]: true };
  const twins: [string, unknown][] = [
    ['a Date as a record', withCoverage({ sources: new Date(0) })],
    ['a Map as a record', withCoverage({ sources: new Map([['router-result', true]]) })],
    ['a getter in a record', withCoverage({ sources: getter })],
    ['a symbol key in a record', withCoverage({ sources: symbol })],
    ['a Date as gap counts', withCoverage({ gapEvents: new Date(0) })],
    [
      'a key that only looks like an index',
      withCoverage({
        gapEventIds: Object.assign([...first!.coverage.gapEventIds], { '4294967295': 'unchecked' }),
      }),
    ],
    [
      'a key with a leading zero',
      withCoverage({ gapEventIds: Object.assign([...first!.coverage.gapEventIds], { '01': 'x' }) }),
    ],
    [
      'an array subclass as a list',
      {
        ...analysis,
        deliveries: [
          { ...first!, judgement: { checked: true, reasons: Reasons.from([]) } },
          ...rest,
        ],
      },
    ],
  ];
  for (const [what, bad] of twins)
    assert.throws(() => buildReport({ ...base, analysis: bad as never }), TypeError, what);
});

test('an end without its start beside a complete run is counted and leaves the cut incomplete', () => {
  const cut = 'CUT-TOY-5';
  const edge = (kind: 'spec_run' | 'time_span', name: string, at: string, end: boolean) =>
    kind === 'spec_run'
      ? event(
          'spec_run',
          { cut, edge: end ? 'end' : 'start' },
          { adapter: 'toy-spec', at, eventId: sha256(`cut-5-${name}`) },
        )
      : event(
          'time_span',
          {
            span: sha256(`cut-5-span-${name}`),
            edge: end ? 'end' : 'start',
            phase: 'spec',
            activity: 'work',
            waitReason: null,
          },
          {
            adapter: 'toy-clock',
            at,
            context: { cut, role: 'author' },
            eventId: sha256(`cut-5-${name}-${end}`),
          },
        );
  const complete = [
    edge('spec_run', 'a-start', '2026-01-02T07:00:00Z', false),
    edge('spec_run', 'a-end', '2026-01-02T07:30:00Z', true),
    edge('time_span', 'x', '2026-01-02T07:00:00Z', false),
    edge('time_span', 'x', '2026-01-02T07:10:00Z', true),
  ];
  assert.equal(reportOf(journal(complete)).spec.cuts[0]!.coverage.complete, true);
  const runEndOnly = reportOf(
    journal([...complete, edge('spec_run', 'b-end', '2026-01-02T09:00:00Z', true)]),
  ).spec.cuts[0]!;
  assert.deepEqual(
    [runEndOnly.runs.closed, runEndOnly.runs.unpairedEdges, runEndOnly.coverage.complete],
    [1, 1, false],
  );
  const secondStart = reportOf(
    journal([...complete, edge('spec_run', 'a-again', '2026-01-02T07:10:00Z', false)]),
  ).spec.cuts[0]!;
  assert.deepEqual(
    [secondStart.runs.closed, secondStart.runs.unpairedEdges, secondStart.coverage.complete],
    [1, 1, false],
  );
  const spanEndOnly = reportOf(
    journal([...complete, edge('time_span', 'y', '2026-01-02T07:20:00Z', true)]),
  ).spec.cuts[0]!;
  assert.deepEqual(
    [
      spanEndOnly.secondsByRole,
      spanEndOnly.coverage.unpairedSpanEdges,
      spanEndOnly.coverage.complete,
    ],
    [{ author: 600 }, 1, false],
  );
});

test('the outer report input is plain data too: no getter, extra member or list subclass', () => {
  const analysis = analysisOf(recorded, ['claude-transcript', 'router-result']);
  const base = {
    analysis,
    journalLines: recorded,
    stream: 'operational' as const,
    otherStreamEntries: 0,
    observedAt: '2026-02-01T00:00:02.000Z',
    run: null,
  };
  assert.equal(buildReport(base).journal.otherStreamEntries, 0);
  // A getter answers 0 to a check and text to a later read: refused before any read.
  let reads = 0;
  const getter = { ...base };
  Object.defineProperty(getter, 'otherStreamEntries', {
    enumerable: true,
    get: () => (reads++ === 0 ? 0 : 'many'),
  });
  class Lines extends Array<string> {}
  const twins: [string, unknown][] = [
    ['a getter for a count', getter],
    ['an extra member', { ...base, note: 'x' }],
    ['a list subclass of lines', { ...base, journalLines: Lines.from(recorded) }],
    ['a sparse list of lines', { ...base, journalLines: [, ...recorded] }],
    // The catalog is the analysis's input, never the report's: a catalog member is refused.
    ['a catalog beside the analysis', { ...base, catalog }],
    [
      'an unlisted-model count as text',
      { ...base, analysis: { ...base.analysis, unlistedModels: { 'invented-unpriced': '1' } } },
    ],
    [
      'an unlisted model id with a path',
      { ...base, analysis: { ...base.analysis, unlistedModels: { '../x': 1 } } },
    ],
    ['an input of another class', Object.assign(new (class Input {})(), base)],
  ];
  for (const [what, bad] of twins) assert.throws(() => buildReport(bad as never), TypeError, what);
  assert.throws(
    () => selectStream(Lines.from(recorded), 'operational'),
    TypeError,
    'selectStream takes a plain list too',
  );
});

test('names that are members of Object.prototype are counted like any other name', () => {
  const at = '2026-01-02T09:00:00Z';
  const usage = (model: string, name: string, context: object) =>
    event(
      'usage',
      { provider: 'anthropic', model, billing: null, tokens: tokens(1_000, 0) },
      { adapter: 'claude-transcript', at, context, eventId: sha256(name) },
    );
  const span = (
    name: string,
    edge: 'start' | 'end',
    time: string,
    phase: string,
    context: object,
  ) =>
    event(
      'time_span',
      { span: sha256(`proto-${name}`), edge, phase, activity: 'work', waitReason: null },
      { adapter: 'toy-clock', at: time, context, eventId: sha256(`proto-${name}-${edge}`) },
    );
  const cut = 'CUT-TOY-6';
  const lines = journal([
    usage('toString', 'proto-usage-1', { delivery: 'TOY.1', run: 'constructor' }),
    usage('constructor', 'proto-usage-2', {}),
    span('a', 'start', '2026-01-02T08:00:00Z', 'constructor', { delivery: 'TOY.1' }),
    span('a', 'end', '2026-01-02T08:10:00Z', 'constructor', { delivery: 'TOY.1' }),
    span('b', 'start', '2026-01-02T07:00:00Z', 'spec', { cut, role: 'constructor' }),
    span('b', 'end', '2026-01-02T07:05:00Z', 'spec', { cut, role: 'constructor' }),
  ]);
  const report = reportOf(lines);
  const models = report.gaps.filter((gap) => gap.id === 'model_not_in_catalog');
  assert.deepEqual(
    models.map((gap) => [gap.key, gap.records]),
    [
      ['constructor', 1],
      ['toString', 1],
    ],
  );
  const [one] = report.deliveries;
  assert.equal(one!.time.secondsByPhase['constructor'], 600);
  assert.equal(one!.coverage.runs.length, 1);
  assert.deepEqual(report.spec.cuts[0]!.secondsByRole, { constructor: 300 });
  assert.doesNotMatch(JSON.stringify(report), /function|\[native code\]/u);
});

test('the report uses its own copy: a proxy that changes a value after the check cannot reach it', () => {
  const analysis = analysisOf(recorded, ['claude-transcript', 'router-result']);
  let reads = 0;
  const changing = new Proxy(
    { 'invented-unpriced': 1 },
    {
      getOwnPropertyDescriptor(target, key) {
        const property = Reflect.getOwnPropertyDescriptor(target, key);
        return property === undefined ? undefined : { ...property, value: reads++ === 0 ? 1 : '2' };
      },
      get: () => '2',
    },
  );
  const lines = new Proxy([...recorded], {
    get: (target, key, receiver) =>
      key === '0' && reads > 0 ? 'not a journal line' : Reflect.get(target, key, receiver),
  });
  const report = buildReport({
    analysis: { ...analysis, unlistedModels: changing },
    journalLines: lines,
    stream: 'operational',
    otherStreamEntries: 0,
    observedAt: '2026-02-01T00:00:02.000Z',
    run: null,
  });
  const gap = report.gaps.find((item) => item.id === 'model_not_in_catalog');
  assert.deepEqual(
    [gap!.key, gap!.records, typeof gap!.records],
    ['invented-unpriced', 1, 'number'],
  );
  assert.equal(report.journal.lines, recorded.length);
  assert.equal(report.journal.refusedLines, 0);
});

test('a list whose own keys hide an index and add another member is refused, whatever its count', () => {
  const analysis = analysisOf(recorded, ['claude-transcript', 'router-result']);
  const base = {
    analysis,
    journalLines: recorded,
    stream: 'operational' as const,
    otherStreamEntries: 0,
    observedAt: '2026-02-01T00:00:02.000Z',
    run: null,
  };
  const target = Object.assign([...recorded], { note: 'extra' });
  // The key list hides index 0 and reports `note`: the count is still length + 1.
  const hiding = new Proxy(target, {
    ownKeys: (array) => Reflect.ownKeys(array).filter((key) => key !== '0'),
  });
  assert.equal(Reflect.ownKeys(hiding).length, recorded.length + 1);
  assert.throws(() => buildReport({ ...base, journalLines: hiding }), TypeError);
  const doubled = new Proxy([...recorded], {
    ownKeys: (array) => [...Reflect.ownKeys(array).filter((key) => key !== '1'), '0'],
  });
  assert.throws(() => buildReport({ ...base, journalLines: doubled }), TypeError);
});

test('A3-6: a subscription review shows its API equivalent and a declared gap for what was paid', () => {
  // One approving review of TOY.1 whose attempt ran on the given billing. Its usage, 1,000 input ×
  // 2 + 100 output × 10 = 3,000 micro-USD, is the recorded API equivalent; the delivery takes it
  // plus half a micro-USD as its upper amount.
  const reportFor = (billing: 'api' | 'subscription', paidUsd: number | null) => {
    const events = routerResult(
      `a3-${billing}`,
      {
        operation: 'review',
        status: 'finished',
        verdict: 'approve',
        findings: { blocker: 0, major: 0, minor: 0 },
      },
      [
        {
          model: 'invented-reviewer',
          input: 1000,
          output: 100,
          recordedUsd: 0.003,
          billing,
          paidUsd,
        },
      ],
      { delivery: 'TOY.1', role: 'review-of-toy' },
    );
    const analysis = analyze({
      journalLines: journal(events),
      attribution: { attributed: [] },
      deliveries,
      predicate: mergedWithRouterApprovalPredicate,
      catalog,
      expectedSources: ['router-result'],
    });
    return buildReport({
      analysis,
      journalLines: journal(events),
      stream: 'operational',
      otherStreamEntries: 0,
      observedAt: '2026-02-01T00:00:02.000Z',
      run: null,
    });
  };
  const subscription = reportFor('subscription', null);
  const [one] = subscription.deliveries;
  assert.deepEqual([one!.delivery, one!.state], ['TOY.1', 'checked']);
  assert.equal(one!.cost.maxUsd, '0.003000500');
  assert.deepEqual(one!.coverage.gapEvents, { 'cost/missing_cost': 1 });
  assert.deepEqual(subscription.figures.costPerCheckedDelivery.coverage.gapEvents, {
    'cost/missing_cost': 1,
  });
  assert.equal(subscription.figures.costPerCheckedDelivery.state, 'partial');
  assert.ok(
    subscription.gaps.some(
      (gap) =>
        gap.id === 'source_gap' &&
        gap.adapter === 'router-result' &&
        gap.key === 'cost/missing_cost' &&
        gap.records === 1,
    ),
  );
  // Twin: the same review on API billing with its amount paid known has the same amount and no
  // gap.
  const api = reportFor('api', 0.003);
  assert.equal(api.deliveries[0]!.cost.maxUsd, '0.003000500');
  assert.deepEqual(api.deliveries[0]!.coverage.gapEvents, {});
  assert.ok(!api.gaps.some((gap) => gap.key === 'cost/missing_cost'));
});

test('the scan of router attempts passes an attempt whose only readable cost line is its paid gap', () => {
  // Attempt 0 ran on a subscription; its usage and API-equivalent lines were refused by the event
  // schema, so only its paid gap remains. Attempt 1 is an API review with a recorded amount:
  // 1,000 input × 2 + 100 output × 10 = 3,000 micro-USD, taken plus half a micro-USD.
  const costOf = (paidGapPlace: string) => {
    const events = routerResult(
      `scan-${paidGapPlace}`,
      {
        operation: 'review',
        status: 'finished',
        verdict: 'approve',
        findings: { blocker: 0, major: 0, minor: 0 },
      },
      [
        {
          model: 'invented-reviewer',
          input: 1000,
          output: 100,
          recordedUsd: 0.003,
          billing: 'subscription',
          paidUsd: null,
        },
        { model: 'invented-reviewer', input: 1000, output: 100, recordedUsd: 0.003 },
      ],
      { delivery: 'TOY.1', role: 'review-of-toy' },
    );
    const [outcome, , , paidGap, ...rest] = events;
    // The refused lines leave nothing the scan reads; the paid gap stands at the given place.
    const moved = event(
      'gap',
      paidGap!.payload as { dimension: 'cost'; reason: 'missing_cost'; records: 1 },
      {
        adapter: 'router-result',
        context: paidGap!.context,
        eventId: sha256(
          [
            'router-result',
            (outcome!.payload as { result: string }).result,
            'gap',
            paidGapPlace,
          ].join('\n'),
        ),
      },
    );
    const lines = journal([outcome!, moved, ...rest]);
    const analysis = analyze({
      journalLines: lines,
      attribution: { attributed: [] },
      deliveries,
      predicate: mergedWithRouterApprovalPredicate,
      catalog,
      expectedSources: ['router-result'],
    });
    return analysis.deliveries.find((item) => item.delivery === 'TOY.1')!.cost.maxNano;
  };
  // At the attempt's cost place, where the adapter writes it, the scan reaches attempt 1 and takes
  // its recorded amount.
  assert.equal(costOf('attempt-0-cost'), 3_000_500n);
  // Twin: at a place the scan does not read, the scan stops at attempt 0 and attempt 1 is bounded
  // by its usage instead.
  assert.notEqual(costOf('attempt-0-amount-paid'), 3_000_500n);
});

// The probe calls of a router job record, as the adapter `router-job-record` gives them: under the
// digest of the job's result, at \`probe-<n>\`, with its usage, its recorded API equivalent and its
// amount paid or a gap.
function probeCalls(
  resultName: string,
  calls: readonly {
    readonly input: number | null;
    readonly output: number;
    readonly recordedUsd: number | null;
    readonly paidUsd: number | null;
  }[],
  context: { readonly delivery: string; readonly role: string },
  // The place of the first call: a probe without a call before it leaves its place empty.
  offset = 0,
) {
  const digest = sha256(`toy-result-${resultName}`);
  const options = (kind: string, place: string) => ({
    adapter: 'router-job-record',
    context: { ...context, client: 'router' },
    eventId: sha256(['router-job-record', digest, kind, place].join('\n')),
  });
  return calls.flatMap((call, index) => {
    const place = `probe-${index + offset}`;
    return [
      call.input === null
        ? event(
            'gap',
            { dimension: 'usage', reason: 'missing_usage', records: 1 },
            options('gap', `${place}-usage`),
          )
        : event(
            'usage',
            {
              provider: 'openai',
              model: 'invented-reviewer',
              billing: 'api',
              tokens: {
                input: call.input,
                cachedInput: null,
                cacheWrite: null,
                output: call.output,
                reasoning: null,
              },
            },
            options('usage', place),
          ),
      ...(call.recordedUsd === null
        ? []
        : [
            event(
              'cost',
              { basis: 'api_equivalent', amountUsd: call.recordedUsd, priceCatalog: 'toy-catalog' },
              options('cost', `${place}-api-equivalent`),
            ),
          ]),
      call.paidUsd === null
        ? event(
            'gap',
            { dimension: 'cost', reason: 'missing_cost', records: 1 },
            options('gap', `${place}-cost`),
          )
        : event(
            'cost',
            { basis: 'amount_paid', amountUsd: call.paidUsd, priceCatalog: null },
            options('cost', `${place}-amount-paid`),
          ),
    ];
  });
}

test('a job with a probe call and an attempt shows both costs in its delivery; a probe call without usage is a declared gap', () => {
  const reportFor = (probe: {
    input: number | null;
    recordedUsd: number | null;
    paidUsd: number | null;
  }) => {
    const context = { delivery: 'TOY.1', role: 'review-of-toy' };
    // The review's attempt: 1,000 input × 2 + 100 output × 10 = 3,000 micro-USD.
    const events = [
      ...routerResult(
        'probe-calls',
        {
          operation: 'review',
          status: 'finished',
          verdict: 'approve',
          findings: { blocker: 0, major: 0, minor: 0 },
        },
        [
          {
            model: 'invented-reviewer',
            input: 1000,
            output: 100,
            recordedUsd: 0.003,
            paidUsd: 0.003,
          },
        ],
        context,
      ),
      ...probeCalls('probe-calls', [{ ...probe, output: 50 }], context),
    ];
    return reportOf(journal(events));
  };
  // The probe call: 500 input × 2 + 50 output × 10 = 1,500 micro-USD, recorded and paid; each call
  // is taken at its recorded amount plus half a micro-USD.
  const both = reportFor({ input: 500, recordedUsd: 0.0015, paidUsd: 0.0015 });
  const [one] = both.deliveries;
  assert.equal(one!.delivery, 'TOY.1');
  assert.equal(one!.cost.valued, 2);
  assert.equal(one!.cost.maxUsd, '0.004501000');
  assert.deepEqual(one!.coverage.gapEvents, {});
  // Twin: the probe call's usage is unknown. The attempt alone is valued, and the probe call is a
  // usage gap and a cost gap of the delivery, never a zero.
  const without = reportFor({ input: null, recordedUsd: null, paidUsd: null });
  const [gapped] = without.deliveries;
  assert.equal(gapped!.cost.valued, 1);
  assert.equal(gapped!.cost.maxUsd, '0.003000500');
  assert.deepEqual(gapped!.coverage.gapEvents, {
    'cost/missing_cost': 1,
    'usage/missing_usage': 1,
  });
  assert.ok(
    without.gaps.some(
      (gap) =>
        gap.id === 'source_gap' &&
        gap.adapter === 'router-job-record' &&
        gap.key === 'usage/missing_usage',
    ),
  );
});

test('a probe call after a probe without a call (a remembered qualification) keeps its pairing and part', () => {
  const context = { delivery: 'TOY.1', role: 'review-of-toy' };
  const outcome = {
    operation: 'review' as const,
    status: 'finished' as const,
    verdict: 'approve' as const,
    findings: { blocker: 0, major: 0, minor: 0 },
  };
  const attempt = [
    { model: 'invented-reviewer', input: 1000, output: 100, recordedUsd: 0.003, paidUsd: 0.003 },
  ];
  const call = [{ input: 500, output: 50, recordedUsd: 0.0015, paidUsd: 0.0015 }];
  const costOf = (offset: number) =>
    reportOf(
      journal([
        ...routerResult('later-probe', outcome, attempt, context),
        ...probeCalls('later-probe', call, context, offset),
      ]),
    ).deliveries[0]!.cost;
  // At place 1, after an empty place 0, the call is taken at its recorded amount as at place 0.
  assert.equal(costOf(1).maxUsd, costOf(0).maxUsd);
  assert.equal(costOf(1).maxUsd, '0.004501000');
  assert.equal(costOf(5).valued, 2);
});

test('an inferred probe-gate gap is replaced by the job record of its result, in whichever order they were journaled', () => {
  const context = { delivery: 'TOY.1', role: 'review-of-toy' };
  const result = routerResult(
    'replaced-gate',
    {
      operation: 'review',
      status: 'finished',
      verdict: 'approve',
      findings: { blocker: 0, major: 0, minor: 0 },
    },
    [{ model: 'invented-reviewer', input: 1000, output: 100, recordedUsd: 0.003, paidUsd: 0.003 }],
    context,
  );
  // The gap router-probe-gate infers for this result: its id is the adapter's, under the result.
  const gate = event(
    'gap',
    { dimension: 'cost', reason: 'missing_cost', records: 1 },
    {
      adapter: 'router-probe-gate',
      context: { ...context, client: 'router' },
      eventId: sha256(
        ['router-probe-gate', sha256('toy-result-replaced-gate'), 'gap', 'probe-gate'].join('\n'),
      ),
    },
  );
  const calls = probeCalls(
    'replaced-gate',
    [{ input: 500, output: 50, recordedUsd: 0.0015, paidUsd: 0.0015 }],
    context,
  );
  const gateGaps = (report: ReturnType<typeof reportOf>) =>
    report.gaps.filter((gap) => gap.id === 'probe_gate_cost');
  for (const order of [
    [...result, gate, ...calls],
    [...calls, gate, ...result],
  ]) {
    const report = reportOf(journal(order));
    assert.deepEqual(gateGaps(report), []);
    assert.deepEqual(report.deliveries[0]!.coverage.gapEvents, {});
    assert.equal(report.deliveries[0]!.cost.valued, 2);
  }
  // Twin: without the job record's events the inferred gap stays.
  const alone = reportOf(journal([...result, gate]));
  assert.equal(gateGaps(alone).length, 1);
  assert.deepEqual(alone.deliveries[0]!.coverage.gapEvents, { 'cost/missing_cost': 1 });
});

// A result, the gap router-probe-gate infers for it, and events placed at the ids a job record's
// first probe call would take.
function gateScene(name: string) {
  const context = { delivery: 'TOY.1', role: 'review-of-toy' };
  const digest = sha256(`toy-result-${name}`);
  const result = routerResult(
    name,
    {
      operation: 'review',
      status: 'finished',
      verdict: 'approve',
      findings: { blocker: 0, major: 0, minor: 0 },
    },
    [{ model: 'invented-reviewer', input: 1000, output: 100, recordedUsd: 0.003, paidUsd: 0.003 }],
    context,
  );
  const gateId = sha256(['router-probe-gate', digest, 'gap', 'probe-gate'].join('\n'));
  const probeId = sha256(['router-job-record', digest, 'usage', 'probe-0'].join('\n'));
  const usage = (adapter: string, eventId: string, input = 500) =>
    event(
      'usage',
      {
        provider: 'openai',
        model: 'invented-reviewer',
        billing: 'api',
        tokens: { input, cachedInput: null, cacheWrite: null, output: 50, reasoning: null },
      },
      { adapter, context: { ...context, client: 'router' }, eventId },
    );
  const gate = event(
    'gap',
    { dimension: 'cost', reason: 'missing_cost', records: 1 },
    { adapter: 'router-probe-gate', context: { ...context, client: 'router' }, eventId: gateId },
  );
  return { result, gate, gateId, probeId, usage };
}
const gateGapsOf = (report: ReturnType<typeof reportOf>) =>
  report.gaps.filter((gap) => gap.id === 'probe_gate_cost').length;

test('only a job record event replaces an inferred gate gap: another adapter at the computed id does not; its twin does', () => {
  const { result, gate, probeId, usage } = gateScene('foreign-at-probe');
  // Another adapter's event at the id of the record's first probe call: the gap stays.
  const foreign = reportOf(journal([...result, gate, usage('toy-adapter', probeId)]));
  assert.equal(gateGapsOf(foreign), 1);
  assert.deepEqual(foreign.deliveries[0]!.coverage.gapEvents, { 'cost/missing_cost': 1 });
  // Twin: the record's own event at that id replaces it.
  const own = reportOf(journal([...result, gate, usage('router-job-record', probeId)]));
  assert.equal(gateGapsOf(own), 0);
  assert.equal(own.deliveries[0]!.cost.valued, 2);
});

test('an event at the gate id that is no probe-gate gap is never dropped, even beside a job record', () => {
  const { result, gateId, probeId, usage } = gateScene('usage-at-gate');
  // A usage event that happens to sit at the computed gate id: it is valued, not dropped.
  const report = reportOf(
    journal([
      ...result,
      usage('router-job-record', probeId),
      usage('router-job-record', gateId, 700),
    ]),
  );
  assert.equal(report.deliveries[0]!.cost.valued, 3);
});

test('a probe event written twice with two contents counts for neither the analysis nor the report, and the gap stays in both', () => {
  const { result, gate, probeId, usage } = gateScene('conflicting-probe');
  const lines = journal([
    ...result,
    gate,
    usage('router-job-record', probeId, 500),
    usage('router-job-record', probeId, 600),
  ]);
  // The report is built without a refusal, and the gap the analysis keeps is the report's too.
  const report = reportOf(lines);
  assert.equal(gateGapsOf(report), 1);
  assert.deepEqual(report.deliveries[0]!.coverage.gapEvents, { 'cost/missing_cost': 1 });
  // Twin: one content of the probe event replaces the gap in both.
  const single = reportOf(journal([...result, gate, usage('router-job-record', probeId, 500)]));
  assert.equal(gateGapsOf(single), 0);
  assert.deepEqual(single.deliveries[0]!.coverage.gapEvents, {});
});

test('undecidable shared-session counts are validated strictly, rendered in Markdown, and omitted at zero', () => {
  const lines = journal([]);
  const analysis = analyze({
    journalLines: lines,
    attribution: { attributed: [] },
    deliveries: [],
    predicate: mergedWithRouterApprovalPredicate,
    catalog,
    expectedSources: [],
  });
  const base = {
    analysis,
    journalLines: lines,
    stream: 'operational' as const,
    otherStreamEntries: 0,
    observedAt: '2026-02-01T15:00:00Z',
    run: null,
  };
  const zero = buildReport(base);
  assert.equal(zero.figures.undecidableSharedUsage, undefined);
  assert.equal(
    zero.gaps.some((gap) => gap.id === 'shared_session_usage_undecidable'),
    false,
  );
  assert.equal(renderReport(zero).includes('shared_session_usage_undecidable'), false);

  const positive = buildReport({ ...base, analysis: { ...analysis, undecidableSharedUsage: 3 } });
  assert.equal(positive.figures.undecidableSharedUsage, 3);
  assert.ok(
    positive.gaps.some((gap) => gap.id === 'shared_session_usage_undecidable' && gap.records === 3),
  );
  const positiveMarkdown = renderReport(positive);
  assert.match(
    positiveMarkdown,
    /- `shared_session_usage_undecidable`: 3 responses from sessions used in other projects could not be assigned to this project \(excluded from cost\)/u,
  );
  assert.equal(positiveMarkdown.match(/shared_session_usage_undecidable/gu)?.length, 1);
  for (const bad of [-1, 1.5, '3', null]) {
    assert.throws(
      () =>
        buildReport({
          ...base,
          analysis: { ...analysis, undecidableSharedUsage: bad as unknown as number },
        }),
      TypeError,
    );
  }
});

test('proof words are local Markdown only, with unchanged report bytes for the same journal', (t) => {
  const report = reportOf(recorded);
  const settings = { namespace: 'observation' };
  const plain = rootOf(t),
    labelled = rootOf(t);
  const before = writeReport(plain, settings, report);
  const open = { state: 'open', reason: 'criteria_open', record: null } as const;
  const after = writeReport(
    labelled,
    settings,
    report,
    new Map(),
    new Map([
      ['TOY.1', open],
      ['TOY.3', open],
    ]),
  );
  assert.deepEqual(
    readFileSync(join(labelled, after.json)),
    readFileSync(join(plain, before.json)),
  );
  const changed = readFileSync(join(labelled, after.markdown), 'utf8');
  assert.equal(
    changed,
    readFileSync(join(plain, before.markdown), 'utf8').replace(
      '| TOY.1 | `checked` |',
      '| TOY.1 | `checked` · proof open: criteria_open |',
    ),
  );
  assert.match(changed, /TOY\.1 .*proof open: criteria_open/u);
  assert.match(
    renderReport(report, new Map(), new Map([['TOY.1', { state: 'earlier', check: 'tests' }]])),
    /TOY\.1 .*earlier rule/u,
  );
});
