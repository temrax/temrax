import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { recheck, type RecheckInput } from '../src/index.ts';
import { inventoryAnswer, passing, verificationWorld } from './support/verification.ts';

test('the verified Git tree survives replay without ancestry but another tree cannot count', async (t) => {
  const run = await verificationWorld(t);
  const { toy, plan, store, base, head } = run.world;
  const inventory = inventoryAnswer(plan);
  const approval = await run.approveCounted(inventory);
  const original = await run.verify(inventory, approval.digest, passing());
  assert.ok(original.green);
  const starts = run.witnessed.length;
  assert.ok(starts > 0);
  const tree = toy.run('rev-parse', head + '^{tree}');
  const replay = toy.run('commit-tree', tree, '-p', base, '-m', 'Independent replay');
  assert.notEqual(head, replay);
  assert.equal(toy.run('merge-base', head, replay), base);
  const empty = toy.run('commit-tree', tree, '-p', head, '-m', 'Empty change');
  const forbidden = () => Promise.reject(Error('unexpected adapter start'));
  const input: RecheckInput = {
    repository: toy,
    store,
    evidence: run.store,
    journal: run.journalRoot,
    candidate: head,
    base,
    green: original.green,
    adapter: {
      describe: forbidden,
      steps: forbidden,
      inventory: forbidden,
      evidence: forbidden,
      layout: forbidden,
      affected: forbidden,
    },
  };
  for (const candidate of [empty, replay]) {
    assert.equal(toy.run('rev-parse', candidate + '^{tree}'), tree);
    const result = await recheck({ ...input, candidate });
    assert.equal(result.outcome, 'holds');
    assert.equal(result.green.binding.head, head);
  }
  const other = toy.run(
    'commit-tree',
    toy.run('rev-parse', base + '^{tree}'),
    '-p',
    head,
    '-m',
    'Different bytes',
  );
  assert.equal((await recheck({ ...input, candidate: other })).outcome, 'stale');
  // A green digest without its original host journal cannot prove a run in another context.
  assert.equal(
    (await recheck({ ...input, journal: join(run.journalRoot, 'absent') })).outcome,
    'stale',
  );
  assert.equal(run.witnessed.length, starts);
});
