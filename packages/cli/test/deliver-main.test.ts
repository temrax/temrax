import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { EXIT } from '../src/outcome.ts';
import { example, lock, manifest, packages } from './support/deliver-main.ts';
import { git } from './support/gate-world.ts';
import { launcher } from './support/verify-listing.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('the installed Vitest project verifies the combined files and lands the pushed merge', async (t) => {
  const { world, tip, current, pushes, run, ref, service } = await example(t);
  const exit = await run();
  assert.equal(exit, EXIT.passed, JSON.stringify(world.last()));
  assert.equal(world.last().outcome, 'merged');
  assert.equal(git(world.work, ['show', '-s', '--format=%P', 'HEAD']), world.head + ' ' + tip);
  assert.equal(world.tip(ref), current());
  assert.deepEqual(pushes, [current()]);
  assert.deepEqual(
    service.advances().map(({ variables }) => [variables.ref, variables.base, variables.head]),
    [['refs/heads/main', tip, current()]],
  );
  assert.match(world.world.output.stderr, /Merging main once.*temrax verify run/u);
});

test('a conflict preserves the branch, index and files', async (t) => {
  const { world, run, current, pushes, service } = await example(t, { 'src/a.ts': 'other\n' });
  assert.equal(await run(), EXIT.domainBlocked);
  assert.equal(world.last().outcome, 'merge_refused');
  assert.equal(current(), world.head);
  assert.equal(git(world.work, ['status', '--porcelain']), '');
  assert.equal(readFileSync(join(world.work, 'src/a.ts'), 'utf8').trim(), 'export const a = 2;');
  assert.deepEqual(pushes, []);
  assert.deepEqual(service.advances(), []);
});

test('a moved npm lock gives manual steps and leaves the branch alone', async (t) => {
  const { world, run, tip, current, pushes } = await example(t, {
    'package-lock.json': lock({ '': manifest, ...packages }) + '\n',
  });
  await assert.rejects(
    run(),
    (error: Error) =>
      error.message.includes('git merge --no-edit --no-overwrite-ignore ' + tip) &&
      error.message.includes('npm ci'),
  );
  assert.equal(current(), world.head);
  assert.deepEqual(pushes, []);
});

test('a bound Vitest without a test candidate must not change the checkout', async (t) => {
  const { world, run, current, pushes, service } = await example(
    t,
    undefined,
    false,
    'src/view.mjs',
  );
  await assert.rejects(run(), { code: 'base_changed' });
  assert.equal(current(), world.head);
  assert.equal(git(world.work, ['status', '--porcelain']), '');
  assert.deepEqual(pushes, []);
  assert.deepEqual(service.advances(), []);
});

for (const extra of ['lint', 'playwright', 'node'] as const) {
  test('an unbound tool or additional Node suite stops before merge: ' + extra, async (t) => {
    const { world, run, current, pushes, service } = await example(
      t,
      undefined,
      false,
      undefined,
      extra,
    );
    const answer = await run().catch((error: unknown) => error);
    assert.equal(current(), world.head);
    assert.equal(git(world.work, ['status', '--porcelain']), '');
    assert.deepEqual(pushes, []);
    assert.deepEqual(service.advances(), []);
    assert.ok(answer instanceof Error && 'code' in answer && answer.code === 'base_changed');

    if (extra === 'lint') {
      const folder = join(world.work, 'node_modules/eslint');
      mkdirSync(join(folder, 'bin'), { recursive: true });
      writeFileSync(
        join(folder, 'package.json'),
        JSON.stringify({
          name: 'eslint',
          version: '9.10.0',
          bin: { eslint: 'bin/eslint.js' },
        }),
      );
      writeFileSync(
        join(folder, 'bin/eslint.js'),
        "if (!process.argv.includes('--max-warnings')) process.exit(1);",
      );
      assert.equal(await run(), EXIT.passed, JSON.stringify(world.last()));
      assert.deepEqual(pushes, [current()]);
      assert.equal(world.last().outcome, 'merged');
    }
  });
}

test('a queue keeps the original PR head', async (t) => {
  const { world, run, current, pushes } = await example(t, undefined, true);
  await assert.rejects(run(), { code: 'base_changed' });
  assert.equal(current(), world.head);
  assert.deepEqual(pushes, []);
});

test('a different push destination leaves even the local branch alone', async (t) => {
  const { world, run, current, pushes } = await example(t);
  git(world.work, [
    'config',
    'remote.origin.pushurl',
    'https://github.com/example-org/another.git',
  ]);
  await assert.rejects(run(), { code: 'base_changed' });
  assert.equal(current(), world.head);
  assert.deepEqual(pushes, []);
});

test('a rule file in the documentation is not an ordinary edit', async (t) => {
  const { world, run, current, pushes } = await example(t, { 'docs/AGENTS.md': 'new rules\n' });
  await assert.rejects(run(), { code: 'base_changed' });
  assert.equal(current(), world.head);
  assert.deepEqual(pushes, []);
});

test('an older opening base and a delayed PR head still land the tested merge once', async (t) => {
  const { world, row, remote, tip, current, pushes, run, ref, service } = await example(t);
  const { work, bare } = world;
  const testPath = 'test/calc.test.js';
  mkdirSync(join(work, 'test'), { recursive: true });
  git(work, ['mv', 'src/view.test.mjs', testPath]);
  git(work, ['commit', '--quiet', '-m', 'Move the test into its own folder']);
  const before = current();
  git(work, ['push', '--quiet', bare, before + ':' + ref]);
  writeFileSync(
    join(work, 'node_modules/vitest/vitest.mjs'),
    launcher.replaceAll('src/view.test.mjs', testPath),
  );
  row.base = world.base;
  remote.tip = tip;
  // The first list read after the push still returns the previous head.
  let published: string | undefined;
  let lag = true;
  Object.defineProperty(row, 'head', {
    set(head: string) {
      published = head;
    },
    get() {
      if (!published) return before;
      if (!lag) return published;
      lag = false;
      return before;
    },
  });
  assert.equal(await run(), EXIT.passed);
  assert.equal(world.last().outcome, 'merged');
  assert.equal(git(work, ['show', '-s', '--format=%P', 'HEAD']), before + ' ' + tip);
  assert.equal(world.tip(ref), current());
  assert.deepEqual(pushes, [current()]);
  assert.deepEqual(
    service.advances().map(({ variables }) => [variables.ref, variables.base, variables.head]),
    [['refs/heads/main', tip, current()]],
  );
  assert.match(world.world.output.stderr, /Waiting for GitHub/u);
  assert.ok(
    world.world.output.stderr.includes(
      `temrax verify run --repository "${work}" --base ${world.base}`,
    ),
  );
});
