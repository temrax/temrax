// Hand calculations for REQ-OBS-015. The inputs include the landings outside each window.
import assert from 'node:assert/strict';
import test from 'node:test';
import { checkCatalog } from '@temrax/pricing';
import type { ObserverEvent } from '@temrax/schema/observer-event';
import {
  analyze,
  buildReport,
  defaultPredicate,
  journalLines,
  processChanges,
  renderReport,
  reportJson,
  reportVersion2,
  type ProcessRevision,
} from '../src/index.ts';
import { event, sha256, tokens } from './support/events.ts';

const clock = { stream: 'operational', observedAt: '2030-02-01T00:00:00Z' } as const;
const catalog = checkCatalog({
  schemaVersion: 1,
  models: {
    'toy-author': {
      provider: 'anthropic',
      inputPerMillion: 1,
      outputPerMillion: 5,
      reasoningPerMillion: 5,
      cachedInputPerMillion: 0.1,
      cacheWrite5mPerMillion: 1.25,
      cacheWrite1hPerMillion: 2,
      source: 'https://example.invalid/prices',
      retrievedAt: '2030-01-01',
    },
  },
});
const name = (n: number) => `TOY.${n}`;
const commit = (n: number) => sha256(name(n)).slice(0, 40);
const at = (n: number, secondsBefore = 0) =>
  new Date(Date.UTC(2030, 0, n, 12, 0, -secondsBefore)).toISOString();
const landings = Array.from({ length: 12 }, (_, index) => {
  const n = index + 1;
  return {
    delivery: name(n),
    pullRequest: n,
    commit: commit(n),
    base: commit(n - 1),
    tree: sha256(`tree-${n}`).slice(0, 40),
    mergedAt: at(n),
  };
});

function history(second: 'rules' | 'pin' = 'pin'): ProcessRevision[] {
  return Array.from({ length: 13 }, (_, n) => ({
    commit: commit(n),
    groups: {
      rules: n < 6 ? null : sha256(second === 'rules' && n >= 8 ? 'new' : 'old'),
      pin: second === 'pin' && n >= 8 ? sha256('pin') : null,
    },
    size: n ? { files: 1, additions: 1, deletions: 0 } : null,
  }));
}

function point(adapter: string, phase: string, span: string, time: string) {
  return event(
    'time_span',
    { phase, span, activity: 'work', waitReason: null, edge: 'start' },
    { adapter, at: time },
  );
}

const mark = point('observe-mark', 'mark', 'trial', at(7, 3600 * 12));
const declared = (n: number, size: string) => point('observe-size', `size_${size}`, name(n), at(n));

function measurements(n: number, shift: number): ObserverEvent[] {
  const delivery = name(n);
  function span(phase: string, from: number, to: number) {
    return (['start', 'end'] as const).map((edge) =>
      event(
        'time_span',
        {
          phase,
          span: phase,
          edge,
          ...(phase === 'owner'
            ? ({ activity: 'wait', waitReason: 'owner' } as const)
            : ({ activity: 'work', waitReason: null } as const)),
        },
        { context: { delivery }, at: at(n, edge === 'start' ? from : to) },
      ),
    );
  }
  const rounds = Array.from({ length: (n % 3) + 1 }, (_, i): ObserverEvent => ({
    ...clock,
    schemaVersion: 2,
    kind: 'review_outcome',
    occurredAt: null,
    eventId: sha256(`review-${n}-${i}`),
    context: { delivery, role: 'reviewer' },
    source: {
      adapter: 'review-verdict',
      adapterVersion: 1,
      formatVersion: '1',
      clientVersion: null,
    },
    payload: {
      operation: 'review',
      status: 'finished',
      verdict: 'approve',
      round: i + 1,
      roleState: null,
      record: sha256(`record-${n}-${i}`),
      result: sha256(`result-${n}-${i}`),
      findings: { blocker: 0, major: 0, minor: 0 },
      binding: { repository: sha256('repo'), pullRequest: n, base: commit(n - 1), head: commit(n) },
      profile: {
        id: 'toy',
        provider: 'example',
        family: 'toy',
        model: 'toy-reviewer',
        effort: 'high',
      },
    },
  }));
  // The result of each review was read and shows no usage, so no cost of it is open.
  const results = rounds.map((_, i) =>
    event(
      'review_outcome',
      {
        operation: 'review',
        status: 'finished',
        verdict: 'approve',
        findings: { blocker: 0, major: 0, minor: 0 },
        result: sha256(`result-${n}-${i}`),
      },
      { adapter: 'router-result', context: { delivery, client: 'router' } },
    ),
  );
  return [
    ...span('delivery', 4000, 0),
    ...span('review', 40 * n, 0),
    ...span('ready_to_merge', 1800 + 10 * (n - 9) + 60 * n + shift, 0),
    ...span('owner', 60 * n + 600, 600),
    ...rounds,
    ...results,
    event(
      'usage',
      { provider: 'anthropic', model: 'toy-author', billing: null, tokens: tokens(n * 1000, 0) },
      { adapter: 'claude-transcript', context: { delivery }, at: at(n) },
    ),
  ];
}

function replay(events: ObserverEvent[], revisions = history()) {
  const journal = journalLines(null, events, clock.observedAt, false);
  assert.equal(journal.refused, 0);
  const lines = journal.lines;
  return () => {
    const analysis = analyze({
      journalLines: lines,
      history: revisions,
      attribution: { attributed: [] },
      deliveries: landings
        .toReversed()
        .map((merge) => ({ delivery: merge.delivery, merges: [merge] })),
      predicate: defaultPredicate,
      catalog,
      expectedSources: [],
    });
    return buildReport({
      ...clock,
      analysis,
      journalLines: lines,
      otherStreamEntries: 0,
      run: null,
    });
  };
}

const sizes = landings.map(({ pullRequest: n }) => declared(n, n % 2 ? 's' : 'm'));
const facts = (shift = 0) => landings.flatMap(({ pullRequest: n }) => measurements(n, shift));
const around = (events: ObserverEvent[]) =>
  replay([mark, ...events])().processComparisons.windows[0]!;

test('five on each side of a mark give the hand-calculated medians and replay byte for byte', () => {
  const read = replay([mark, ...facts(), ...sizes, mark]);
  const report = read();
  const { windows } = report.processComparisons;
  assert.equal(windows.length, 1);
  const { before, after, aboveTarget } = windows[0]!;
  assert.deepEqual(before, {
    deliveries: [2, 3, 4, 5, 6].map(name),
    count: 5,
    tooFew: false,
    costUpperUsd: { median: '0.004000000', excluded: 0 },
    workingSeconds: { median: 3760, excluded: 0 },
    readySeconds: { median: 1750, excluded: 0 },
    reviewRounds: { median: 2, excluded: 0 },
    reviewSharePpm: { median: 40000, excluded: 0 },
  });
  assert.deepEqual(after, {
    ...before,
    deliveries: [7, 8, 9, 10, 11].map(name),
    costUpperUsd: { median: '0.009000000', excluded: 0 },
    workingSeconds: { median: 3460, excluded: 0 },
    readySeconds: { median: 1800, excluded: 0 },
    reviewSharePpm: { median: 90000, excluded: 0 },
  });
  assert.equal(aboveTarget, false);
  assert.equal(reportJson(read()), reportJson(report));
  assert.equal(renderReport(read()), renderReport(report));
  assert.match(renderReport(report), /Mark `trial`/u);
  assert.doesNotMatch(renderReport(report), /exceeds 30 minutes/u);
  assert.ok(!('processComparisons' in reportVersion2(report)));
  assert.doesNotMatch(renderReport(reportVersion2(report)), /processComparisons|trial/u);
});

test('unknown owner waits exclude only adjusted times, without filling from a sixth delivery', () => {
  const exceptWait = (through: number) =>
    facts().filter(
      (record) =>
        record.kind !== 'time_span' ||
        record.payload.phase !== 'owner' ||
        !landings.slice(6, through).some((merge) => merge.delivery === record.context.delivery),
    );
  const four = around([...sizes, ...exceptWait(7)]);
  assert.equal(four.after.count, 5);
  assert.deepEqual(four.after.workingSeconds, { median: 3430, excluded: 1 });
  assert.deepEqual(four.after.readySeconds, { median: 1805, excluded: 1 });
  assert.deepEqual(four.after.costUpperUsd, { median: '0.009000000', excluded: 0 });
  assert.equal(four.aboveTarget, true);
  const three = around([...sizes, ...exceptWait(8)]);
  assert.deepEqual(three.after.workingSeconds, { median: 3400, excluded: 2 });
  const two = around([...sizes, ...exceptWait(9)]);
  assert.deepEqual(two.after.workingSeconds, { median: null, excluded: 3 });
  assert.equal(two.aboveTarget, null);
  assert.equal(two.after.tooFew, false);
});

test('a class is never inferred from Git counts, and two deliveries give no figure', () => {
  const report = replay([
    mark,
    ...facts(),
    ...sizes.slice(0, 8),
    declared(9, 'l'),
    declared(10, 's'),
    declared(10, 'm'),
    { ...declared(11, 's'), stream: 'evaluation' },
  ])();
  const { classUnknown, large, windows } = report.processComparisons;
  assert.deepEqual([classUnknown, large], [3, 1]);
  const { before, after, aboveTarget } = windows[0]!;
  assert.equal(before.count, 5);
  assert.deepEqual(after.deliveries, [7, 8].map(name));
  assert.equal(after.tooFew, true);
  assert.equal(aboveTarget, null);
  for (const figure of [
    after.workingSeconds,
    after.readySeconds,
    after.reviewRounds,
    after.costUpperUsd,
    after.reviewSharePpm,
  ])
    assert.deepEqual(figure, { median: null, excluded: 0 });
  assert.match(renderReport(report), /class unknown 3/u);
  assert.match(renderReport(report), /2 \(too few\)/u);
});

test('only a median strictly above the reference produces the hint', () => {
  for (const shift of [-1, 0, 1]) {
    const report = replay([mark, ...sizes, ...facts(shift)])();
    assert.equal(report.processComparisons.windows[0]!.aboveTarget, shift > 0);
    assert.equal(renderReport(report).includes('exceeds 30 minutes'), shift > 0);
  }
});

test('a confirmed landing extends this delivery alone, leaving the working median on Git time', () => {
  const n = 4;
  const delivery = name(n);
  const digest = sha256(`${n}\n${commit(n)}`);
  const landing = {
    ...event(
      'merge',
      { delivery, commit: commit(n) },
      { adapter: 'github-pull', context: { delivery }, at: at(n, -600) },
    ),
    eventId: sha256(['github-pull', digest, 'merge', 'landing'].join('\n')),
  };
  const original = replay([mark, ...facts(), ...sizes])();
  const report = replay([mark, ...facts(), ...sizes, landing])();
  const duration = (r: typeof report) =>
    r.deliveries.find((row) => row.delivery === delivery)!.process.startWithoutOwnerSeconds!;
  assert.equal(duration(report), duration(original) + 600);
  assert.deepEqual(report.processComparisons.windows[0]!.before.workingSeconds, {
    median: 3760,
    excluded: 0,
  });
});

test('a mark uses the matching platform landing, excludes ties and refuses conflicting times', () => {
  const landing = (n: number, time: string) =>
    event(
      'merge',
      { delivery: name(n), commit: commit(n) },
      {
        adapter: 'github-pull',
        context: { delivery: name(n) },
        at: time,
      },
    );
  const same = mark.occurredAt!;
  const above = same.replace('.000Z', '.000000001Z');
  const window = around([
    ...sizes,
    landing(6, above),
    landing(7, same),
    landing(8, at(8)),
    landing(8, at(9)),
  ]);
  assert.deepEqual(window.before.deliveries, [1, 2, 3, 4, 5].map(name));
  assert.deepEqual(window.after.deliveries, [6, 9, 10, 11, 12].map(name));
});

test('a different source or stream and a conflicting mark cannot create a comparison', () => {
  const other = point('toy-client', 'mark', 'trial', at(7));
  const conflict = { ...mark, occurredAt: at(8) };
  const report = replay([
    mark,
    conflict,
    other,
    { ...mark, eventId: sha256('other'), stream: 'evaluation' },
  ])();
  assert.equal(report.journal.conflictingEventIds, 1);
  assert.deepEqual(report.processComparisons.windows, []);
});

test('a missing cost and a missing round leave independent counts beside the medians', () => {
  const records = facts().filter(
    (item) =>
      !(item.kind === 'usage' && item.context.delivery === name(8)) &&
      !(
        item.kind === 'review_outcome' &&
        [name(7), name(9), name(10)].includes(item.context.delivery!)
      ),
  );
  const { after } = around([...sizes, ...records]);
  assert.deepEqual(after.costUpperUsd, { median: '0.009500000', excluded: 1 });
  assert.deepEqual(after.reviewRounds, { median: null, excluded: 3 });
  assert.deepEqual(after.reviewSharePpm, { median: 90000, excluded: 0 });
});

test('only a shared group inside the window overlaps, even when the second landing has class L', () => {
  for (const group of ['rules', 'pin'] as const) {
    const revisions = history(group);
    const changes = processChanges(revisions, landings, clock);
    const report = replay(
      [...changes, ...sizes.filter((_, i) => i !== 7), declared(8, 'l')],
      revisions,
    )();
    const { windows } = report.processComparisons;
    assert.equal(windows.length, 2);
    assert.deepEqual(windows[0]!.before.deliveries, [1, 2, 3, 4, 5].map(name));
    assert.deepEqual(windows[0]!.after.deliveries, [7, 9, 10, 11, 12].map(name));
    assert.deepEqual(
      windows.map((window) => window.overlapped),
      [group === 'rules', group === 'rules'],
    );
    assert.equal(renderReport(report).includes('overlapped'), group === 'rules');
  }
  const revisions = history('rules');
  const outside = revisions.map((revision, i) =>
    i >= 8 && i < 12 ? { ...revision, groups: revisions[6]!.groups } : revision,
  );
  const changes = processChanges(outside, landings, clock);
  const first = replay([...sizes, ...changes], outside)().processComparisons.windows[0]!;
  assert.equal(first.overlapped, false);
  assert.deepEqual(first.after.deliveries, [7, 8, 9, 10, 11].map(name));
});
