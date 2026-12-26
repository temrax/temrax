// V1.83 from end to end: a real partial clone (`git clone --filter=blob:none`) passes `temrax verify
// run`, while the same clone with `remote.origin.uploadpack` refuses with `unsafe_git_configuration`.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { cures } from '../src/cures.ts';
import { EXIT } from '../src/outcome.ts';
import { verifyWorld } from './support/verify.ts';
import { gitPath } from './support/world.ts';

function git(cwd: string, args: readonly string[]) {
  execFileSync(gitPath(), args, { cwd, stdio: 'pipe' });
}

test('a real partial clone passes temrax verify run while adding remote.origin.uploadpack refuses', async (t) => {
  const world = verifyWorld(t);
  const dir = join(world.root, 'v183-partial');
  mkdirSync(dir, { recursive: true });

  // Create a bare remote that serves `--filter=blob:none` partial clones.
  const bare = join(dir, 'origin.git');
  execFileSync(gitPath(), ['clone', '--quiet', '--bare', world.repository, bare], {
    stdio: 'pipe',
  });
  git(bare, ['config', 'uploadpack.allowFilter', 'true']);

  // Clone as a real blobless partial clone (`--no-local` forces the upload-pack filter protocol).
  const partial = join(dir, 'partial');
  execFileSync(gitPath(), ['clone', '--quiet', '--no-local', '--filter=blob:none', bare, partial], {
    stdio: 'pipe',
  });
  assert.equal(
    execFileSync(gitPath(), ['-C', partial, 'config', '--get', 'remote.origin.promisor'], {
      encoding: 'utf8',
    }).trim(),
    'true',
  );
  assert.equal(
    execFileSync(
      gitPath(),
      ['-C', partial, 'config', '--get', 'remote.origin.partialclonefilter'],
      { encoding: 'utf8' },
    ).trim(),
    'blob:none',
  );
  const partialArgs = [
    '--repository',
    partial,
    '--base',
    world.base,
    '--contract',
    world.contract,
    '--git',
    gitPath(),
  ];

  const missing = () =>
    execFileSync(
      gitPath(),
      ['-C', partial, 'rev-list', '--objects', '--missing=print', world.base],
      { encoding: 'utf8' },
    )
      .split('\n')
      .filter((line) => line.startsWith('?'));
  const missingBefore = missing();
  assert.ok(missingBefore.length > 0, 'an object of the base is not there');

  // Valid counterpart: the real partial clone passes `temrax verify run` as Git wrote it.
  const passed = await run(['verify', 'run', ...partialArgs], world.host);
  assert.equal(passed, EXIT.passed, `expected partial clone to pass: ${world.lines.at(-1)}`);
  const passedLine = world.line();
  assert.equal(passedLine.outcome, 'passed');
  assert.equal(passedLine.counts.cases, 2);
  assert.deepEqual(missing(), missingBefore, 'and nobody fetched it');

  // Refusal: adding `remote.origin.uploadpack` on the same partial clone refuses without running it.
  const canary = join(dir, 'uploadpack-ran');
  const evil = join(dir, 'evil-uploadpack.sh');
  writeFileSync(evil, `#!/bin/sh\necho ran > "${canary.replaceAll('\\', '/')}"\n`);
  chmodSync(evil, 0o755);
  git(partial, ['config', 'remote.origin.uploadpack', evil.replaceAll('\\', '/')]);
  // Git by itself starts the program, so the file would show it.
  spawnSync(gitPath(), ['-C', partial, 'fetch', 'origin'], { stdio: 'ignore' });
  assert.equal(existsSync(canary), true, 'Git starts the program');
  rmSync(canary);

  const planRefused = await run(['verify', 'plan', ...partialArgs], world.host);
  assert.equal(planRefused, EXIT.domainBlocked);
  const planLine = world.line();
  assert.equal(planLine.outcome, 'blocked');
  assert.equal(planLine.stage, 'plan');
  assert.equal(planLine.reason, 'unsafe_git_configuration');
  assert.deepEqual(planLine.detail.keys, ['remote.origin.uploadpack']);

  const runRefused = await run(['verify', 'run', ...partialArgs], world.host);
  assert.equal(runRefused, EXIT.refused);
  const runLine = world.line();
  assert.equal(runLine.refusal, 'unsafe_git_configuration');
  // That key and no other.
  assert.match(runLine.message, /reads: "remote\.origin\.uploadpack"\. Remove/u);
  assert.equal(existsSync(canary), false, 'uploadpack must never execute');
});

test('verify plan and verify run name every refused setting, however many there are', async (t) => {
  const world = verifyWorld(t);
  // Of three points of the list: what a remote may not say, what a branch may not, a name like a path.
  const keys = [
    ...['proxy', 'receivepack', 'serverOption', 'uploadpack', 'vcs'].flatMap((name) =>
      ['one', 'two'].map((remote) => `remote.${remote}.${name}`),
    ),
    ...['branch.two.mergeoptions', 'remote.a/b.url'],
  ];
  for (const key of keys) git(world.repository, ['config', key, 'x']);
  const refused = keys
    .map((key) => key.replace('serverOption', 'serveroption'))
    .sort((one, two) => (one < two ? -1 : 1));
  assert.equal(refused.length, 12);
  assert.equal(await run(['verify', 'plan', ...world.shared()], world.host), EXIT.domainBlocked);
  const plan = world.line();
  assert.equal(plan.reason, 'unsafe_git_configuration');
  assert.deepEqual([...plan.detail.keys].sort(), refused);
  assert.equal(plan.detail.hint, cures.gitSettings(plan.detail.keys));
  assert.equal(await run(['verify', 'run', ...world.shared()], world.host), EXIT.refused);
  const line = world.line();
  assert.equal(line.refusal, 'unsafe_git_configuration');
  assert.equal(line.message, cures.gitSettings(plan.detail.keys));
  for (const key of refused) assert.ok(line.message.includes(JSON.stringify(key)), key);
  // Without them the same run passes.
  for (const key of keys) git(world.repository, ['config', '--unset', key]);
  assert.equal(await run(['verify', 'run', ...world.shared()], world.host), EXIT.passed);
});
