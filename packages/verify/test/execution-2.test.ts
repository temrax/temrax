// Execution of an admitted plan, continued (see execution.test.ts): unconfirmed ends, supervisor
// crashes, a changed tree, stale outputs of an earlier attempt, the start journalled whole and the
// jobs the slot API stopped. Fixtures: support/execution-cases.ts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { temporaryFolder } from './support/world.ts';
import {
  unlinkSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { executePlan, loadJournal, readExecutionRecord } from '../src/index.ts';
import { ends, executionWorld } from './support/execution.ts';
import {
  green,
  red,
  allGreen,
  bytes,
  executed,
  result,
  helperFailure,
} from './support/execution-cases.ts';

test('an unconfirmed end keeps its hold and job directory locked; a test step is not retried', async (t) => {
  const world = await executionWorld(t);
  const unconfirmed = {
    outcome: 'unconfirmed',
    reason: 'end_unconfirmed',
    helper: helperFailure('helper_start_failed'),
  } as const;
  const run = executed(
    await executePlan(
      world.input({ ...allGreen, beta: () => unconfirmed, alpha: () => unconfirmed }),
    ),
  );
  assert.equal(run.verdict, 'blocked');
  assert.equal(run.reason, 'interrupted');
  assert.deepEqual(run.locked, [world.acquired[0]!.acquisition]);
  // The hold is never released while its end is unconfirmed.
  assert.deepEqual(world.released, []);
  const journal = loadJournal(world.journalRoot, run.run);
  const last = journal.dispatches.at(-1)!.terminal!;
  assert.equal(last.entry, 'interrupted');
  const execution = readExecutionRecord(await bytes(world, last.execution));
  assert.equal(execution.outcome, 'end_unconfirmed');
  assert.equal(execution.jobDirectory, 'locked');
  assert.deepEqual(execution.failure, helperFailure('helper_start_failed'));
  assert.equal(world.witnessed.filter((call) => call.member !== 'build').length, 1);
});

test('anything else the slot API throws is an unconfirmed end, never a refusal to start', async (t) => {
  const world = await executionWorld(t);
  const run = executed(
    await executePlan(
      world.input({ ...allGreen, build: () => ({ throws: new Error('toy-fault') }) }),
    ),
  );
  const journal = loadJournal(world.journalRoot, run.run);
  const execution = readExecutionRecord(
    await bytes(world, journal.dispatches[0]!.terminal!.execution),
  );
  assert.equal(execution.outcome, 'end_unconfirmed');
  assert.equal(execution.jobDirectory, 'locked');
  assert.deepEqual(run.locked, [world.acquired[0]!.acquisition]);
});

test('a supervisor crash cleanup without an exit code is an interruption without a receipt', async (t) => {
  const world = await executionWorld(t);
  const run = executed(
    await executePlan(
      world.input({ ...allGreen, build: () => ({ outcome: 'crash_cleanup', cancel: null }) }),
    ),
  );
  assert.equal(run.reason, 'interrupted');
  const journal = loadJournal(world.journalRoot, run.run);
  const terminal = journal.dispatches[0]!.terminal!;
  assert.equal(terminal.entry, 'interrupted');
  const execution = readExecutionRecord(await bytes(world, terminal.execution));
  assert.equal(execution.outcome, 'ended');
  assert.equal(execution.exit, null);
});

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

test('stale outputs and reports of an earlier attempt are removed before the next; tracked ones are never touched', async (t) => {
  const world = await executionWorld(t, { externalReports: true });
  const checkout = world.world.toy.repository;
  // Attempt 1 writes a green report and a build output but fails; attempt 2 writes no report: the
  // stale green report must not count.
  const run = executed(
    await executePlan(
      world.input({
        ...allGreen,
        build: ends(0, undefined, (root) => {
          mkdirSync(join(root, 'toy/dist'), { recursive: true });
          writeFileSync(join(root, 'toy/dist/built.js'), 'built\n');
        }),
        beta: [ends(1, green), ends(0)],
      }),
    ),
  );
  assert.equal(existsSync(join(checkout, '.toy-reports/beta.json')), false);
  assert.equal(existsSync(join(world.reports, '.toy-reports/beta.json')), false);
  assert.equal(readFileSync(join(checkout, 'toy/dist/built.js'), 'utf8'), 'built\n');
  const beta = result(run, world, 'beta');
  assert.ok(beta.outcome === 'blocked' && beta.reason === 'no_results');
  // A report path naming a tracked file, or the same file in another case, blocks the obligation
  // before any dispatch. A new file in a folder that differs from a tracked one only in case is that
  // folder only where the file system folds case (Windows, macOS); elsewhere it is a folder of its own.
  const foldsCase = existsSync(join(checkout, 'DOCS'));
  for (const path of [
    'docs/toy.md',
    'DOCS/toy.md',
    ...(foldsCase ? ['Docs/new-report.json'] : []),
  ]) {
    const tracked = await executionWorld(t, { externalReports: true });
    const obligations = tracked.obligations((step) =>
      step.class === 'test' ? { report: { path, stdout: true } } : {},
    );
    const refused = executed(await executePlan(tracked.input(allGreen, { obligations })));
    assert.ok(
      refused.obligations
        .filter((entry) => entry.step !== tracked.stepOf('build').id)
        .every((entry) => entry.outcome === 'blocked' && entry.reason === 'output_unsafe'),
      path,
    );
    assert.equal(
      readFileSync(join(tracked.world.toy.repository, 'docs/toy.md'), 'utf8').startsWith('# Toy'),
      true,
    );
    assert.equal(tracked.witnessed.length, 1);
  }
});

test('the start is journalled whole before the command is handed to the slot API', async (t) => {
  const world = await executionWorld(t);
  await executePlan(world.input({ ...allGreen, beta: [ends(1, red), ends(0, green)] }));
  assert.equal(world.witnessed.length, 4);
  for (const [index, call] of world.witnessed.entries())
    assert.deepEqual(call.journal, { sequence: index + 1, terminal: null });
});

for (const cancel of ['runtime_limit', 'requested'] as const)
  test(`a job the slot API stopped (${cancel}) has no receipt, even with exit 0 and a green report`, async (t) => {
    const world = await executionWorld(t);
    const stopped = (exit: number) => (call: { member: string }, checkout: string) => {
      ends(exit, green)(call as never, checkout);
      return { outcome: 'ended', exitCode: exit, output: 'complete', cancel } as const;
    };
    for (const exit of [0, 1]) {
      const twin = await executionWorld(t);
      const run = executed(
        await executePlan(twin.input({ ...allGreen, build: stopped(exit) as never })),
      );
      assert.equal(run.verdict, 'blocked');
      assert.equal(run.reason, 'interrupted');
      const build = result(run, twin, 'build');
      assert.ok(build.outcome === 'blocked' && build.reason === 'interrupted');
      assert.equal(twin.witnessed.length, 1);
      const journal = loadJournal(twin.journalRoot, run.run);
      assert.equal(journal.dispatches[0]!.terminal?.entry, 'interrupted');
      const execution = readExecutionRecord(
        await bytes(twin, journal.dispatches[0]!.terminal!.execution),
      );
      assert.equal(execution.cancel, cancel);
      assert.equal(execution.outcome, 'ended');
    }
    // A stopped test is never retried.
    const run = executed(
      await executePlan(world.input({ ...allGreen, beta: stopped(1) as never })),
    );
    assert.equal(world.witnessed.filter((call) => call.member === 'beta').length, 1);
    assert.equal(result(run, world, 'beta').outcome, 'blocked');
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
  toy.run('config', 'core.autocrlf', 'true');
  unlinkSync(join(toy.repository, 'docs/toy.md'));
  toy.run('checkout', '--', 'docs/toy.md');
  assert.match(toy.run('ls-files', '--eol', '--', 'docs/toy.md'), /^i\/lf\s+w\/crlf/u);
  const run = executed(
    await executePlan(
      world.input({
        ...allGreen,
        build: ends(0, undefined, (checkout) => {
          const path = join(checkout, 'docs/toy.md');
          const bytes = readFileSync(path, 'utf8');
          assert.ok(bytes.startsWith('# Toy\r\n'));
          writeFileSync(path, bytes.replace('\r\n', '\n'));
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

test('a step in an autocrlf clone may restore blob bytes but cannot change the content or mix endings', async (t) => {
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
    if (edit === 'none' || edit === 'restore') {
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
