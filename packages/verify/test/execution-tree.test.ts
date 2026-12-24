// Execution of an admitted plan, continued (see execution.test.ts): a step that changes the bound
// tree. Fixtures: support/execution-cases.ts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { temporaryFolder } from './support/world.ts';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { executePlan, loadJournal, readExecutionRecord } from '../src/index.ts';
import { ends, executionWorld } from './support/execution.ts';
import { allGreen, bytes, executed, result } from './support/execution-cases.ts';

test('a command that changes the bound tree leaves nothing to trust after it', async (t) => {
  const world = await executionWorld(t);
  const run = executed(
    await executePlan(
      world.input({
        ...allGreen,
        build: ends(0, undefined, (checkout) =>
          writeFileSync(join(checkout, 'docs/toy.md'), 'changed by a step\n'),
        ),
      }),
    ),
  );
  assert.equal(run.verdict, 'blocked');
  assert.equal(run.reason, 'stale_plan');
  const build = result(run, world, 'build');
  assert.ok(build.outcome === 'blocked' && build.reason === 'tree_changed');
  const journal = loadJournal(world.journalRoot, run.run);
  const terminal = journal.dispatches[0]!.terminal!;
  assert.equal(terminal.entry, 'end');
  assert.equal(readExecutionRecord(await bytes(world, terminal.execution)).tree, 'changed');
  assert.ok(run.obligations.slice(1).every((entry) => entry.outcome === 'not_run'));
});

test('a step that renames an ignored variant of a tracked file invalidates the tree', async (t) => {
  const world = await executionWorld(t);
  const folder = join(world.world.toy.repository, 'toy/test');
  writeFileSync(join(folder, '.gitignore'), '.gitignore\nbeta.TEST.TS\n', { flag: 'wx' });
  const run = executed(
    await executePlan(
      world.input({
        ...allGreen,
        build: ends(0, undefined, (checkout) =>
          renameSync(
            join(checkout, 'toy/test/beta.test.ts'),
            join(checkout, 'toy/test/beta.TEST.TS'),
          ),
        ),
      }),
    ),
  );
  const build = result(run, world, 'build');
  assert.ok(build.outcome === 'blocked' && build.reason === 'tree_changed');
  assert.equal(run.reason, 'stale_plan');
});

test('a step that changes only a forbidden line ending invalidates its tree', async (t) => {
  const world = await executionWorld(t);
  const { toy } = world.world;
  toy.run('config', 'core.autocrlf', 'false');
  const run = executed(
    await executePlan(
      world.input({
        ...allGreen,
        build: ends(0, undefined, (checkout) => {
          const path = join(checkout, 'docs/toy.md');
          const bytes = readFileSync(path, 'utf8');
          assert.ok(bytes.startsWith('# Toy\n'));
          writeFileSync(path, bytes.replace('\n', '\r\n'));
        }),
      }),
    ),
  );
  const build = result(run, world, 'build');
  assert.ok(build.outcome === 'blocked' && build.reason === 'tree_changed');
  assert.equal(run.verdict, 'blocked');
  assert.equal(run.reason, 'stale_plan');
  assert.ok(run.obligations.slice(1).every((entry) => entry.outcome === 'not_run'));
});

test('a step in an autocrlf clone may mix endings or restore blob bytes but cannot change content', async (t) => {
  const root = temporaryFolder(t, 'execution-crlf');
  const system = join(root, 'system');
  writeFileSync(system, '[core]\n autocrlf = true\n');
  for (const key of ['GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_GLOBAL']) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  delete process.env.GIT_CONFIG_NOSYSTEM;
  process.env.GIT_CONFIG_SYSTEM = system;
  process.env.GIT_CONFIG_GLOBAL = join(root, 'global');
  for (const edit of ['none', 'restore', 'content', 'mixed']) {
    const world = await executionWorld(t, { externalReports: true });
    const { toy } = world.world;
    const repository = join(root, edit);
    execFileSync(toy.git, ['clone', '--quiet', '--no-local', toy.repository, repository]);
    const path = join(repository, 'docs/toy.md');
    const before = readFileSync(path, 'utf8');
    assert.ok(before.startsWith('# Toy\r\n'));
    const input = world.input(
      {
        ...allGreen,
        build: ends(0, undefined, () => {
          if (edit === 'restore') writeFileSync(path, before.replaceAll('\r\n', '\n'));
          if (edit === 'content') writeFileSync(path, before.replace('Toy', 'New'));
          if (edit === 'mixed') writeFileSync(path, before.replace('\r\n', '\n'));
        }),
      },
      { checkout: { git: toy.git, repository } },
    );
    const run = executed(await executePlan(input));
    if (edit === 'none' || edit === 'restore' || edit === 'mixed') {
      assert.equal(run.verdict, 'passed', edit);
      continue;
    }
    const build = result(run, world, 'build');
    assert.ok(build.outcome === 'blocked' && build.reason === 'tree_changed');
    assert.equal(run.verdict, 'blocked');
    assert.equal(run.reason, 'stale_plan');
    assert.ok(run.obligations.slice(1).every((entry) => entry.outcome === 'not_run'));
  }
});
