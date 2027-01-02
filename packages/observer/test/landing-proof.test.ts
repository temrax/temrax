import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { readObserverEvent } from '@temrax/schema/observer-event';
import type { DeliveryProof } from '@temrax/schema/governance';
import * as observer from '../src/index.ts';
import { git, MAIN, toy } from './support/deliveries.ts';
import { reviewRound, sha256 } from './support/events.ts';

const at = (minute: number) => '2026-01-02T10:' + String(minute).padStart(2, '0') + ':00.000Z';
const verify = '2'.repeat(64);
const proof = (subject: DeliveryProof['subject']): DeliveryProof => ({
  schemaVersion: 1,
  kind: 'delivery-proof',
  subject,
  verify,
  review: null,
  criteria: [
    {
      id: 'stock',
      in: null,
      text: 'remaining',
      expected: '2',
      state: 'proven',
      by: 'test',
      reason: null,
      named: 'before',
      changed: null,
    },
  ],
  none: null,
  unreadable: 0,
});

function handoff(t: TestContext, extra: boolean, count = 1, criteriaFirst = false) {
  const repo = toy(t);
  const { repository } = repo;
  const rev = (ref: string) => git(repository, null, 'rev-parse', ref).trim();
  const base = rev('HEAD');
  const feature = repo.worktree('work', 'feature', at(1));
  if (criteriaFirst)
    git(feature, at(1), 'commit', '--allow-empty', '-qm', 'Criterion stock: remaining => 2');
  repo.commitIn(feature, at(2), 'stock', '2\n', 'Update stock');
  if (count === 2) repo.commitIn(feature, at(2), 'tax', '1\n', 'Update tax');
  const head = rev('feature');
  const tree = rev('feature^{tree}');
  const record = proof({ base, head, tree });
  const decision = {
    pullRequest: 7,
    head,
    digest: '3'.repeat(64),
    decidedAt: at(3),
    merge: { base, tree, verify, reviewed: false },
  };
  git(repository, null, 'update-ref', 'refs/pull/7/head', head);
  if (extra) git(feature, at(4), 'commit', '--allow-empty', '-qm', 'Criterion price: total => 4');
  const read = () => observer.readMainLine(repository, { main: MAIN, idPattern: null }, [decision]);
  return { repo, read, record, rev, head };
}

test('only the decision identifies the green run in the second of a squash', async (t) => {
  const { repo, record, read, rev, head } = handoff(t, false);
  const { base } = record.subject;
  const landed = repo.squash('feature', at(5), 'Update stock (#7)');
  const landing = (await read()).merges[0]!;
  const plain = (await observer.readMainLine(repo.repository, { main: MAIN, idPattern: null }))
    .merges[0]!;
  assert.equal(plain.decision, undefined);
  git(repo.repository, at(5), 'commit', '--allow-empty', '-qm', 'Later work');
  const empty = rev('HEAD');
  repo.write(at(5), 'stock', '3\n', 'Change after landing');
  const changed = rev('HEAD');
  repo.write(at(5), 'stock', '2\n', 'Restore the same files');
  const restored = rev('HEAD');
  const facts = { delivery: '7', merges: [plain] };
  const reviews = reviewRound(3, '7', at(4), base, head);
  const run = (candidate: string, occurredAt: string, status = 'passed') =>
    readObserverEvent(
      JSON.stringify({
        schemaVersion: 2,
        kind: 'verification_outcome',
        stream: 'operational',
        occurredAt,
        observedAt: at(6),
        eventId: sha256(candidate + occurredAt + status),
        source: {
          adapter: 'verify-result',
          adapterVersion: 1,
          formatVersion: '1',
          clientVersion: null,
        },
        context: { delivery: '7', client: 'verify' },
        payload: {
          candidate,
          tree: rev(candidate + '^{tree}'),
          base,
          run: sha256(occurredAt + candidate),
          mode: 'required',
          complete: true,
          gateValid: true,
          status,
        },
      }),
    );
  const red = run(head, at(4), 'failed');
  for (const candidate of [head, landed, empty, changed, restored]) {
    for (const time of [at(5), '2026-01-02T10:05:00.731Z']) {
      const tied = run(candidate, time);
      assert.deepEqual(
        observer.defaultPredicate.judge(facts, [red, tied, ...reviews]).reasons,
        ['verification_not_green'],
        candidate,
      );
    }
  }
  const tied = run(head, at(5));
  assert.deepEqual(observer.defaultPredicate.judge(facts, [tied, ...reviews]).reasons, [
    'verification_missing',
    'review_missing',
  ]);
  assert.equal(
    observer.defaultPredicate.judge({ delivery: '7', merges: [landing] }, [tied, ...reviews])
      .checked,
    true,
  );
  const rerun = { ...record, verify: '8'.repeat(64) };
  const proofFor = (...proofs: (typeof record)[]) =>
    observer.landingProof(landing, {
      proofs,
      heads: new Map([[landed, head]]),
      since: at(2),
      unreadable: false,
    });
  assert.equal(proofFor(rerun)?.state, 'open');
  assert.deepEqual(proofFor(rerun, record), { state: 'verified', record });
});

for (const extra of [false, true]) {
  const name = extra ? 'after one more criterion in an empty commit' : 'as handed over';
  test('a merge commit takes its second parent ' + name, async (t) => {
    const { repo, read, record, rev } = handoff(t, extra);
    git(
      repo.repository,
      at(5),
      'merge',
      '--no-ff',
      '--quiet',
      '-m',
      'Merge pull request #7 from owner/feature',
      'feature',
    );
    const { merges, witnessedHeads } = await read();
    const merge = merges.at(-1)!;
    assert.equal(merge.decision?.head, record.subject.head);
    assert.equal(witnessedHeads?.get(merge.commit), rev('feature'));
    const result = observer.landingProof(merge, {
      proofs: [record],
      since: at(3),
      unreadable: false,
      heads: witnessedHeads,
    });
    assert.deepEqual(
      result,
      extra ? { state: 'open', reason: 'other_head', record: null } : { state: 'verified', record },
    );
  });
  test('a squash needs its timeline ' + name, async (t) => {
    const { repo, read, record, rev } = handoff(t, extra);
    const commit = repo.squash('feature', at(5), 'Update stock (#7)');
    const { merges, witnessedHeads } = await read();
    const merge = merges.at(-1)!;
    assert.equal(merge.commit, commit);
    assert.equal(merge.decision?.head, record.subject.head);
    assert.equal(witnessedHeads.has(commit), false);
    const facts = { proofs: [record], since: at(3), unreadable: false, heads: witnessedHeads };
    assert.deepEqual(observer.landingProof(merge, facts), {
      state: 'open',
      reason: 'head_unknown',
      record: null,
    });
    const result = observer.landingProof(merge, {
      ...facts,
      heads: new Map([[commit, rev('feature')]]),
    });
    assert.deepEqual(
      result,
      extra ? { state: 'open', reason: 'other_head', record: null } : { state: 'verified', record },
    );
  });
}

// A rewritten row can look complete even though an extra empty commit disappeared.
// It locates a landing, but only the timeline tells us which head reached the button.
for (const count of [1, 2]) {
  for (const extra of [false, true]) {
    test(
      'Rebase and merge with ' +
        count +
        (count === 1 ? ' work commit ' : ' work commits ') +
        (extra ? 'omits the later criterion' : 'as handed over'),
      async (t) => {
        const { repo, read, record, rev, head } = handoff(t, extra, count);
        const { repository } = repo;
        const row = git(
          repository,
          null,
          'log',
          '--reverse',
          '--format=%T %s',
          record.subject.base + '..' + head,
        )
          .trim()
          .split('\n');
        assert.equal(row.length, count);
        for (const step of row) {
          const [tree, ...words] = step.split(' ');
          const copy = git(
            repository,
            at(5),
            'commit-tree',
            tree!,
            '-p',
            rev('main'),
            '-m',
            words.join(' '),
          ).trim();
          git(repository, null, 'update-ref', MAIN, copy);
        }
        const { merges, witnessedHeads } = await read();
        assert.equal(merges.length, 1);
        const landing = merges[0]!;
        assert.equal(landing.decision?.head, head);
        const local = { proofs: [record], since: at(3), unreadable: false, heads: witnessedHeads };
        assert.deepEqual(observer.landingProof(landing, local), {
          state: 'open',
          reason: 'head_unknown',
          record: null,
        });
        const timeline = { ...local, heads: new Map([[landing.commit, rev('feature')]]) };
        assert.deepEqual(
          observer.landingProof(landing, timeline),
          extra
            ? { state: 'open', reason: 'other_head', record: null }
            : { state: 'verified', record },
        );
      },
    );
  }
}

test('Rebase and merge retaining the extra commit cannot inherit a proof', async (t) => {
  const { repo, read, record, rev } = handoff(t, true);
  for (const message of ['Update stock', 'Criterion price: total => 4']) {
    const copy = git(
      repo.repository,
      at(5),
      'commit-tree',
      record.subject.tree,
      '-p',
      rev('main'),
      '-m',
      message,
    ).trim();
    git(repo.repository, null, 'update-ref', MAIN, copy);
  }
  const { merges, witnessedHeads } = await read();
  assert.ok(![...witnessedHeads.values()].includes(record.subject.head));
  const local = { proofs: [record], since: at(3), unreadable: false, heads: witnessedHeads };
  for (const landing of merges)
    assert.notEqual(observer.landingProof(landing, local)?.state, 'verified');
});

const subject = { base: 'a'.repeat(40), head: 'b'.repeat(40), tree: 'c'.repeat(40) };
const good = proof(subject);
const merge: observer.DeliveryMerge = {
  delivery: '7',
  commit: 'd'.repeat(40),
  base: subject.base,
  tree: subject.tree,
  mergedAt: at(5),
  pullRequest: 7,
  decision: { base: subject.base, head: subject.head, headOnMain: true, verify, level: 'tests' },
};
const facts: observer.ProofFacts = {
  proofs: [good],
  since: at(3),
  unreadable: false,
  heads: new Map([[merge.commit, subject.head]]),
};
const queue = { ...merge, decision: { ...merge.decision!, verify: null, level: null } };

test('the run, head and landed tree belong to the same decision', () => {
  const result = (change: observer.DeliveryMerge, proofs = [good]) =>
    observer.landingProof(change, { ...facts, proofs });
  const second = { ...good, verify: '7'.repeat(64) };
  assert.deepEqual(result(merge, [second]), { state: 'open', reason: 'no_record', record: null });
  assert.deepEqual(result(merge, [second, good]), { state: 'verified', record: good });
  assert.deepEqual(result({ ...queue, tree: 'f'.repeat(40) }), {
    state: 'open',
    reason: 'no_record',
    record: null,
  });
  assert.equal(result(queue)?.state, 'verified');
  const direct = { ...merge, commit: subject.head, pullRequest: null };
  assert.equal(result(direct)?.state, 'verified');
  assert.notEqual(result(direct, [proof({ ...subject, head: merge.commit })])?.state, 'verified');
});

test('every matching record counts, including a review that missed the request', () => {
  const open = { ...good, unreadable: 1, verify: 'e'.repeat(64) };
  const checked = { ...good, review: { request: true }, verify: open.verify };
  const missed = { ...good, review: { request: false } };
  const result = (...proofs: DeliveryProof[]) => observer.landingProof(queue, { ...facts, proofs });
  for (const pair of [
    [open, good],
    [good, open],
  ])
    assert.deepEqual(result(...pair), { state: 'open', reason: 'criteria_open', record: open });
  assert.equal(result(good, checked)?.state, 'verified');
  assert.equal(result(checked)?.state, 'verified');
  assert.deepEqual(result(missed), {
    state: 'open',
    reason: 'review_without_request',
    record: missed,
  });
  assert.deepEqual(observer.landingProof(merge, { ...facts, proofs: [missed] }), result(missed));
});

test('proofs do not change undecided landings or older history without a record', () => {
  const { decision, ...undecided } = merge;
  assert.equal(observer.landingProof(undecided, facts), null);
  for (const since of [null, at(6)])
    assert.equal(observer.landingProof(merge, { ...facts, proofs: [], since }), null);
  assert.deepEqual(observer.landingProof(merge, { ...facts, proofs: [] }), {
    state: 'open',
    reason: 'no_record',
    record: null,
  });
  assert.deepEqual(observer.landingProof(merge, { ...facts, proofs: [], unreadable: true }), {
    state: 'open',
    reason: 'records_unreadable',
    record: null,
  });
  assert.equal(observer.landingProof(merge, { ...facts, unreadable: true })?.state, 'verified');
});

test('a proven criterion is needed and only dropped criteria may be left beside it', () => {
  const proven = good.criteria[0]!;
  const open = {
    ...proven,
    id: 'tax',
    text: null,
    expected: null,
    state: 'open' as const,
    by: null,
    reason: 'not observed',
  };
  const dropped = { ...open, state: 'dropped' as const };
  const check = (record: DeliveryProof, reason: observer.OpenLanding) =>
    assert.deepEqual(observer.landingProof(merge, { ...facts, proofs: [record] }), {
      state: 'open',
      reason,
      record,
    });
  check({ ...good, criteria: [] }, 'no_criteria');
  check({ ...good, criteria: [], none: 'no checks' }, 'no_criteria');
  check({ ...good, criteria: [dropped] }, 'no_criteria');
  check({ ...good, criteria: [open] }, 'criteria_open');
  check({ ...good, criteria: [proven, open] }, 'criteria_open');
  check({ ...good, unreadable: 1 }, 'criteria_open');
  const record = { ...good, criteria: [proven, dropped] };
  assert.deepEqual(observer.landingProof(merge, { ...facts, proofs: [record] }), {
    state: 'verified',
    record,
  });
});

test('a confirmed direct update witnesses the commit at the named project', async (t) => {
  const { repo, record } = handoff(t, false);
  const { repository } = repo;
  const { base, head, tree } = record.subject;
  git(repository, null, 'remote', 'add', 'origin', 'https://example.invalid/team/repo.git');
  git(repository, null, 'update-ref', MAIN, head);
  const direct = {
    pullRequest: null,
    head,
    merge: { base, tree, verify, reviewed: false },
    digest: '3'.repeat(64),
    decidedAt: at(3),
    target: 'main',
    project: { host: 'example.invalid', port: null, path: 'team/repo' },
  };
  const { merges, witnessedHeads } = await observer.readMainLine(
    repository,
    { main: MAIN, idPattern: null },
    [],
    [direct],
  );
  assert.equal(merges.length, 1);
  assert.equal(merges[0]!.pullRequest, null);
  assert.equal(witnessedHeads.get(head), head);
  const directFacts = { ...facts, heads: witnessedHeads, proofs: [record] };
  assert.deepEqual(observer.landingProof(merges[0]!, directFacts), { state: 'verified', record });
  const other = proof({ ...record.subject, head: base });
  assert.deepEqual(observer.landingProof(merges[0]!, { ...directFacts, proofs: [other] }), {
    state: 'open',
    reason: 'other_head',
    record: null,
  });
});

test('the queue supplies a decision for the landed tree, never a witness for a squash', () => {
  const { decision, ...landing } = merge;
  const event = readObserverEvent(
    JSON.stringify({
      schemaVersion: 2,
      stream: 'operational',
      occurredAt: null,
      observedAt: at(6),
      kind: 'gate_decision',
      eventId: '1'.repeat(64),
      source: {
        adapter: 'gate-queue',
        adapterVersion: 1,
        formatVersion: 'queue-run-1',
        clientVersion: null,
      },
      context: { delivery: '7', run: '2'.repeat(64) },
      payload: {
        origin: 'queue',
        group: landing.commit,
        attempt: 1,
        digest: '3'.repeat(64),
        subject: { repository: '4'.repeat(64), pullRequest: 7, ...subject },
        effectLevel: 'observing',
        decision: 'would-merge',
        reasonCount: 0,
      },
    }),
  );
  const deliveries = [{ delivery: '7', merges: [landing] }];
  const { lines, refused } = observer.journalLines(null, [event], at(6), false);
  assert.equal(refused, 0);
  assert.equal(observer.proofsByLanding(deliveries, facts).size, 0);
  assert.deepEqual(observer.proofsByLanding(deliveries, facts, lines).get(landing.commit), {
    state: 'verified',
    record: good,
  });
  assert.deepEqual(
    observer.proofsByLanding(deliveries, { ...facts, heads: new Map() }, lines).get(landing.commit),
    { state: 'open', reason: 'head_unknown', record: null },
  );
});

for (const { branchEmpty, landedEmpty } of [
  { branchEmpty: true, landedEmpty: false },
  { branchEmpty: false, landedEmpty: true },
]) {
  test(
    'a leading empty commit on ' +
      (branchEmpty ? 'the original branch' : 'the rewritten row') +
      ' does not hide two work commits',
    async (t) => {
      const { repo, read, record, rev, head } = handoff(t, false, 2, branchEmpty);
      const { repository } = repo;
      function replay(tree: string, subject: string) {
        const commit = git(
          repository,
          at(5),
          'commit-tree',
          tree,
          '-p',
          rev('main'),
          '-m',
          subject,
        ).trim();
        git(repository, null, 'update-ref', MAIN, commit);
      }
      if (landedEmpty) replay(rev('main^{tree}'), 'Criterion stock: remaining => 2');
      replay(rev('feature~1^{tree}'), 'Update stock');
      replay(rev('feature^{tree}'), 'Update tax');
      const { merges, witnessedHeads, rewrites } = await read();
      assert.equal(merges.length, 1);
      const landing = merges[0]!;
      assert.equal(landing.commit, rev('main'));
      assert.equal(landing.decision?.head, head);
      const local = { proofs: [record], since: at(3), unreadable: false, heads: witnessedHeads };
      assert.deepEqual(observer.landingProof(landing, local), {
        state: 'open',
        reason: 'head_unknown',
        record: null,
      });
      assert.deepEqual(
        observer.landingProof(landing, { ...local, heads: new Map([[landing.commit, head]]) }),
        { state: 'verified', record },
      );
      // GitHub can confirm the last parent without confirming an unchanged base.
      assert.equal(rewrites.get(landing.commit)?.parent, rev('main^'));
      assert.deepEqual(
        observer.landingProof(landing, {
          ...local,
          heads: new Map([[landing.commit, head]]),
          rewrites,
        }),
        landedEmpty
          ? { state: 'open', reason: 'other_base', record: null }
          : { state: 'verified', record },
      );
    },
  );
}

test('manual squash counts once and only the checked base verifies', async (t) => {
  for (const moved of [false, true]) {
    const { repo, read, record, head } = handoff(t, false);
    const before = (await read()).merges.length;
    if (moved) git(repo.repository, at(4), 'commit', '--allow-empty', '-qm', 'Another base');
    const commit = repo.squash('feature', at(5), 'Update stock (#7)');
    const after = (await read()).merges;
    const again = (await read()).merges;
    assert.deepEqual([before, after.length, again.length], [0, 1, 1]);
    const proofs = observer.proofsByLanding([{ delivery: '7', merges: again }], {
      proofs: [record],
      since: at(3),
      unreadable: false,
      heads: new Map([[commit, head]]),
    });
    assert.deepEqual(
      proofs.get(commit),
      moved ? { state: 'open', reason: 'other_base', record: null } : { state: 'verified', record },
    );
  }
});
