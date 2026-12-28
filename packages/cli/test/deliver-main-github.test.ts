import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { EXIT } from '../src/outcome.ts';
import { example } from './support/deliver-main.ts';
import { git } from './support/gate-world.ts';
import { launcher } from './support/verify-listing.ts';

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

test('a neutral docs edit with an old opening base uses the verified branch update', async (t) => {
  const { world, row, remote, tip, current, run, pushes, service } = await example(
    t,
    undefined,
    false,
    undefined,
    'neutral-docs',
  );
  row.base = world.base;
  remote.tip = tip;
  assert.equal(await run(), EXIT.passed);
  assert.equal(world.last().outcome, 'merged');
  assert.equal(git(world.work, ['show', '-s', '--format=%P', 'HEAD']), world.head + ' ' + tip);
  assert.deepEqual(pushes, [current()]);
  assert.deepEqual(
    service.advances().map(({ variables }) => [variables.base, variables.head]),
    [[tip, current()]],
  );
});

test('a PR base from another line of history cannot start the update', async (t) => {
  const { world, row, remote, tip, current, pushes, run, service } = await example(
    t,
    undefined,
    false,
    undefined,
    'neutral-docs',
  );
  remote.tip = tip;
  row.base = world.commitOn(world.base, { 'docs/guide.md': 'another change\n' }, 'Other branch');
  git(world.work, ['checkout', '--quiet', row.branch]);
  await assert.rejects(run(), { code: 'base_changed', message: /not a known ancestor/u });
  assert.equal(current(), world.head);
  assert.deepEqual(pushes, []);
  assert.deepEqual(service.advances(), []);
});
