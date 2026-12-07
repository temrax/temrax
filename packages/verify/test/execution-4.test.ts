// Execution of an admitted plan, continued (see execution.test.ts): the binding check reads the
// object files and the temporary folder as they are at each check. A temporary index of the check
// that lies in the checkout is never an input of a step, and a tree object whose file is replaced
// under its name after the start is judged as Git reads it then. Fixtures: support/execution-cases.ts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import { executePlan, loadJournal, readExecutionRecord } from '../src/index.ts';
import { ends, executionWorld } from './support/execution.ts';
import { allGreen, bytes, executed, result } from './support/execution-cases.ts';

const temporaryVariables = ['TMPDIR', 'TEMP', 'TMP'] as const;

/** Runs `work` with every temporary-folder variable naming `folder`, then puts them back. */
async function withTemporaryFolder<T>(folder: string, work: () => Promise<T>): Promise<T> {
  const saved = temporaryVariables.map((name) => [name, process.env[name]] as const);
  for (const name of temporaryVariables) process.env[name] = folder;
  try {
    return await work();
  } finally {
    for (const [name, value] of saved)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  }
}

test("a temporary folder in an ignored folder of the checkout leaves a command's inputs unchanged", async (t) => {
  const world = await executionWorld(t);
  // `toy-build-output/` is ignored by the toy tree: the checks' temporary indexes are made in it.
  const temporary = join(world.world.toy.repository, 'toy-build-output', 'tmp');
  mkdirSync(temporary, { recursive: true });
  const run = executed(
    await withTemporaryFolder(temporary, () => executePlan(world.input(allGreen))),
  );
  assert.equal(run.verdict, 'passed');
  const journal = loadJournal(world.journalRoot, run.run);
  assert.equal(journal.dispatches.length, 3);
  for (const entry of journal.dispatches) {
    const execution = readExecutionRecord(await bytes(world, entry.terminal!.execution));
    // The commands write only their own reports, which are no input: the inputs right after a
    // command are those right before it, with no index of a check among them.
    assert.ok(execution.schemaVersion === 2 && execution.inputs !== null);
    assert.equal(execution.inputs.after, execution.inputs.before);
  }
});

test('a tree object whose file is replaced under its name after the start is judged as Git reads it then', async (t) => {
  const world = await executionWorld(t);
  const { toy } = world.world;
  const { head, base } = world.admission.binding;
  const raw = (...args: string[]) =>
    execFileSync(toy.git, ['-C', toy.repository, ...args], {
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    });
  // The bound tree's `toy/src` and the base's, which names another blob for `alpha.ts`.
  const bound = toy.run('rev-parse', `${head}:toy/src`);
  const other = raw('cat-file', 'tree', `${base}:toy/src`);
  assert.notEqual(toy.run('rev-parse', `${base}:toy/src`), bound);
  const replace = (checkout: string) => {
    const file = join(checkout, '.git', 'objects', bound.slice(0, 2), bound.slice(2));
    chmodSync(file, 0o644);
    writeFileSync(file, deflateSync(Buffer.concat([Buffer.from(`tree ${other.length}\0`), other])));
    // The repository's own index names what the replaced file names; the files on disk stay.
    toy.run('read-tree', head);
  };
  const run = executed(
    await executePlan(world.input({ ...allGreen, build: ends(0, undefined, replace) })),
  );
  const build = result(run, world, 'build');
  assert.ok(build.outcome === 'blocked' && build.reason === 'tree_changed');
  const journal = loadJournal(world.journalRoot, run.run);
  const execution = readExecutionRecord(
    await bytes(world, journal.dispatches[0]!.terminal!.execution),
  );
  assert.equal(execution.tree, 'changed');
  assert.equal(world.witnessed.length, 1);
});
