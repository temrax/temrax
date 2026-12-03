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
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkCatalog } from '@temrax/pricing';
import { parseJournalEntry } from '@temrax/schema/observer-event';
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
import { event, journal, sha256, tokens } from './support/events.ts';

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
    catalog,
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
  assert.equal(report.format, 'temrax-observation-report/1');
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
  assert.deepEqual(cut!.runs, { closed: 1, open: 0, untimedEdges: 0, seconds: 1800 });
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
  assert.deepEqual(cut!.coverage, { gapEvents: {}, complete: true });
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
  assert.deepEqual(cut.runs, { closed: 0, open: 1, untimedEdges: 1, seconds: 0 });
  assert.equal(cut.coverage.complete, false);
  assert.equal(cut.usage.state, 'unknown');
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
    ['CUT-TOY-3', 0, 0, { gapEvents: {}, complete: false }],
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
});
