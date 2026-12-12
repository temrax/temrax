// REQ-OBS-014. A mixed journal with a hand-counted delivery and its missing-evidence twins.
import assert from 'node:assert/strict';
import test from 'node:test';
import { bundledCatalog } from '@temrax/pricing';
import type { ObserverEvent } from '@temrax/schema/observer-event';
import {
  analyze,
  buildReport,
  journalLines,
  mergedWithRouterApprovalPredicate,
  renderReport,
  reportJson,
  reportVersion2,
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
const history: ProcessRevision[] = [
  { ...before, at: Date.parse(time('07:00:00')), size: { files: 1, additions: 3, deletions: 0 } },
  { ...after, at: Date.parse(time('09:00:00')), size },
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

function review(round: number): ObserverEvent[] {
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

const work = span('delivery', '08:00:00', '09:00:00');
const ready = span('ready_to_merge', '08:20:00', '09:00:00');
const wait = span('owner', '08:30:00', '08:38:00');
const measured = [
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

function replay(lines: readonly string[], revisions: readonly ProcessRevision[] = history) {
  const analysis = analyze({
    journalLines: lines,
    attribution: { attributed: [{ eventId: author.eventId, unit: { delivery, role: 'author' } }] },
    deliveries: [
      {
        delivery,
        merges: [
          { delivery, commit, tree: head, base, pullRequest: 7, mergedAt: time('09:00:00') },
        ],
      },
    ],
    history: revisions,
    predicate: mergedWithRouterApprovalPredicate,
    catalog: bundledCatalog,
    expectedSources: [],
  });
  return buildReport({
    analysis,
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
    gaps: {},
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
  assert.equal(result.startToMergeSeconds, null);
  assert.equal(result.atStart, null);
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
  const { process: _process, ...previous } = report.deliveries[0]!;
  assert.deepEqual(JSON.parse(reportJson(legacy)), {
    ...report,
    format: 'temrax-observation-report/2',
    deliveries: [previous],
  });
  assert.doesNotMatch(renderReport(legacy), /## `process`|toy-reviewer/u);
});
