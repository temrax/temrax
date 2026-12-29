import assert from 'node:assert/strict';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { commit, deliveries, measured, stock } from './support/criteria.ts';
import { setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';

test('a merged base is reachable even when a shallow boundary conceals an earlier request', async (t) => {
  const at = await setup(t);
  const { work, base } = at.world;
  const { deliver } = deliveries(at);
  commit(work, 'Criterion refused open: confirm the refusal in a store');
  const cut = commit(
    work,
    'Change the stock calculation',
    measured("await t.test('units-after=2', () => {});"),
  );
  // The second parent is visible even without the first parent's history.
  const merge = git(work, ['commit-tree', 'HEAD^{tree}', '-p', cut, '-p', base, '-m', stock]);
  git(work, ['update-ref', 'HEAD', merge]);
  const boundary = join(work, '.git', 'shallow');
  writeFileSync(boundary, cut + '\n');
  assert.equal(git(work, ['merge-base', 'HEAD', base]), base);
  const first = await deliver();
  assert.equal(first.exit, 1, JSON.stringify(first.answer));
  assert.equal(first.answer.reason, 'criteria_unreadable');
  assert.match(
    first.answer.message,
    /This clone holds only a part of the history of this branch, so criteria can be missing\./u,
  );
  assert.equal(first.answer.next[0], 'Run "git fetch --unshallow", then "temrax deliver" again.');
  assert.doesNotMatch(first.answer.next.join(' '), /dropped/u);
  const second = await deliver();
  assert.equal(second.exit, 0, JSON.stringify(second.answer));
  assert.equal(second.answer.proof.state, 'open');
  assert.equal(second.answer.proof.unreadable, 1);
  assert.match(
    second.answer.message,
    /This clone does not hold the whole history of the branch\./u,
  );
  unlinkSync(boundary);
  const full = await deliver();
  assert.equal(full.exit, 0, JSON.stringify(full.answer));
  assert.equal(full.answer.proof.unreadable, 0);
  assert.match(full.answer.message, /refused is open: confirm the refusal in a store\./u);
});

test('a withdrawn request is disclosed and cannot verify a change by itself', async (t) => {
  const at = await setup(t);
  const { deliver } = deliveries(at);
  const { work } = at.world;
  commit(
    work,
    'Criterion untis: two remain => 2',
    measured("await t.test('units-after=2', () => {});"),
  );
  commit(work, 'Criterion untis dropped: typing error, now units-after');
  const dropped = await deliver();
  assert.equal(dropped.exit, 0, JSON.stringify(dropped.answer));
  assert.equal(dropped.answer.proof.state, 'open');
  assert.match(dropped.answer.message, /1 dropped: untis \(typing error, now units-after\)/u);
  commit(work, stock);
  const named = await deliver();
  assert.equal(named.exit, 0, JSON.stringify(named.answer));
  assert.ok(
    named.answer.message.startsWith(
      'Verified: 1 of 1 criterion, checked by a test; 1 dropped: untis (typing error, now units-after). ',
    ),
    named.answer.message,
  );
});

test('explicit absence is a reason, never a proof or a prompt', async (t) => {
  const at = await setup(t);
  commit(at.world.work, 'Criterion none: only a dependency update');
  const { exit, answer } = await deliveries(at).deliver();
  assert.equal(exit, 0, JSON.stringify(answer));
  assert.equal(answer.proof.state, 'open');
  assert.equal(answer.proof.none, 'only a dependency update');
  assert.ok(
    answer.message.startsWith(
      'Checks passed, proof open: no result was named (only a dependency update). ',
    ),
  );
});

test('a history hint leaves the one criteria stop available after fetching', async (t) => {
  const at = await setup(t);
  const { work, base } = at.world;
  const { deliver } = deliveries(at);
  commit(work, stock);
  const cut = commit(work, 'Stock calculation', measured(''));
  const merge = git(work, [
    'commit-tree',
    'HEAD^{tree}',
    '-p',
    cut,
    '-p',
    base,
    '-m',
    'Merge main',
  ]);
  git(work, ['update-ref', 'HEAD', merge]);
  const boundary = join(work, '.git', 'shallow');
  writeFileSync(boundary, cut + '\n');
  const first = await deliver();
  assert.equal(first.answer.reason, 'criteria_unreadable');
  unlinkSync(boundary);
  const second = await deliver();
  assert.equal(second.answer.reason, 'proof_missing', JSON.stringify(second.answer));
  assert.deepEqual(at.service.advances(), []);
  const third = await deliver();
  assert.equal(third.exit, 0, JSON.stringify(third.answer));
  assert.equal(third.answer.proof.state, 'open');
});
