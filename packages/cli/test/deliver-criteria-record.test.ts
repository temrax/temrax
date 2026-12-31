import assert from 'node:assert/strict';
import fs, { mkdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { parseDeliveryProof } from '@temrax/schema/governance';
import { commit, countedStock, deliveries, measured, stock } from './support/criteria.ts';
import { pullRule } from './support/deliver-protected.ts';
import { setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

const line = 'Criterion install-doc in docs/setup.md: installation => Run setup';
const report = measured(countedStock);

function recorded(work: string) {
  const ref = 'refs/temrax/proofs';
  const name = git(work, ['ls-tree', '--name-only', ref]);
  return parseDeliveryProof(git(work, ['show', ref + ':' + name]));
}

for (const busy of [true, false]) {
  test('a merge answers once when gate cleanup ' + (busy ? 'throws' : 'succeeds'), async (t) => {
    const at = await setup(t);
    const { work, world } = at.world;
    commit(work, stock, report);
    const { deliver } = deliveries(at);
    const before = world.lines.length;
    const remove = fs.rmSync;
    const failure = Object.assign(new Error('gate checkout is busy'), { code: 'EBUSY' });
    try {
      if (busy) {
        fs.rmSync = new Proxy(remove, {
          apply(fn, self, args) {
            if (
              typeof args[0] === 'string' &&
              args[0].includes(join('gate', 'checkouts')) &&
              at.service.advances().length
            )
              throw failure;
            return Reflect.apply(fn, self, args);
          },
        });
        syncBuiltinESMExports();
        await assert.rejects(deliver(), (error) => error === failure);
      } else {
        assert.equal((await deliver()).exit, 0);
      }
    } finally {
      fs.rmSync = remove;
      syncBuiltinESMExports();
    }
    assert.equal(at.service.advances().length, 1);
    assert.equal(world.lines.length, before + 1);
    const answer = at.world.last();
    assert.equal(answer.outcome, 'merged');
    assert.equal(answer.proof.state, 'verified');
    assert.equal(recorded(work).subject.head, answer.head);
  });
}

test('a file and test prove a request on the landed tree when main moved without impact', async (t) => {
  const at = await setup(t, 'counted');
  const { work, base, commitOn } = at.world;
  const tip = commitOn(base, { 'docs/other.md': 'Updated\n' }, 'Documentation');
  at.row.base = tip;
  git(work, ['checkout', '--quiet', at.row.branch]);
  mkdirSync(join(work, 'docs'), { recursive: true });
  writeFileSync(join(work, 'docs', 'setup.md'), 'Run setup\n');
  const head = commit(work, stock + '\n' + line, report);
  const { exit, answer } = await deliveries(at).deliver();
  assert.equal(exit, 0, JSON.stringify(answer));
  const tree = git(work, ['merge-tree', '--write-tree', tip, head]);
  assert.notEqual(tree, git(work, ['rev-parse', head + '^{tree}']));
  assert.equal(answer.tree, tree);
  assert.ok(
    answer.message.startsWith(
      'Verified: 2 of 2 criteria, 1 checked by a test, 1 by a line in docs/setup.md. ',
    ),
    answer.message,
  );
  const proof = recorded(work);
  assert.deepEqual(proof.subject, { base: tip, head, tree });
  assert.equal(proof.verify, answer.green);
  assert.equal(proof.review, null);
  assert.deepEqual(proof.criteria, answer.proof.criteria);
});

for (const outcome of ['enqueued', 'verified']) {
  test('a delivery that is only ' + outcome + ' proves results on this commit', async (t) => {
    const at = await setup(t, 'pass', outcome === 'enqueued');
    if (outcome === 'verified') at.remote.rules = pullRule('SQUASH');
    const { work } = at.world;
    commit(work, stock, report);
    const { exit, answer } = await deliveries(at).deliver();
    assert.equal(exit, 0, JSON.stringify(answer));
    assert.equal(answer.outcome, outcome);
    assert.equal(answer.message, '1 of 1 criterion proven on this commit. Nothing has landed yet.');
    assert.equal(answer.proof.state, 'proven');
    assert.equal(recorded(work).subject.head, answer.head);
    assert.deepEqual(at.service.advances(), []);
  });
}

test('an old line is a gap while a newly added line needs no test by that name', async (t) => {
  const at = await setup(t);
  const { work } = at.world;
  const { deliver } = deliveries(at);
  commit(
    work,
    'Criterion install-doc in ui/screen.ts: keep the export => export const screen = 1;',
  );
  const first = await deliver();
  assert.equal(first.exit, 1, JSON.stringify(first.answer));
  assert.equal(first.answer.reason, 'proof_missing');
  assert.match(first.answer.message, /This line is not new in ui\/screen.ts: install-doc\./u);
  const next = await deliver();
  assert.equal(next.exit, 0, JSON.stringify(next.answer));
  assert.match(next.answer.message, /The line for install-doc is not new in ui\/screen.ts\./u);
  assert.equal(recorded(work).criteria[0]?.reason, 'line_not_added');
});
