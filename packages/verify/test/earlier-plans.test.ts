// The plans of all earlier runs are read together (REQ-VERIFY-007, REQ-VERIFY-009). Together they
// must say what each said alone: every run its own plan, and one that is missing, changed or
// unreadable means that nothing is known. The expected answers stand here by hand.
import assert from 'node:assert/strict';
import { renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  canonicalText,
  executePlan,
  indexJournals,
  recordDigest,
  sha256,
  type ApprovalStore,
} from '../src/index.ts';
import { toyWorld, type ToyWorld } from './support/approved.ts';
import { earlierRuns, openRun, storePlans } from './support/earlier-runs.ts';
import { executionWorld } from './support/execution.ts';
import { countGitStarts } from './support/git-starts.ts';
import { allGreen, executed, reasonOf, reusedOf, withReuse } from './support/reuse.ts';

/** Rewrites the entries of the approval store, as someone with access to the repository could. */
function rewrite(world: ToyWorld, change: (entries: Map<string, string>) => void): void {
  const { toy, store } = world;
  const entries = new Map(
    toy
      .run('ls-tree', store.ref)
      .split('\n')
      .map((line) => [line.split('\t')[1]!, line.split(/[ \t]/u)[2]!] as const),
  );
  change(entries);
  const lines = [...entries].map(([name, object]) => `100644 blob ${object}\t${name}\n`);
  const commit = toy.run('commit-tree', toy.feed(lines.join(''), 'mktree'), '-m', 'rewritten');
  toy.run('update-ref', store.ref, commit);
}

test('31 earlier runs each keep their own plan; one bad plan among them means nothing is known', async (t) => {
  const world = await toyWorld(t);
  const { toy, store } = world;
  const earlier = await earlierRuns(t, world, 31);
  const { evidence, journal, runs } = earlier;
  const write = (text: string) => toy.feed(text, 'hash-object', '-w', '--no-filters', '--stdin');
  const blobs = runs.map(({ plan }) => write(canonicalText(plan)));
  /** What is known of the runs, and the objects that each call for contents asked for. */
  const answer = async (current = '', from: ApprovalStore = store) => {
    const { result, starts } = await countGitStarts(toy.git, () =>
      indexJournals(journal, current, evidence, from),
    );
    return {
      known: result?.map(({ run, adapter, step }) => [run, adapter.version, step?.label]) ?? null,
      calls: starts.filter(({ args }) => args.join(' ') === 'cat-file --batch'),
    };
  };
  const expected = runs.map(({ run }, at) => [run, at + 1, `plan-${at + 1}`]);

  // All 31 plans and nothing else, at most 30 in one call.
  const all = await answer();
  assert.deepEqual(all.known, expected);
  assert.equal(all.calls.length, 2);
  assert.ok(all.calls.every(({ asked }) => asked.length <= 30));
  assert.deepEqual(all.calls.flatMap(({ asked }) => asked).sort(), blobs.toSorted());

  const whole = toy.run('rev-parse', store.ref);
  const restore = () => toy.run('update-ref', '--no-deref', store.ref, whole);
  // One plan of the first call and one of the second.
  for (const [call, at] of [1, 30].entries()) {
    assert.ok(all.calls[call]!.asked.includes(blobs[at]!));
    const { named, run } = runs[at]!;
    // The run in progress is left out, so nobody asks for its plan.
    const others = await answer(run);
    assert.deepEqual(others.known, expected.toSpliced(at, 1));
    assert.ok(others.calls.every(({ asked }) => !asked.includes(blobs[at]!)));
    rewrite(world, (entries) => entries.delete(named));
    assert.equal((await answer()).known, null, `plan ${at} missing`);
    assert.deepEqual((await answer(run)).known, expected.toSpliced(at, 1));
    // The bytes of its neighbour, a plan that holds the step as well.
    restore();
    rewrite(world, (entries) => entries.set(named, blobs[at - 1]!));
    assert.equal((await answer()).known, null, `plan ${at} changed`);
    restore();
  }

  // Under its own digest, but not the text Temrax writes; and a record that is no plan.
  const spaced = JSON.stringify(runs[0]!.plan, null, 2);
  rewrite(world, (entries) => entries.set(sha256(spaced), write(spaced)));
  for (const named of [sha256(spaced), recordDigest(world.contract)])
    // Named by the first run of all, and by the last one.
    for (const n of [0, 32]) {
      const { run } = await openRun(earlier, n, runs[0]!.plan, { named });
      const { known, calls } = await answer();
      assert.equal(known, null, `${named} named by run ${n}`);
      assert.equal(calls.length, n === 0 ? 1 : 2);
      rmSync(join(journal, run), { recursive: true });
    }
  // A plan that does not hold the step its run started.
  const { run } = await openRun(earlier, 32, runs[0]!.plan, { step: 'f'.repeat(64) });
  assert.equal((await answer()).known, null, 'step not in the plan');
  rmSync(join(journal, run), { recursive: true });
  assert.deepEqual((await answer()).known, expected);

  // The object of a plan is lost.
  const object = join(toy.repository, '.git', 'objects', blobs[1]!.slice(0, 2), blobs[1]!.slice(2));
  renameSync(object, object + '.lost');
  assert.equal((await answer()).known, null, 'object lost');
  renameSync(object + '.lost', object);
  // The store is out of form: an entry of another kind of name, a symbolic ref, no ref at all.
  rewrite(world, (entries) => entries.set('README', blobs[0]!));
  assert.equal((await answer()).known, null, 'foreign entry');
  restore();
  assert.deepEqual((await answer()).known, expected);
  toy.run('update-ref', 'refs/heads/copy', whole);
  toy.run('symbolic-ref', store.ref, 'refs/heads/copy');
  assert.equal((await answer()).known, null, 'symbolic ref');
  assert.equal((await answer('', { ...store, ref: 'refs/temrax/none' })).known, null, 'no ref');
});

test('a later start under another plan is seen; without that plan nothing is reused', async (t) => {
  const world = await executionWorld(t);
  executed(await executePlan(withReuse(world, allGreen, 1)));
  // Another run started the beta tests later, under a plan of its own, and never ended them.
  const [plan] = await storePlans(world.world, 2, 1);
  const place = { world: world.world, evidence: world.store, journal: world.journalRoot };
  const { named } = await openRun(place, 7, plan!, { step: world.stepOf('beta').id });
  const second = executed(await executePlan(withReuse(world, allGreen, 2)));
  assert.equal(second.reuse.state, 'granted');
  assert.equal(reasonOf(second, world, 'beta'), 'newer_failure');
  for (const member of ['build', 'alpha']) assert.ok(reusedOf(second, world, member), member);
  // Three commands of the first run, then the beta tests alone.
  assert.equal(world.witnessed.length, 4);

  rewrite(world.world, (entries) => entries.delete(named));
  const third = executed(await executePlan(withReuse(world, allGreen, 3)));
  assert.equal(third.reuse.state, 'journal_unreadable');
  assert.deepEqual(
    ['build', 'alpha', 'beta'].map((member) => reasonOf(third, world, member)),
    Array(3).fill('journal_unreadable'),
  );
  assert.ok(
    third.obligations.every((entry) => entry.outcome === 'passed' && entry.reused === null),
  );
  assert.equal(world.witnessed.length, 7);
});
