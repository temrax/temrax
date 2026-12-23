// A project that is deleted and cloned anew at the same place: the runs of the old clone are not its
// own, so its deliveries work, while all worktrees of one clone share theirs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { deliverProject, project } from '../src/deliver.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { journalFolder } from '../src/verify-marker.ts';
import { verifyPlaces } from '../src/verify-plan.ts';
import { setup } from './support/delivery.ts';
import { git, NAME } from './support/gate-world.ts';
import { gitPath } from './support/world.ts';

test('a project cloned anew at the same place delivers, and the worktrees of a clone share their runs', async (t) => {
  const { world, hostFor, row, service } = await setup(t, 'counted');
  const { work } = world;
  const { root } = world.world;
  const host = hostFor([row]);
  const starts = () => readFileSync(join(root, 'starts'), 'utf8').length;
  const deliver = async (folder = work) => {
    const exit = await deliverProject(host, await project(host, folder, gitPath()));
    assert.equal(exit, EXIT.passed, JSON.stringify(world.last()));
    return world.last().green;
  };
  const places = verifyPlaces(placesOf(world.host.home).state);
  const journalOf = (repository: string) =>
    journalFolder({ repository, git: gitPath() }, 'refs/temrax/approvals', places);

  const first = await deliver();
  const journal = await journalOf(work);
  // The same clone takes its own green run again, also in another worktree.
  assert.equal(await deliver(), first);
  const tree = join(root, 'tree');
  git(work, ['worktree', 'add', '--quiet', '--force', tree, 'feature/first']);
  assert.equal(await deliver(tree), first);
  assert.equal(starts(), 1);
  git(work, ['worktree', 'remove', '--force', tree]);

  // Earlier versions named the journal by the place and the ref alone. What lies there counts as the
  // runs of another clone, once.
  const former = `${realpathSync.native(join(work, '.git'))}\nrefs/temrax/approvals`;
  const key = createHash('sha256').update(former).digest('hex').slice(0, 32);
  renameSync(journal, join(places.journal, key));
  const upgraded = await deliver();
  assert.notEqual(upgraded, first);
  assert.equal(starts(), 2);
  assert.equal(await deliver(), upgraded);
  assert.equal(starts(), 2);

  // A second change has a plan of its own. A new clone knows neither of the two plans.
  writeFileSync(join(work, 'src', 'second.mjs'), 'export const second = 2;\n');
  git(work, ['add', '--all']);
  git(work, ['commit', '--quiet', '--message', 'Second']);
  row.head = git(work, ['rev-parse', 'HEAD']).trim();
  const second = await deliver();
  assert.equal(starts(), 3);
  const copy = join(root, 'copy');
  git(work, ['clone', '--no-local', '--quiet', work, copy]);
  rmSync(work, { recursive: true, force: true });
  renameSync(copy, work);
  git(work, ['remote', 'set-url', 'origin', `https://github.com/${NAME}.git`]);
  const anew = await deliver();
  assert.notEqual(anew, second);
  assert.equal(starts(), 4);
  assert.equal(await deliver(), anew);
  assert.equal(starts(), 4);
  assert.notEqual(await journalOf(work), journal);
  assert.equal(service.advances().length, 8);
});
