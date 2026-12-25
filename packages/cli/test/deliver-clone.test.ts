// A project that is deleted and cloned anew at the same place: the runs of the old clone are not its
// own, so its deliveries work, while all worktrees of one clone share theirs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { run } from '../src/cli.ts';
import { deliverProject, project } from '../src/deliver.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { journalFolder } from '../src/verify-marker.ts';
import { verifyPlaces } from '../src/verify-plan.ts';
import { setup } from './support/delivery.ts';
import { git, NAME } from './support/gate-world.ts';
import { gitPath } from './support/world.ts';

test('a project cloned anew at the same place delivers, and runs of an earlier version count as foreign once', async (t) => {
  const { world, hostFor, row, service } = await setup(t, 'counted');
  const { work } = world;
  const { root } = world.world;
  const host = hostFor([row]);
  const starts = () => readFileSync(join(root, 'starts'), 'utf8').length;
  const deliver = async () => {
    const exit = await deliverProject(host, await project(host, work, gitPath()));
    assert.equal(exit, EXIT.passed, JSON.stringify(world.last()));
    return world.last().green;
  };
  const places = verifyPlaces(placesOf(world.host.home).state);
  const journalOf = (repository: string) =>
    journalFolder({ repository, git: gitPath() }, 'refs/temrax/approvals', places);

  const first = await deliver();
  const journal = await journalOf(work);
  assert.equal(await deliver(), first);
  assert.equal(starts(), 1);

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
  // The boundary of a shallow clone in the store of the plans makes no other clone of it.
  const known = await journalOf(work);
  const shallow = join(work, '.git', 'shallow');
  writeFileSync(shallow, `${git(work, ['rev-parse', 'refs/temrax/approvals']).trim()}\n`);
  assert.equal(await journalOf(work), known);
  rmSync(shallow);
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
  assert.equal(service.advances().length, 7);

  // Without the beginning of its store a clone cannot tell its own runs from others.
  const [last, ...earlier] = git(work, ['rev-list', 'refs/temrax/approvals']).trim().split('\n');
  assert.deepEqual(earlier, []);
  const later = git(work, [
    'commit-tree',
    `${last}^{tree}`,
    '-p',
    last!,
    '-m',
    'temrax plan approval',
  ]);
  git(work, ['update-ref', 'refs/temrax/approvals', later.trim()]);
  rmSync(join(work, '.git', 'objects', last!.slice(0, 2), last!.slice(2)), { force: true });
  await assert.rejects(journalOf(work), {
    code: 'verify_refused',
    message: /git fetch --unshallow origin refs\/temrax\/approvals/u,
  });
});

test('a clone that brings the old approvals along goes on with the old runs, and with their failures', async (t) => {
  const { world, hostFor, row } = await setup(t);
  const { work, base } = world;
  const fail = join(world.world.root, 'fail');
  // It counts outside the checkout, so that nothing but the runs decides about a new one.
  const count = join(world.world.root, 'starts');
  const starts = () => readFileSync(count, 'utf8').length;
  const source = `import { appendFileSync, existsSync } from 'node:fs';
import test from 'node:test';
appendFileSync(${JSON.stringify(count)}, 'S');
test('does as it is told', () => {
  if (existsSync(${JSON.stringify(fail)})) throw new Error('told to fail');
});
`;
  writeFileSync(join(work, 'test', 'told.test.mjs'), source);
  git(work, ['add', '--all']);
  git(work, ['commit', '--quiet', '--message', 'Told']);
  row.head = git(work, ['rev-parse', 'HEAD']).trim();
  const host = hostFor([row]);
  const deliver = async () => {
    const exit = await deliverProject(host, await project(host, work, gitPath()));
    assert.equal(exit, EXIT.passed, JSON.stringify(world.last()));
    return world.last().green;
  };
  const cloneAnew = () => {
    const copy = join(world.world.root, 'copy');
    const ref = 'refs/temrax/approvals';
    git(work, ['clone', '--no-local', '--quiet', work, copy]);
    git(copy, ['fetch', '--quiet', work, `${ref}:${ref}`]);
    rmSync(work, { recursive: true, force: true });
    renameSync(copy, work);
    git(work, ['remote', 'set-url', 'origin', `https://github.com/${NAME}.git`]);
  };
  const first = await deliver();
  assert.deepEqual([world.last().outcome, starts()], ['merged', 1]);
  cloneAnew();
  assert.equal(await deliver(), first);
  assert.deepEqual([world.last().outcome, starts()], ['merged', 1]);
  // The old clone finds the same files red after that.
  writeFileSync(fail, '');
  const verify = ['verify', 'run', '--repository', work, '--base', base, '--git', gitPath()];
  assert.equal(await run(verify, world.host), EXIT.domainBlocked);
  assert.equal(world.last().reason, 'red_evidence');
  rmSync(fail);
  const before = starts();
  cloneAnew();
  assert.notEqual(await deliver(), first);
  assert.deepEqual([world.last().outcome, starts()], ['merged', before + 1]);
});

test('a green run of one worktree is taken over in another one of the same clone', async (t) => {
  const { world, hostFor, row } = await setup(t);
  const host = hostFor([row]);
  const deliver = async (folder: string) => {
    assert.equal(
      await deliverProject(host, await project(host, folder, gitPath())),
      EXIT.passed,
      JSON.stringify(world.last()),
    );
    return world.last().green;
  };
  const [one, other] = ['one', 'other'].map((name) => join(world.world.root, name));
  const add = (folder: string) =>
    git(world.work, ['worktree', 'add', '--quiet', '--force', folder, 'feature/first']);
  add(one!);
  const green = await deliver(one!);
  git(world.work, ['worktree', 'remove', '--force', one!]);
  add(other!);
  assert.equal(await deliver(other!), green);
});
