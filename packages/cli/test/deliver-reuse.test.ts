// Delivery reuse across tree-equivalent commits, test-neutral advances, and clone isolation.
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { cures } from '../src/cures.ts';
import { deliverProject, project } from '../src/deliver.ts';
import { EXIT } from '../src/outcome.ts';
import { accountHome } from './support/account-home.ts';
import { greenDigests, setup } from './support/delivery.ts';
import { git, NAME } from './support/gate-world.ts';
import { gitPath } from './support/world.ts';

test('delivery keeps the original result for identical trees and a test-neutral advance', async (t) => {
  const { world, hostFor, row, service, onRead, listings } = await setup(t, 'counted');
  const { work } = world;
  const starts = () => readFileSync(join(world.world.root, 'starts'), 'utf8');
  const evidenceRoot = join(world.world.home, '.temrax', 'state', 'verify', 'evidence');
  const evidence = (key: string) => join(evidenceRoot, key.slice(0, 2), key);
  const greens = () => greenDigests(world.world.home);
  const deliver = async (blockedAt?: number) => {
    const host = hostFor([row]);
    const target = await project(host, work, gitPath());
    const exit = await deliverProject(host, target);
    const line = JSON.parse(world.world.lines.at(-1)!);
    if (blockedAt !== undefined) {
      assert.equal(exit, EXIT.domainBlocked, JSON.stringify(line));
      assert.ok(line.decision.reasons.some((r: { code: string }) => r.code === 'verify_stale'));
      assert.equal(service.advances().length, blockedAt);
    } else {
      assert.equal(exit, EXIT.passed, JSON.stringify(line));
      assert.equal(line.outcome, 'merged');
    }
    assert.equal(line.head, row.head);
    assert.equal(line.base, row.base);
    assert.equal(line.tree, git(work, ['merge-tree', '--write-tree', row.base, row.head]));
    assert.equal(git(work, ['rev-parse', 'HEAD']), row.head);
    assert.equal(git(work, ['status', '--porcelain']), '');
    assert.equal(git(work, ['worktree', 'list', '--porcelain']).split('worktree ').length, 2);
    return line.green;
  };
  const digest = await deliver();
  const initial = starts();
  assert.equal(listings(), 1);
  assert.equal(initial, 'S');
  assert.equal(await deliver(), digest);
  git(work, ['commit', '--allow-empty', '-qm', 'No content change']);
  row.head = git(work, ['rev-parse', 'HEAD']);
  const prior = service.advances().length;
  assert.equal(await deliver(), digest);
  assert.equal(listings(), 1);
  assert.equal(starts(), 'S');
  assert.deepEqual(
    service
      .advances()
      .slice(prior)
      .map(({ variables }) => [variables.base, variables.head]),
    [[row.base, row.head]],
  );
  row.base = git(work, [
    'commit-tree',
    git(work, ['rev-parse', row.base + '^{tree}']),
    '-p',
    row.base,
    '-m',
    'Base metadata only',
  ]);
  assert.equal(await deliver(), digest);
  row.base = world.commitOn(
    row.base,
    { 'docs/other.md': 'Independent note.\n' },
    'Independent documentation',
  );
  git(work, ['checkout', '--quiet', row.branch]);
  assert.notEqual(
    git(work, ['merge-tree', '--write-tree', row.base, row.head]),
    git(work, ['rev-parse', row.head + '^{tree}']),
  );
  assert.equal(await deliver(), digest);
  assert.equal(listings(), 1);
  assert.equal(starts(), initial);
  const { head: landed, base } = service.advances().at(-1)!.variables;
  assert.equal(base, row.base);
  assert.equal(git(work, ['show', '-s', '--format=%P', landed!]), row.base + ' ' + row.head);
  assert.equal(
    git(work, ['rev-parse', landed + '^{tree}']),
    git(work, ['merge-tree', '--write-tree', row.base, row.head]),
  );

  const branchBase = row.base;
  const advances = service.advances().length;
  for (const [path, reason] of [
    ['src/a.ts', 'merge_conflict'],
    ['src/other.ts', 'verify_stale'],
  ] as const) {
    row.base = world.commitOn(world.base, { [path]: 'export const a = 99;\n' }, 'Move the base');
    git(work, ['checkout', '--quiet', row.branch]);
    const host = hostFor([row]);
    const exit = await deliverProject(host, await project(host, work, gitPath()));
    const answer = world.last();
    assert.equal(exit, EXIT.domainBlocked, JSON.stringify(answer));
    if (reason === 'merge_conflict') {
      assert.equal(answer.merge.refused, reason);
      assert.equal(answer.judgements, 0);
    } else
      assert.ok(
        answer.decision.reasons.some((r: { code: string }) => r.code === reason),
        JSON.stringify(answer),
      );
    assert.equal(service.advances().length, advances);
    assert.equal(starts(), initial);
    assert.equal(git(work, ['rev-parse', 'HEAD']), row.head);
    assert.equal(git(work, ['status', '--porcelain']), '');
    assert.equal(git(work, ['worktree', 'list', '--porcelain']).split('worktree ').length, 2);
  }
  row.base = branchBase;

  const late = join(work, 'after-lookup');
  onRead(() => writeFileSync(late, 'untracked'));
  const racing = hostFor([row]);
  await assert.rejects(deliverProject(racing, await project(racing, work, gitPath())), {
    code: 'dirty_tree',
    message: `The checkout changed after verification. ${cures.untracked(['after-lookup'])}`,
  });
  assert.equal(service.advances().length, advances);
  rmSync(late);

  // A supporting record can disappear after discovery, before the fresh platform read.
  assert.deepEqual(greens(), [digest]);
  const green = JSON.parse(readFileSync(evidence(digest), 'utf8'));
  assert.equal(green.binding.head, world.head);
  assert.notEqual(green.binding.head, row.head);
  const receipt = evidence(green.steps[0].record);
  let removed = false;
  onRead(() => {
    if (!removed) {
      rmSync(receipt);
      removed = true;
    }
  });
  const before = service.advances().length;
  accountHome(t, world.host.home);
  let collections = 0;
  const host = { ...hostFor([row]), background: () => collections++ };
  const exit = await deliverProject(host, await project(host, work, gitPath()));
  assert.equal(removed, true);
  // The gate decided, and its decision blocks. That is worth a collection, too.
  assert.equal(collections, 1);
  const blocked = world.last();
  assert.equal(exit, EXIT.domainBlocked, JSON.stringify(blocked));
  assert.equal(blocked.green, digest);
  assert.ok(
    blocked.decision.reasons.some((r: { code: string }) => r.code === 'verify_stale'),
    JSON.stringify(blocked),
  );
  assert.equal(service.advances().length, before);
  assert.equal(starts(), initial);
  assert.equal(git(work, ['rev-parse', 'HEAD']), row.head);
  assert.equal(git(work, ['status', '--porcelain']), '');
  assert.equal(git(work, ['worktree', 'list', '--porcelain']).split('worktree ').length, 2);

  // A missing receipt before discovery requires fresh work, even for the same tree.
  // A fresh result alone cannot repair an unreadable older journal entry.
  const fresh = await deliver(before);
  assert.notEqual(fresh, digest);
  assert.deepEqual(greens().sort(), [digest, fresh].sort());
  assert.equal(starts(), initial + initial);
  assert.equal(listings(), 2);
});

test('a second clone cannot use the first journal even with the same approvals and evidence', async (t) => {
  const { world, hostFor, row, service, target, listings } = await setup(t, 'counted');
  const { work } = world;
  const host = hostFor([row]);
  const starts = () => readFileSync(join(world.world.root, 'starts'), 'utf8').length;
  assert.equal(await deliverProject(host, target), EXIT.passed);
  const first = world.last().green;
  const count = starts();
  assert.equal(count, 1);
  assert.equal(listings(), 1);
  const foreign = join(work, 'foreign-file');
  writeFileSync(foreign, 'untracked');
  assert.equal(await deliverProject(host, target), EXIT.domainBlocked);
  assert.equal(world.last().reason, 'dirty_tree');
  assert.equal(service.advances().length, 1);
  assert.equal(starts(), count);
  rmSync(foreign);
  const beforeClone = listings();
  const clone = join(world.world.root, 'second');
  git(work, ['clone', '--no-local', '--quiet', work, clone]);
  const ref = 'refs/temrax/approvals';
  git(clone, ['fetch', '--quiet', work, ref + ':' + ref]);
  git(clone, ['remote', 'set-url', 'origin', 'https://github.com/' + NAME + '.git']);
  assert.equal(git(clone, ['rev-parse', 'HEAD']), row.head);
  const next = await deliverProject(host, await project(host, clone, gitPath()));
  assert.equal(next, EXIT.passed, JSON.stringify(world.last()));
  assert.notEqual(world.last().green, first);
  assert.equal(starts(), count * 2);
  assert.equal(listings() - beforeClone, 1);
  assert.equal(service.advances().length, 2);
});
