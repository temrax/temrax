// Claim 11 at the Git boundary: the repository's own configuration cannot make Git start a program
// or move a path while a plan is checked, and a nested repository is never looked into.
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import test from 'node:test';
import { admitPlan, type Admission } from '../src/index.ts';
import { toyWorld } from './support/approved.ts';
import { temporaryFolder } from './support/world.ts';

const reasonOf = (admission: Admission) =>
  admission.outcome === 'refused' ? admission.reason : admission.outcome;
const forward = (path: string) => path.split(sep).join('/');

test('a clean filter in the repository configuration refuses before Git could run it', async (t) => {
  const world = await toyWorld(t);
  const outside = temporaryFolder(t, 'filter');
  const marker = join(outside, 'marker');
  const filter = join(outside, 'filter.sh');
  writeFileSync(filter, `#!/bin/sh\necho ran > "${forward(marker)}"\ncat\n`, { mode: 0o755 });
  world.toy.run('config', 'filter.toy.clean', forward(filter));
  writeFileSync(join(world.toy.repository, '.git', 'info', 'attributes'), '* filter=toy\n');
  const refused = await admitPlan(world.admission());
  assert.deepEqual(refused, {
    outcome: 'refused',
    reason: 'unsafe_git_configuration',
    keys: ['filter.toy.clean'],
  });
  assert.equal(existsSync(marker), false);
  // The twin: without the filter key the same repository starts.
  world.toy.run('config', '--unset', 'filter.toy.clean');
  assert.equal(reasonOf(await admitPlan(world.admission())), 'admitted');
});

test('includes, a moved work tree and drivers refuse; inert keys pass', async (t) => {
  const world = await toyWorld(t);
  for (const [key, value] of [
    ['include.path', 'elsewhere.config'],
    ['core.worktree', '..'],
    ['core.attributesFile', 'attributes'],
    ['diff.toy.textconv', 'cat'],
    ['gpg.program', 'toy-signer'],
    ['core.sshCommand', 'toy-shell'],
  ] as const) {
    world.toy.run('config', key, value);
    const refused = await admitPlan(world.admission());
    assert.equal(reasonOf(refused), 'unsafe_git_configuration', key);
    // Git names section and key in lower case.
    assert.deepEqual(
      refused.outcome === 'refused' && 'keys' in refused && refused.keys,
      [key.toLowerCase()],
      key,
    );
    world.toy.run('config', '--unset', key);
  }
  for (const [key, value] of [
    ['user.name', 'Toy Author'],
    ['remote.origin.url', 'https://example.invalid/toy.git'],
    ['branch.main.remote', 'origin'],
    ['core.autocrlf', 'false'],
    ['core.hooksPath', 'toy-hooks'],
    ['temrax.toy', 'x'],
  ] as const)
    world.toy.run('config', key, value);
  assert.equal(reasonOf(await admitPlan(world.admission())), 'admitted');
});

test('a candidate with a submodule is refused; nothing inside it is read', async (t) => {
  const world = await toyWorld(t);
  world.toy.run('update-index', '--add', '--cacheinfo', `160000,${world.base},toy-sub`);
  world.toy.run('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Toy submodule');
  const { plan, inventory } = await world.planNow();
  assert.equal(
    reasonOf(await admitPlan(world.admission({ basePlan: plan, inventory }))),
    'unsupported_submodule',
  );
});

test('index bits cannot hide a changed file: every file is compared by content', async (t) => {
  for (const flag of ['--assume-unchanged', '--skip-worktree']) {
    const world = await toyWorld(t);
    world.toy.run('update-index', flag, 'toy/src/beta.ts');
    world.toy.write({ 'toy/src/beta.ts': 'export const beta = 99;\n' });
    // Git's own status trusts the bit and sees nothing.
    assert.equal(world.toy.run('status', '--porcelain'), '', flag);
    assert.equal(reasonOf(await admitPlan(world.admission())), 'dirty_tree', flag);
    // The twin: the bit set on an unchanged file starts.
    world.toy.write({ 'toy/src/beta.ts': 'export const beta = 3;\n' });
    assert.equal(reasonOf(await admitPlan(world.admission())), 'admitted', flag);
  }
});

test('ignored files are not part of the bound tree; an untracked file refuses', async (t) => {
  const world = await toyWorld(t);
  writeFileSync(join(world.toy.repository, '.git', 'info', 'exclude'), 'toy-build-output/\n');
  world.toy.write({ 'toy-build-output/result.txt': 'built\n' });
  assert.equal(reasonOf(await admitPlan(world.admission())), 'admitted');
  world.toy.write({ 'toy/src/gamma.ts': 'export const gamma = 1;\n' });
  assert.equal(reasonOf(await admitPlan(world.admission())), 'dirty_tree');
});
