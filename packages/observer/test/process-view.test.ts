// REQ-OBS-014. A mixed journal with a hand-counted delivery and its missing-evidence twins.
import assert from 'node:assert/strict';
import test from 'node:test';
import { bundledCatalog } from '@temrax/pricing';
import { teamReport } from '../src/team-report.ts';
import type { ObserverEvent, TeamEvent, PhaseTime } from '@temrax/schema/observer-event';
import {
  analyze,
  buildReport,
  journalLines,
  mergedWithRouterApprovalPredicate,
  renderReport,
  reportJson,
  reportVersion2,
  reportVersion3,
  teamFacts,
  type DeliveryView,
  type DeliveryMerge,
  type ProcessRevision,
} from '../src/index.ts';
import { event, sha256, tokens } from './support/events.ts';

const delivery = 'TOY.1';
const observedAt = '2030-01-02T00:00:00Z';
const time = (clock: string) => `2030-01-01T${clock}Z`;
const base = 'a'.repeat(40);
const commit = 'b'.repeat(40);
const head = 'c'.repeat(40);
const size = { files: 3, additions: 12, deletions: 5 };
const before = { commit: base, groups: { rules: sha256('earlier') } };
const after = { commit, groups: { rules: sha256('later') } };
const merge = { delivery, commit, tree: head, base, pullRequest: 7, mergedAt: time('09:00:00') };
const history: ProcessRevision[] = [
  { ...before, size: null },
  { ...after, size },
];
const session = sha256('session canary');
const source = (adapter: string) => ({
  adapter,
  adapterVersion: 1,
  formatVersion: '1',
  clientVersion: null,
});
const author: ObserverEvent = {
  schemaVersion: 2,
  kind: 'usage',
  source: source('toy-client'),
  stream: 'operational',
  context: { session, client: 'editor' },
  payload: {
    provider: 'example',
    model: 'toy-author',
    effort: 'medium',
    tokens: tokens(7, 2),
    billing: null,
    contextWindow: null,
    contextTokens: null,
    cacheWriteTiers: null,
  },
  eventId: sha256('author'),
  occurredAt: time('08:10:00'),
  observedAt,
};

function review(round: number): Extract<ObserverEvent, { kind: 'review_outcome' }>[] {
  const outcome = {
    operation: 'review' as const,
    status: 'finished' as const,
    result: sha256(`result-${round}`),
    verdict: round === 1 ? ('request_changes' as const) : ('approve' as const),
    findings: round === 1 ? { blocker: 1, major: 2, minor: 1 } : { blocker: 0, major: 0, minor: 3 },
  };
  return [
    event('review_outcome', outcome, {
      adapter: 'router-result',
      context: { delivery, client: 'router' },
    }),
    {
      schemaVersion: 2,
      kind: 'review_outcome',
      source: source('review-verdict'),
      stream: 'operational',
      context: { delivery, role: 'reviewer' },
      eventId: sha256(`verdict-${round}`),
      payload: {
        ...outcome,
        round,
        roleState: null,
        record: sha256(`record-${round}`),
        binding: { repository: sha256('repo'), pullRequest: 7, base, head },
        profile: {
          id: 'toy',
          family: 'toy',
          provider: 'example',
          model: 'toy-reviewer',
          effort: 'high',
        },
      },
      occurredAt: null,
      observedAt,
    },
  ];
}

function span(phase: string, start: string, end: string, name = phase) {
  const ready = phase === 'ready_to_merge';
  const role = phase === 'review' ? 'reviewer' : 'author';
  return (['start', 'end'] as const).map((edge) =>
    event(
      'time_span',
      {
        span: name,
        phase,
        edge,
        ...(phase === 'owner'
          ? ({ activity: 'wait', waitReason: 'owner' } as const)
          : ({ activity: 'work', waitReason: null } as const)),
      },
      {
        adapter: ready ? 'github-pull' : 'observe-emit',
        context: ready ? { delivery } : { delivery, role },
        at: time(edge === 'start' ? start : end),
      },
    ),
  );
}

function landing(id: string, commit: string, clock: string) {
  return event(
    'merge',
    { delivery: id, commit },
    {
      adapter: 'github-pull',
      context: { delivery: id },
      at: time(clock),
    },
  );
}

const previous = landing('TOY.0', base, '07:00:00');
const landed = landing(delivery, commit, '09:00:00');
const work = span('delivery', '08:00:00', '09:00:00');
const ready = span('ready_to_merge', '08:20:00', '09:00:00');
const wait = span('owner', '08:30:00', '08:38:00');
const measured = [
  previous,
  landed,
  ...work,
  ...ready,
  ...span('review', '08:40:00', '08:50:00'),
  ...span('ci', '08:56:00', '08:58:00'),
  author,
  ...review(1),
  ...review(2),
  event(
    'intervention',
    { class: 'correction', count: 1 },
    { adapter: 'observe-emit', context: { delivery } },
  ),
  event(
    'amendment',
    { cut: 'plan', subject: 'amendment', class: 'avoidable' },
    { adapter: 'observe-emit', context: { delivery, cut: 'plan' } },
  ),
];

function linesOf(events: readonly ObserverEvent[]) {
  const { lines, refused } = journalLines(null, events, observedAt, false);
  assert.equal(refused, 0);
  return lines;
}

function analysisOf(
  lines: readonly string[],
  revisions: readonly ProcessRevision[],
  merges: readonly DeliveryMerge[],
) {
  return analyze({
    journalLines: lines,
    attribution: { attributed: [{ eventId: author.eventId, unit: { delivery, role: 'author' } }] },
    deliveries: [{ delivery, merges }],
    history: revisions,
    predicate: mergedWithRouterApprovalPredicate,
    catalog: bundledCatalog,
    expectedSources: [],
  });
}

function replay(
  lines: readonly string[],
  revisions: readonly ProcessRevision[] = history,
  merges: readonly DeliveryMerge[] = [merge],
) {
  return buildReport({
    analysis: analysisOf(lines, revisions, merges),
    journalLines: lines,
    stream: 'operational',
    observedAt,
    otherStreamEntries: 0,
    run: null,
  });
}

const view = (events: readonly ObserverEvent[]) => replay(linesOf(events)).deliveries[0]!.process;

test('two roles and two rounds, each result counted once, one wait and one intervention', () => {
  const lines = linesOf([...measured, ...wait]);
  const report = replay(lines);
  assert.deepEqual(report.deliveries[0]!.process, {
    roles: [
      { role: 'author', client: 'editor', model: 'toy-author', effort: 'medium' },
      { role: 'reviewer', client: 'router', model: 'toy-reviewer', effort: 'high' },
    ],
    secondsByPhase: { delivery: 3600, ready_to_merge: 2400, review: 600, owner: 480, ci: 120 },
    waitSecondsByReason: { owner: 480 },
    reviewRounds: 2,
    findings: { blocker: 1, major: 2, minor: 4 },
    interventionsByClass: { correction: 1 },
    amendments: { amendment: { avoidable: 1 } },
    size,
    sizeClass: null,
    atStart: before,
    atMerge: after,
    startToMergeSeconds: 3600,
    startWithoutOwnerSeconds: 3120,
    readyToMergeSeconds: 2400,
    readyWithoutOwnerSeconds: 1920,
    targetSeconds: 1800,
    targetBasis: 'excluding_owner_wait',
    aboveTarget: true,
    ciSeconds: 120,
    gaps: { sizeClass: 'class_unknown' },
  });
  const text = renderReport(report);
  for (const part of [
    'above target',
    'Review rounds 2',
    '1920 s',
    'toy-author',
    'toy-reviewer',
    '480 s',
    '12',
    before.groups.rules,
    after.groups.rules,
  ])
    assert.ok(text.includes(part), part);
  assert.equal(reportJson(replay(lines)), reportJson(report));
  assert.equal(renderReport(replay(lines)), text);
  assert.ok(!(text + reportJson(report)).includes(session));
});

test('without a wait, waiting and both adjustments are unknown, with an elapsed-only hint', () => {
  const result = view(measured);
  assert.equal(result.waitSecondsByReason, null);
  assert.equal(result.gaps.waitSecondsByReason, 'no_closed_waits');
  assert.equal(result.startWithoutOwnerSeconds, null);
  assert.equal(result.readyWithoutOwnerSeconds, null);
  assert.equal(result.targetBasis, 'elapsed');
  assert.equal(result.aboveTarget, true);
  assert.equal(view([...measured, wait[0]!]).readyWithoutOwnerSeconds, null);
});

test('overlapping owner waits count once within each interval, at and below target there is no hint', () => {
  const clipped = span('owner', '08:10:00', '08:25:00', 'first');
  const overlap = span('owner', '08:22:00', '08:30:00', 'second');
  const equal = view([...measured, ...clipped, ...overlap]);
  assert.equal(equal.startWithoutOwnerSeconds, 2400);
  assert.equal(equal.readyWithoutOwnerSeconds, 1800);
  assert.equal(equal.aboveTarget, false);
  const below = replay(linesOf([...measured, ...clipped, ...overlap, ...wait]));
  assert.equal(below.deliveries[0]!.process.readyWithoutOwnerSeconds, 1320);
  assert.doesNotMatch(renderReport(below), /above target/u);
});

test('a router-only review proves findings, no round or effort, and no timings from opening or estimates', () => {
  const [router] = review(2);
  const result = view([
    { ...router!, context: { delivery, role: 'reviewer', client: 'router' } },
    ...span('opened_to_merge', '07:00:00', '09:00:00'),
    ...span('ci_estimated', '08:40:00', '08:45:00'),
  ]);
  assert.equal(result.reviewRounds, null);
  assert.deepEqual(result.findings, { blocker: 0, major: 0, minor: 3 });
  assert.equal(result.roles?.find((role) => role.role === 'reviewer')?.effort, null);
  assert.equal(result.readyToMergeSeconds, null);
  assert.equal(result.aboveTarget, null);
  assert.equal(result.ciSeconds, null);
  assert.equal(result.gaps.ciSeconds, 'ci_estimated_only');
  assert.equal(result.startToMergeSeconds, null);
  assert.equal(result.atStart, null);
});

function workflow(span: string, from: string, to: string) {
  return (['start', 'end'] as const).map((edge) =>
    event(
      'time_span',
      { span, phase: 'ci', activity: 'wait', waitReason: 'ci', edge },
      {
        adapter: 'github-pull',
        context: { delivery },
        at: time(edge === 'start' ? from : to),
      },
    ),
  );
}

test('a workflow observed by the platform, a role or a session contributes its time once', () => {
  const run = workflow('first', '08:56:00', '08:58:00');
  const role = span('ci', '08:56:00', '08:58:00');
  const client = role.map((edge) =>
    event('time_span', edge.payload, {
      adapter: 'toy-client',
      context: { delivery, session },
      at: edge.occurredAt,
    }),
  );
  for (const events of [run, role, [...run, ...role], [...client, ...role, ...run]]) {
    const result = view(events);
    assert.equal(result.ciSeconds, 120);
    assert.equal(result.secondsByPhase?.ci, 120);
    assert.equal(result.gaps.ciSeconds, undefined);
  }
  const legacy = reportVersion2(replay(linesOf([...run, ...role])));
  assert.equal(legacy.deliveries[0]!.time.secondsByPhase.ci, 240);
});

test('parallel workflows count the union and disjoint workflows count both intervals', () => {
  const run = workflow('first', '08:40:00', '08:45:00');
  const parallel = workflow('second', '08:43:00', '08:48:00');
  const disjoint = workflow('second', '08:46:00', '08:51:00');
  assert.equal(view([...parallel, ...run]).ciSeconds, 8 * 60);
  assert.equal(view([...run, ...disjoint]).ciSeconds, 10 * 60);
  assert.equal(view([...run, ...workflow('inside', '08:41:00', '08:42:00')]).ciSeconds, 5 * 60);
});

test('coverage distinguishes an estimate, an incomplete workflow and a measured completion', () => {
  const run = workflow('first', '08:40:00', '08:45:00');
  const open = workflow('second', '08:44:00', '08:48:00')[0]!;
  const estimate = span('ci_estimated', '08:46:00', '08:51:00');
  const partial = replay(linesOf([...run, ...estimate]));
  assert.equal(partial.deliveries[0]!.process.ciSeconds, 300);
  assert.equal(partial.deliveries[0]!.process.gaps.ciSeconds, 'ci_partly_estimated');
  assert.match(renderReport(partial), /Measured CI 300 s .*ci_partly_estimated/u);
  assert.equal(view([open]).ciSeconds, null);
  assert.equal(view([...run, open]).gaps.ciSeconds, 'ci_incomplete');
  assert.equal(view([...run, open, ...estimate]).gaps.ciSeconds, 'ci_incomplete_and_estimated');
});

test('multiple landings identify no single endpoint, size or merge state', () => {
  const lines = linesOf(measured);
  const merges = [
    merge,
    { ...merge, commit: head, base: commit, pullRequest: 8, mergedAt: time('09:15:00') },
  ];
  const facts = analysisOf(lines, history, merges).deliveries[0]!.processFacts;
  assert.equal(facts.mergedAt, null);
  const result = replay(lines, history, merges).deliveries[0]!.process;
  assert.equal(result.startToMergeSeconds, null);
  assert.equal(result.gaps.startToMergeSeconds, 'merge_unknown');
  assert.equal(result.size, null);
  assert.equal(result.gaps.size, 'git_size_unavailable');
  assert.equal(result.atMerge, null);
  assert.equal(result.gaps.atMerge, 'process_state_unavailable');
});

test('the hand calculation without a merge retains the independent ready and CI evidence', () => {
  const lines = linesOf([...measured.filter((item) => item !== landed), ...wait]);
  const result = replay(lines, history, []).deliveries[0]!.process;
  assert.equal(result.readyToMergeSeconds, 2400);
  assert.equal(result.readyWithoutOwnerSeconds, 1920);
  assert.equal(result.ciSeconds, 120);
  for (const key of ['startToMergeSeconds', 'startWithoutOwnerSeconds'] as const) {
    assert.equal(result[key], null);
    assert.equal(result.gaps[key], 'merge_unknown');
  }
  assert.equal(result.atMerge, null);
  assert.equal(result.size, null);
});

test('a start after landing leaves both start durations and the start state unknown', () => {
  const result = view([...span('delivery', '09:01:00', '09:02:00'), previous, landed, ...wait]);
  assert.equal(result.startToMergeSeconds, null);
  assert.equal(result.startWithoutOwnerSeconds, null);
  assert.equal(result.gaps.startToMergeSeconds, 'start_after_merge');
  assert.equal(result.atStart, null);
  assert.deepEqual(result.atMerge, after);
});

test('first-parent neighbours must bracket work start by observed landing time', () => {
  const middle = { commit: head, groups: { rules: sha256('middle') }, size };
  const revisions = [history[0]!, middle, history[1]!];
  const committedEarlier: ObserverEvent = {
    schemaVersion: 2,
    kind: 'merge',
    source: { ...source('git-merge'), formatVersion: 'git-1' },
    stream: 'operational',
    eventId: sha256('committed earlier'),
    occurredAt: time('06:00:00'),
    observedAt,
    context: { delivery: 'TOY.2' },
    payload: {
      delivery: 'TOY.2',
      commit: head,
      tree: base,
      base,
      pullRequest: 8,
      repository: null,
    },
  };
  const early = landing('TOY.2', head, '07:30:00');
  const late = landing('TOY.2', head, '08:30:00');
  const startState = (...evidence: ObserverEvent[]) =>
    replay(linesOf([...work, landed, committedEarlier, ...evidence]), revisions).deliveries[0]!
      .process;
  assert.deepEqual(startState(late, previous).atStart, before);
  assert.deepEqual(startState(previous, early).atStart, { commit: head, groups: middle.groups });
  const pending = replay(linesOf([...work, previous, late]), revisions, []).deliveries[0]!.process;
  assert.deepEqual(pending.atStart, before);
  assert.equal(pending.atMerge, null);
  for (const evidence of [[previous], [late], [previous, early, late]]) {
    const result = startState(...evidence);
    assert.equal(result.atStart, null);
    assert.equal(result.gaps.atStart, 'landing_time_unknown');
    assert.deepEqual(result.atMerge, after);
  }
});

test('missing Git, operation and review evidence has explicit gaps, no count comes from siblings or a cut', () => {
  const events = [{ cut: 'plan' }, { cut: 'plan', delivery: 'TOY.2' }].map((context) =>
    event(
      'amendment',
      { cut: 'plan', class: 'avoidable', subject: 'late_question' },
      { adapter: 'observe-emit', context },
    ),
  );
  const result = replay(linesOf(events), []).deliveries[0]!.process;
  for (const key of [
    'amendments',
    'interventionsByClass',
    'size',
    'roles',
    'reviewRounds',
    'findings',
    'secondsByPhase',
    'waitSecondsByReason',
    'atStart',
    'atMerge',
  ] as const) {
    assert.equal(result[key], null, key);
    assert.ok(result.gaps[key], key);
  }
});

test('conflicting counts for one result and conflicting rounds do not depend on arrival order', () => {
  const pair = review(2);
  const verdict = pair[1]!;
  assert.ok(
    verdict.kind === 'review_outcome' &&
      verdict.schemaVersion === 2 &&
      verdict.payload.operation === 'review' &&
      verdict.payload.status === 'finished',
  );
  const different = {
    ...verdict,
    eventId: sha256('different'),
    payload: { ...verdict.payload, findings: { blocker: 0, major: 0, minor: 9 } },
  };
  for (const events of [
    [...pair, different],
    [different, ...pair],
  ]) {
    const result = view(events);
    assert.equal(result.findings, null);
    assert.equal(result.gaps.findings, 'conflicting_findings');
    assert.equal(result.reviewRounds, 1);
  }
  const changed = { ...different, payload: { ...verdict.payload, round: 3 } };
  const conflict = view([...pair, changed]);
  assert.equal(conflict.reviewRounds, null);
  assert.equal(conflict.gaps.reviewRounds, 'conflicting_rounds');
  assert.deepEqual(conflict.findings, verdict.payload.findings);
  // A conflicting event id drops both readings before the process view sees either.
  const refused = view([verdict, { ...different, eventId: verdict.eventId }]);
  assert.equal(refused.findings, null);
  assert.equal(refused.roles, null);
});

test('the size input cannot carry a path or text, and a binary change leaves only its file count', () => {
  const binary = { ...history[1]!, size: { files: 1, additions: null, deletions: null } };
  const result = replay([], [history[0]!, binary]).deliveries[0]!.process;
  assert.deepEqual(result.size, binary.size);
  assert.equal(result.gaps['size.additions'], 'binary_change');
  assert.equal(result.gaps['size.deletions'], 'binary_change');
  for (const extra of [
    { groups: { 'a/path': sha256('toy') } },
    { groups: { rules: 'some words' } },
    { size: { files: -1, additions: 0, deletions: 0 } },
    { size: { files: 1, additions: 2, deletions: 3, path: 'a/path' } },
  ])
    assert.throws(() => replay([], [{ ...binary, ...extra } as never]), TypeError);
});

test('the version 2 projection retains all previous fields and omits the process section', () => {
  const report = replay(linesOf(measured));
  const legacy = reportVersion2(report);
  const v3 = reportVersion3(report);
  assert.equal(v3.format, 'temrax-observation-report/3');
  assert.ok(!('timing' in v3));
  assert.ok(!('timing' in legacy));
  assert.ok(!('architect' in v3.deliveries[0]!.costShares));
  assert.ok(!('worker' in v3.deliveries[0]!.costByPart));
  assert.match(renderReport(v3), /## .process./u);
  const { processComparisons: _comparisons, ...oldSections } = v3;
  const { process: _process, ...previous } = v3.deliveries[0]!;
  assert.deepEqual(JSON.parse(reportJson(legacy)), {
    ...oldSections,
    format: 'temrax-observation-report/2',
    deliveries: [previous],
  });
  assert.doesNotMatch(renderReport(legacy), /## `process`|toy-reviewer/u);
});

function timed(phase: 'review' | 'gate' | 'group_ci', run: string, start: string, end: string) {
  const review = phase === 'review';
  return (['start', 'end'] as const).map((edge) =>
    event(
      'time_span',
      {
        span: review ? '1-' + run.slice(0, 60) : run,
        phase,
        edge,
        activity: 'work',
        waitReason: null,
      },
      {
        adapter: review ? 'review-timing' : 'group-timing',
        context: { delivery, run },
        at: time(edge === 'start' ? start : end),
      },
    ),
  );
}

function companion(events: readonly TeamEvent[]) {
  const facts = new Map(events.map((item) => [item.eventId, item]));
  const report = teamReport(
    { people: new Map([['first', { account: 'First', facts, gaps: [] }]]), gaps: [] },
    {
      stream: 'operational',
      observedAt,
      deliveries: [{ delivery, merges: [merge] }],
      predicate: mergedWithRouterApprovalPredicate,
    },
  );
  assert.equal(report.schemaVersion, 2);
  return report.timing.totals;
}

// Independent counts and elapsed seconds. The work window is 3600 s. The two
// review clocks overlap by 300 s and the two gate clocks coincide for 600 s.
function coverageOracle(result: { ci: PhaseTime; review: PhaseTime; time: DeliveryView['time'] }) {
  assert.deepEqual(result.ci, { seconds: 120, expected: 2, covered: 1, gap: 'partial' });
  assert.deepEqual(result.review, { seconds: 600, expected: 1, covered: 1, gap: null });
  const { secondsByPhase, timeShares } = result.time;
  assert.deepEqual([secondsByPhase.review, secondsByPhase.gate], [900, 600]);
  assert.deepEqual([timeShares.review, timeShares.gate], [250000, 166667]);
}

test('the same review, missing workflow and overlapping clocks in private and team reports', () => {
  const blocked = event(
    'review_outcome',
    {
      operation: 'review',
      status: 'blocked',
      result: sha256('blocked'),
      verdict: null,
      findings: null,
    },
    { adapter: 'router-result', context: { delivery, client: 'router' } },
  );
  const second = sha256('second CI attempt');
  const gap = event(
    'gap',
    { dimension: 'time', reason: 'missing_time', records: 1 },
    { adapter: 'group-ci-gap', context: { delivery, run: second } },
  );
  const jobs = [
    ...work,
    ...review(2),
    blocked,
    ...timed('review', sha256('result-2'), '08:00:00', '08:10:00'),
    ...timed('gate', sha256('gate'), '08:20:00', '08:30:00'),
    ...timed('group_ci', sha256('first CI attempt'), '08:01:00', '08:03:00'),
    gap,
    gap,
  ];
  const lines = linesOf([
    ...jobs,
    ...span('review', '08:05:00', '08:15:00'),
    ...span('gate', '08:20:00', '08:30:00'),
  ]);
  const local = replay(lines);
  const facts = teamFacts('First', 'operational', lines, new Map());
  assert.ok(
    facts.some((e) => e.kind === 'review_outcome' && e.payload.result === blocked.payload.result),
  );
  const team = companion(facts);
  assert.deepEqual(team, local.timing.totals);
  const result = { ci: team.group_ci, review: team.review, time: local.deliveries[0]!.time };
  for (const version of [local, reportVersion3(local), reportVersion2(local)])
    coverageOracle({ ...result, time: version.deliveries[0]!.time });
  assert.equal(local.deliveries[0]!.process.secondsByPhase?.review, 900);
  for (const mutate of [
    (copy: typeof result) => Object.assign(copy.ci, { expected: 1, gap: null }),
    (copy: typeof result) => Object.assign(copy.review, { expected: 2, gap: 'partial' }),
    (copy: typeof result) => Object.assign(copy.time.secondsByPhase, { review: 1200, gate: 1200 }),
  ]) {
    const copy = structuredClone(result);
    mutate(copy);
    assert.throws(() => coverageOracle(copy), assert.AssertionError);
  }

  const finished = timed('group_ci', second, '08:10:00', '08:12:00');
  const complete = linesOf([...finished, ...jobs].reverse());
  const twin = replay(complete);
  assert.deepEqual(twin.timing.totals.group_ci, {
    seconds: 240,
    expected: 2,
    covered: 2,
    gap: null,
  });
  assert.ok(!twin.gaps.some((g) => g.adapter === 'group-ci-gap'));
  // The earlier gap stays on the append-only ref. A later reading covers the same attempt.
  assert.deepEqual(
    companion([...facts, ...teamFacts('First', 'operational', complete, new Map())]),
    twin.timing.totals,
  );
  const disjoint = replay(
    linesOf([
      ...jobs,
      ...span('review', '08:40:00', '08:50:00'),
      ...span('gate', '08:40:00', '08:50:00'),
    ]),
  );
  for (const version of [disjoint, reportVersion3(disjoint), reportVersion2(disjoint)]) {
    const { secondsByPhase, timeShares } = version.deliveries[0]!.time;
    assert.deepEqual([secondsByPhase.review, secondsByPhase.gate], [1200, 1200]);
    assert.deepEqual([timeShares.review, timeShares.gate], [333333, 333333]);
  }
  const absent = linesOf([...review(2), blocked, gap]);
  const unknown = companion(teamFacts('First', 'operational', absent, new Map()));
  assert.deepEqual(unknown, replay(absent).timing.totals);
  for (const phase of [unknown.review, unknown.group_ci])
    assert.deepEqual(phase, { seconds: null, expected: 1, covered: 0, gap: 'missing_time' });
  assert.equal(companion(facts.filter((e) => e.kind === 'review_outcome')).review.expected, null);
});
