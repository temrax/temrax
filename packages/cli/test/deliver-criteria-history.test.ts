import assert from 'node:assert/strict';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { commit, deliveries, measured, stock, withInstructions } from './support/criteria.ts';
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

function cutHistory(
  at: Awaited<ReturnType<typeof setup>>,
  visible: string,
  hidden: string,
  testBody: string,
) {
  const { work, base } = at.world;
  commit(work, hidden);
  const cut = commit(work, visible, measured(testBody));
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
  return { ...deliveries(at), boundary, service: at.service, head: merge };
}

test('older instructions keep the original answer in a shallow clone without visible criteria', async (t) => {
  const at = await setup(t);
  const { deliver, head } = cutHistory(at, 'Stock calculation', 'Prior work', '');
  const { exit, answer } = await deliver();
  assert.equal(exit, 0, JSON.stringify(answer));
  assert.equal(answer.outcome, 'merged');
  assert.equal(
    answer.message,
    `1 test passed on commit ${head.slice(0, 7)}. Pull request #${at.row.number} is merged into main.`,
  );
  assert.equal(answer.proof.state, 'open');
  assert.equal(answer.proof.unreadable, 1);
  const ref = 'refs/temrax/proofs';
  const entry = git(at.world.work, ['ls-tree', '--name-only', ref]);
  const stored = JSON.parse(git(at.world.work, ['show', ref + ':' + entry]));
  assert.equal(stored.unreadable, 1);
  assert.deepEqual(stored.criteria, []);
});

test('a history hint leaves the one criteria stop available after fetching', async (t) => {
  const { deliver, boundary, service } = cutHistory(
    await withInstructions(t),
    'Stock calculation',
    stock,
    '',
  );
  const first = await deliver();
  assert.equal(first.answer.reason, 'criteria_unreadable');
  assert.match(first.answer.message, /only stop for missing history and unnamed results/u);
  unlinkSync(boundary);
  const second = await deliver();
  assert.equal(second.answer.reason, 'proof_missing', JSON.stringify(second.answer));
  assert.deepEqual(service.advances(), []);
  const third = await deliver();
  assert.equal(third.exit, 0, JSON.stringify(third.answer));
  assert.equal(third.answer.proof.state, 'open');
});

test('an ignored shallow hint with no names gives a single stop then open proof', async (t) => {
  const { deliver } = cutHistory(await withInstructions(t), 'Stock calculation', 'Prior work', '');
  const first = await deliver();
  assert.equal(first.answer.reason, 'criteria_unreadable');
  assert.match(first.answer.message, /only stop for missing history and unnamed results/u);
  const ignored = await deliver();
  assert.equal(ignored.exit, 0, JSON.stringify(ignored.answer));
  assert.equal(ignored.answer.proof.state, 'open');
});

test('a shallow hint and a visible missing report stop together and never repeat', async (t) => {
  const { deliver, boundary } = cutHistory(await setup(t), stock, 'Prior work', '');
  const first = await deliver();
  assert.match(
    first.answer.message,
    /No test reports a value for: units-after \(expected "2"\)\./u,
  );
  assert.match(first.answer.message, /only stop for missing history and criteria on this branch/u);
  assert.match(first.answer.next[0], /git fetch --unshallow/u);
  assert.match(first.answer.next[1], /units-after=/u);
  unlinkSync(boundary);
  const full = await deliver();
  assert.equal(full.exit, 0, JSON.stringify(full.answer));
  assert.equal(full.answer.proof.state, 'open');
});

test('a shallow hint needs no second stop when the full request is proven', async (t) => {
  const { deliver, boundary } = cutHistory(
    await withInstructions(t),
    'Stock calculation',
    stock,
    "await t.test('units-after=2', () => {});",
  );
  const first = await deliver();
  assert.match(first.answer.message, /only stop for missing history and unnamed results/u);
  unlinkSync(boundary);
  const full = await deliver();
  assert.equal(full.exit, 0, JSON.stringify(full.answer));
  assert.equal(full.answer.proof.state, 'verified');
});
