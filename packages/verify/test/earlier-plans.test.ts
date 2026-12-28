// The plans of all earlier runs are read together (REQ-VERIFY-007, REQ-VERIFY-009). Together they
// must say what each said alone: every run its own plan, and one that is missing, changed or
// unreadable means that nothing is known. The expected answers stand here by hand.
import assert from 'node:assert/strict';
import { renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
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

/** The Git object of each record in the approval store, by the name it stands under. */
const listing = ({ toy, store }: ToyWorld) =>
  new Map(
    toy
      .run('ls-tree', store.ref)
      .split('\n')
      .map((line) => [line.split('\t')[1]!, line.split(/[ \t]/u)[2]!] as const),
  );

/** Rewrites the entries of the approval store, as someone with access to the repository could. */
function rewrite(world: ToyWorld, change: (entries: Map<string, string>) => void): void {
  const { toy, store } = world;
  const entries = listing(world);
  change(entries);
  const lines = [...entries].map(([name, object]) => `100644 blob ${object}\t${name}\n`);
  const commit = toy.run('commit-tree', toy.feed(lines.join(''), 'mktree'), '-m', 'rewritten');
  toy.run('update-ref', store.ref, commit);
}

test('31 earlier runs each keep their own plan; one bad plan among them means nothing is known', async (t) => {
  const world = await toyWorld(t);
  const { toy, store } = world;
  // The last run is the one in progress. The store holds its plan as well.
  const earlier = await earlierRuns(t, world, 32);
  const { evidence, journal } = earlier;
  const [runs, progress] = [earlier.runs.slice(0, 31), earlier.runs[31]!];
  const stored = listing(world);
  const objects = runs.map(({ named }) => stored.get(named)!);
  const unnamed = stored.get(progress.named)!;
  /** What is known of the earlier runs, and the objects that each call for contents asked for. */
  const answer = async (from: ApprovalStore = store) => {
    const { result, starts } = await countGitStarts(toy.git, () =>
      indexJournals(journal, progress.run, evidence, from),
    );
    return {
      known: result?.map(({ run, adapter, step }) => ({ run, adapter, step })) ?? null,
      // Every way to read contents counts. `--batch-check` only tells the types.
      asked: starts
        .filter(({ args }) => args[0] === 'cat-file' && !args[1]?.startsWith('--batch-check'))
        .map((start) => start.asked),
    };
  };
  const expected = runs.map(({ run, plan }) => ({
    run,
    adapter: plan.adapter,
    step: plan.steps[0],
  }));

  // The plans of the 31 runs and nothing else, read in one byte-budgeted batch.
  const intact = await answer();
  assert.deepEqual(intact.known, expected);
  assert.equal(intact.asked.length, 1);
  assert.deepEqual(intact.asked.flat().sort(), objects.toSorted());
  assert.ok(!intact.asked.flat().includes(unnamed));

  const whole = toy.run('rev-parse', store.ref);
  const restore = () => toy.run('update-ref', '--no-deref', store.ref, whole);
  /** Nothing is known because of the damaged `object`, which this call asked for. */
  const refusedAt = async (call: number, object: string, what: string) => {
    const { known, asked } = await answer();
    assert.equal(known, null, what);
    assert.deepEqual([asked.length, asked[call]?.includes(object)], [call + 1, true], what);
  };
  // The first plan and the last plan of the batch.
  for (const [label, target] of [
    ['first', intact.asked[0]![0]!],
    ['last', intact.asked[0]!.at(-1)!],
  ] as const) {
    const { named } = runs[objects.indexOf(target)]!;
    const peer = target === intact.asked[0]![0]! ? intact.asked[0]!.at(-1)! : intact.asked[0]![0]!;
    rewrite(world, (entries) => entries.delete(named));
    assert.equal((await answer()).known, null, `${label} plan missing`);
    restore();
    // The bytes of another valid plan, which holds the step as well: one that no earlier run names,
    // and one that the same reading asks for under its own name.
    for (const other of [unnamed, peer]) {
      rewrite(world, (entries) => entries.set(named, other));
      await refusedAt(0, other, `${label} plan changed`);
      restore();
    }
  }

  // A text under its own digest that Temrax does not write so, and a record that is no plan.
  const write = (text: string) => toy.feed(text, 'hash-object', '-w', '--no-filters', '--stdin');
  const spaced = JSON.stringify(runs[0]!.plan, null, 2);
  for (const [named, text] of [
    [sha256(spaced), spaced],
    [recordDigest(world.contract), null],
  ] as const) {
    if (text !== null) rewrite(world, (entries) => entries.set(named, write(text)));
    // Named by the first run of all, and by the last one.
    for (const n of [0, 33]) {
      const { run } = await openRun(earlier, n, runs[0]!.plan, { named });
      await refusedAt(0, listing(world).get(named)!, `${named} named by run ${n}`);
      rmSync(join(journal, run), { recursive: true });
    }
    restore();
  }
  // One more run under the plan of the first: known with a step of that plan, not with another one.
  for (const step of [runs[0]!.plan.steps[0]!.id, 'f'.repeat(64)]) {
    const { run, plan } = await openRun(earlier, 33, runs[0]!.plan, { step });
    const { known, asked } = await answer();
    const more = { run, adapter: plan.adapter, step: plan.steps[0] };
    assert.deepEqual(known, step === more.step?.id ? [...expected, more] : null);
    assert.equal(asked.length, 1);
    rmSync(join(journal, run), { recursive: true });
  }

  // The object of a plan is lost.
  const object = join(
    toy.repository,
    '.git',
    'objects',
    objects[1]!.slice(0, 2),
    objects[1]!.slice(2),
  );
  renameSync(object, object + '.lost');
  assert.equal((await answer()).known, null, 'object lost');
  renameSync(object + '.lost', object);
  // The store is out of form: an entry that is no record, a symbolic ref, no ref at all.
  rewrite(world, (entries) => entries.set('README', objects[0]!));
  assert.equal((await answer()).known, null, 'foreign entry');
  restore();
  toy.run('update-ref', 'refs/heads/copy', whole);
  toy.run('symbolic-ref', store.ref, 'refs/heads/copy');
  assert.equal((await answer()).known, null, 'symbolic ref');
  restore();
  assert.equal((await answer({ ...store, ref: 'refs/temrax/none' })).known, null, 'no ref');
  // Every damage above is undone: all is known again.
  assert.deepEqual((await answer()).known, expected);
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
