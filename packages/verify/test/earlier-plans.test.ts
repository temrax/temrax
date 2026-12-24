// The plans of all earlier runs are read together (REQ-VERIFY-007, REQ-VERIFY-009). Together they
// must say what each said alone: every run its own plan, and one that is missing, changed or
// unreadable means that nothing is known. The expected answers stand here by hand.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  executePlan,
  indexJournals,
  recordDigest,
  sha256,
  type ApprovalStore,
} from '../src/index.ts';
import { toyWorld, type ToyWorld } from './support/approved.ts';
import { earlierRunId, earlierRuns, openRun, storePlans } from './support/earlier-runs.ts';
import { executionWorld } from './support/execution.ts';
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
  // More plans than one call of Git reads, so a bad one can stand in either part.
  const earlier = await earlierRuns(t, world, 31);
  const { evidence, journal, runs } = earlier;
  const index = (current = '', store: ApprovalStore = world.store) =>
    indexJournals(journal, current, evidence, store);
  const expected = Array.from({ length: 31 }, (_, at) => [earlierRunId(at + 1), at + 1]);
  const answer = async (current?: string) =>
    (await index(current))?.map((entry) => [entry.run, entry.adapter.version]) ?? null;
  assert.deepEqual(await answer(), expected);
  assert.ok((await index())!.every((entry) => entry.step?.id === world.plan.steps[0]!.id));

  const whole = world.toy.run('rev-parse', world.store.ref);
  const restore = () => world.toy.run('update-ref', world.store.ref, whole);
  for (const at of [1, 30]) {
    const [name, other] = [runs[at]!.named, runs[at - 1]!.named];
    rewrite(world, (entries) => entries.delete(name));
    assert.equal(await answer(), null, `plan ${at} missing`);
    // Only the run in progress is left out, so its own plan is not asked for.
    assert.deepEqual(await answer(runs[at]!.run), expected.toSpliced(at, 1));
    restore();
    rewrite(world, (entries) => entries.set(name, entries.get(other)!));
    assert.equal(await answer(), null, `plan ${at} changed`);
    restore();
  }
  assert.deepEqual(await answer(), expected);
  assert.equal(await index('', { ...world.store, ref: 'refs/temrax/none' }), null);

  // Under its own digest, but not the text Temrax writes.
  const spaced = JSON.stringify(runs[0]!.plan, null, 2);
  rewrite(world, (entries) =>
    entries.set(sha256(spaced), world.toy.feed(spaced, 'hash-object', '-w', '--stdin')),
  );
  await openRun(earlier, 32, runs[0]!.plan, { named: sha256(spaced) });
  assert.equal(await answer(), null, 'plan not canonical');
  assert.deepEqual(await answer(earlierRunId(32)), expected);
  // A record of another kind is no plan. Run 32 is left out, so this one alone decides.
  await openRun(earlier, 33, runs[0]!.plan, { named: recordDigest(world.contract) });
  assert.equal(await answer(earlierRunId(32)), null, 'contract for a plan');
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
  assert.ok(reusedOf(second, world, 'alpha'));

  rewrite(world.world, (entries) => entries.delete(named));
  const third = executed(await executePlan(withReuse(world, allGreen, 3)));
  assert.equal(third.reuse.state, 'journal_unreadable');
  assert.ok(
    third.obligations.every((entry) => entry.outcome === 'passed' && entry.reused === null),
  );
});
