// The aggregate run's marker rules (REQ-VERIFY-014, REQ-VERIFY-015 single-user part): the merges
// since the marker against a hand-written set, the recommendation that never starts, the owner's
// assignment, one run at a time, and the marker moved only by its own run. Fixtures are invented.
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { StackAdapter } from '@temrax/core/evidence';
import type { GreenRecord } from '@temrax/schema/verify';
import {
  aggregateStatus,
  canonicalText,
  finishAggregate,
  gitMarkerStore,
  localEvidenceStore,
  mergesSince,
  readMarker,
  releaseAggregate,
  startAggregate,
  type ApprovalStore,
} from '../src/index.ts';
import { temporaryFolder, toyFiles, toyRepository } from './support/world.ts';

/** An adapter these marker cases never reach: no green record here is bound to its window. */
const unused = new Proxy({} as StackAdapter, {
  get: () => () => Promise.reject(new Error('the breadth is not asked here')),
});
const holder = { pid: 4242, created: '1' + '0'.repeat(17) };
const host = '2'.repeat(64);
const run = (n: number) => n.toString(16).padStart(32, '0');

/**
 * A history: the start `c0`, then on the first-parent line `m1`, the merge `m2` of a side commit
 * `s1`, and `m3`.
 */
function history(context: TestContext) {
  const toy = toyRepository(context, toyFiles());
  const c0 = toy.run('rev-parse', 'HEAD');
  const m1 = toy.commit({ 'docs/one.md': '# One\n' }, 'Merge one');
  toy.run('checkout', '--quiet', '-b', 'side');
  const s1 = toy.commit({ 'docs/side.md': '# Side\n' }, 'Side');
  toy.run('checkout', '--quiet', '-');
  toy.run('-c', 'commit.gpgsign=false', 'merge', '--quiet', '--no-ff', '--no-edit', 'side');
  const m2 = toy.run('rev-parse', 'HEAD');
  const m3 = toy.commit({ 'docs/three.md': '# Three\n' }, 'Merge three');
  const repository = { repository: toy.repository, git: toy.git };
  const markers = gitMarkerStore({ ...repository, ref: 'refs/temrax/marker' });
  const approvals: ApprovalStore = { ...repository, ref: 'refs/temrax/approvals' };
  const store = localEvidenceStore(temporaryFolder(context, 'evidence'));
  const journal = temporaryFolder(context, 'journal');
  return { toy, c0, m1, s1, m2, m3, repository, markers, approvals, store, journal };
}

test('the merges since the marker are the first-parent commits after it, as written by hand', async (t) => {
  const { c0, m1, m2, m3, s1, repository } = history(t);
  assert.deepEqual(await mergesSince(repository, c0, m3), [m1, m2, m3]);
  assert.ok(!(await mergesSince(repository, c0, m3)).includes(s1), 'a side commit is no merge');
  assert.deepEqual(await mergesSince(repository, m1, m3), [m2, m3]);
  assert.deepEqual(await mergesSince(repository, m3, m3), []);
});

test('the recommendation counts merges and never starts; only an assignment does', async (t) => {
  const { c0, m3, repository, markers } = history(t);
  // Before the first run there is no marker and nothing to count.
  const empty = await aggregateStatus({ repository, markers, candidate: m3, recommendAfter: 1 });
  assert.deepEqual([empty.since, empty.merges, empty.recommended], [null, null, false]);
  const first = await startAggregate({
    repository,
    markers,
    candidate: m3,
    assignment: { candidate: m3, since: c0 },
    run: run(1),
    holder,
    host,
  });
  assert.equal(first.outcome, 'started');
  assert.equal(await releaseAggregate({ markers, run: run(1) }), 'released');
  // A marker at c0 (written by hand as a finished run would leave it).
  const stored = await readMarker(markers);
  assert.ok(
    await markers.compareAndSet(
      stored.text,
      canonicalText({ ...stored.marker!, revision: stored.marker!.revision + 1, lastGreen: c0 }),
    ),
  );
  for (const [threshold, recommended] of [
    [2, true],
    [3, true],
    [4, false],
  ] as const) {
    const status = await aggregateStatus({
      repository,
      markers,
      candidate: m3,
      recommendAfter: threshold,
    });
    assert.equal(status.merges?.length, 3);
    assert.equal(status.recommended, recommended, String(threshold));
  }
  // Reaching the threshold without an assignment starts nothing and changes no marker.
  const before = await markers.read();
  const unassigned = await startAggregate({
    repository,
    markers,
    candidate: m3,
    assignment: null,
    run: run(2),
    holder,
    host,
  });
  assert.deepEqual(unassigned, { outcome: 'refused', reason: 'unassigned' });
  assert.equal(await markers.read(), before);
  // The twin with the owner's assignment of exactly this window starts.
  const assigned = await startAggregate({
    repository,
    markers,
    candidate: m3,
    assignment: { candidate: m3, since: c0 },
    run: run(2),
    holder,
    host,
  });
  assert.equal(assigned.outcome, 'started');
  assert.deepEqual(assigned.outcome === 'started' && assigned.token.merges.length, 3);
});

test('a window other than the assigned one is refused', async (t) => {
  const { c0, m1, m2, m3, repository, markers } = history(t);
  const start = (candidate: string, assignment: { candidate: string; since: string }) =>
    startAggregate({ repository, markers, candidate, assignment, run: run(3), holder, host });
  // The run would check merges beyond the assigned candidate, or before the assigned start.
  assert.deepEqual(await start(m3, { candidate: m2, since: c0 }), {
    outcome: 'refused',
    reason: 'assignment_mismatch',
  });
  const marked = await start(m1, { candidate: m1, since: c0 });
  assert.equal(marked.outcome, 'started');
  assert.equal(await releaseAggregate({ markers, run: run(3) }), 'released');
  const stored = await readMarker(markers);
  await markers.compareAndSet(
    stored.text,
    canonicalText({ ...stored.marker!, revision: stored.marker!.revision + 1, lastGreen: c0 }),
  );
  assert.deepEqual(await start(m3, { candidate: m3, since: m1 }), {
    outcome: 'refused',
    reason: 'assignment_mismatch',
  });
  // A start that is no ancestor of the candidate, or the candidate itself.
  const fresh = history(t);
  assert.deepEqual(
    await startAggregate({
      repository: fresh.repository,
      markers: fresh.markers,
      candidate: fresh.m1,
      assignment: { candidate: fresh.m1, since: fresh.m3 },
      run: run(4),
      holder,
      host,
    }),
    { outcome: 'refused', reason: 'since_not_ancestor' },
  );
  assert.deepEqual(
    await startAggregate({
      repository: fresh.repository,
      markers: fresh.markers,
      candidate: fresh.m3,
      assignment: { candidate: fresh.m3, since: fresh.m3 },
      run: run(4),
      holder,
      host,
    }),
    { outcome: 'refused', reason: 'nothing_to_check' },
  );
  assert.equal(await fresh.markers.read(), null);
});

test('a running marker blocks a second start; of concurrent starts exactly one runs', async (t) => {
  const { c0, m3, repository, markers } = history(t);
  const start = (n: number) =>
    startAggregate({
      repository,
      markers: gitMarkerStore({ ...repository, ref: 'refs/temrax/marker' }),
      candidate: m3,
      assignment: { candidate: m3, since: c0 },
      run: run(n),
      holder,
      host,
    });
  const answers = await Promise.all([5, 6, 7, 8].map(start));
  assert.equal(answers.filter((answer) => answer.outcome === 'started').length, 1);
  for (const answer of answers.filter((entry) => entry.outcome === 'refused'))
    assert.ok(
      ['aggregate_running', 'marker_moved'].includes(
        answer.outcome === 'refused' ? answer.reason : '',
      ),
    );
  const winner = answers.find((answer) => answer.outcome === 'started')!;
  const marker = (await readMarker(markers)).marker!;
  assert.equal(marker.running?.run, winner.outcome === 'started' ? winner.token.run : null);
  assert.deepEqual(await start(9), { outcome: 'refused', reason: 'aggregate_running' });
});

function greenOf(token: { run: string; candidate: string; since: string }): GreenRecord {
  const digest = 'c'.repeat(64);
  return {
    schemaVersion: 1,
    kind: 'green-record',
    binding: {
      head: token.candidate,
      tree: 'd'.repeat(40),
      base: token.since,
      package: 'TOY-1',
      contract: digest,
      profile: digest,
      basePlan: digest,
    },
    scaffold: digest,
    approval: digest,
    run: token.run,
    mode: 'required',
    steps: [],
    finishedAt: '2026-12-04T11:00:00Z',
  };
}

test('only the run itself ends its marker; without a bound green record the marker stays', async (t) => {
  const { c0, m3, repository, markers, approvals, store, journal } = history(t);
  const started = await startAggregate({
    repository,
    markers,
    candidate: m3,
    assignment: { candidate: m3, since: c0 },
    run: run(10),
    holder,
    host,
  });
  assert.equal(started.outcome, 'started');
  if (started.outcome !== 'started') return;
  const { token } = started;
  // A red or stopped run frees the marker and keeps the last green commit.
  const red = await finishAggregate({
    markers,
    store,
    approvals,
    journal,
    repository,
    adapter: unused,
    token,
    green: null,
  });
  assert.deepEqual(red, { outcome: 'kept', reason: 'not_green' });
  let marker = (await readMarker(markers)).marker!;
  assert.deepEqual([marker.lastGreen, marker.running], [null, null]);
  // Finishing twice: the marker moved since this run's start.
  assert.deepEqual(
    await finishAggregate({
      markers,
      store,
      approvals,
      journal,
      repository,
      adapter: unused,
      token,
      green: null,
    }),
    {
      outcome: 'refused',
      reason: 'marker_moved',
    },
  );

  // A green record of another window, or of another run, moves nothing.
  for (const other of [
    { ...token, since: m3 },
    { ...token, candidate: c0 },
    { ...token, run: run(99) },
  ]) {
    const again = await startAggregate({
      repository,
      markers,
      candidate: m3,
      assignment: { candidate: m3, since: c0 },
      run: run(11),
      holder,
      host,
    });
    assert.equal(again.outcome, 'started');
    if (again.outcome !== 'started') return;
    const green = await store.put(
      Buffer.from(
        canonicalText(greenOf({ ...other, run: other.run === token.run ? run(11) : other.run })),
        'utf8',
      ),
    );
    const end = await finishAggregate({
      markers,
      store,
      approvals,
      journal,
      repository,
      adapter: unused,
      token: again.token,
      green,
    });
    assert.deepEqual(end, { outcome: 'kept', reason: 'green_unbound' });
    marker = (await readMarker(markers)).marker!;
    assert.equal(marker.lastGreen, null);
  }

  // The operator frees a run that never finished; the run itself then finds its marker moved.
  const stuck = await startAggregate({
    repository,
    markers,
    candidate: m3,
    assignment: { candidate: m3, since: c0 },
    run: run(12),
    holder,
    host,
  });
  assert.equal(stuck.outcome, 'started');
  if (stuck.outcome !== 'started') return;
  assert.equal(await releaseAggregate({ markers, run: run(13) }), 'not_running');
  assert.equal(await releaseAggregate({ markers, run: run(12) }), 'released');
  const green = await store.put(Buffer.from(canonicalText(greenOf(stuck.token)), 'utf8'));
  assert.deepEqual(
    await finishAggregate({
      markers,
      store,
      approvals,
      journal,
      repository,
      adapter: unused,
      token: stuck.token,
      green,
    }),
    { outcome: 'refused', reason: 'marker_moved' },
  );
  marker = (await readMarker(markers)).marker!;
  assert.deepEqual([marker.lastGreen, marker.running], [null, null]);
});

test('a start that loses the race while the first marker moves into place sees the run, never a broken store', async (t) => {
  const { c0, m3, repository, markers } = history(t);
  const assignment = { candidate: m3, since: c0 };
  let first = true;
  const racing = gitMarkerStore({
    ...repository,
    ref: 'refs/temrax/marker',
    afterListing: async () => {
      if (!first) return;
      first = false;
      const winner = await startAggregate({
        repository,
        markers,
        candidate: m3,
        assignment,
        run: run(20),
        holder,
        host,
      });
      assert.equal(winner.outcome, 'started');
    },
  });
  const loser = await startAggregate({
    repository,
    markers: racing,
    candidate: m3,
    assignment,
    run: run(21),
    holder,
    host,
  });
  assert.ok(loser.outcome === 'refused');
  assert.ok(['aggregate_running', 'marker_moved'].includes(loser.reason), loser.reason);
  assert.equal((await readMarker(markers)).marker!.running?.run, run(20));
});
