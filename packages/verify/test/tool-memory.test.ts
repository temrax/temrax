// A command hashes the bytes of a tool file once while the system reports the same file, size and
// times. The readings are counted where the product opens the files.
import assert from 'node:assert/strict';
import fs, {
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { inCommand } from '@temrax/core';
import { environmentProfileDigest, executePlan, type ToolCommand } from '../src/index.ts';
import { ends, executionWorld, toyEnvironment } from './support/execution.ts';
import { executed, green } from './support/execution-cases.ts';
import { temporaryFolder } from './support/world.ts';

/** Two tools that share a runtime, as test commands bind them, and what the product opens of them. */
function sharedTools(t: TestContext, { age }: { readonly age: number }) {
  const folder = temporaryFolder(t, 'tool-memory');
  const [runtime, runner] = ['runtime', 'runner'].map((name) => {
    const path = join(folder, name);
    writeFileSync(path, `toy ${name}`);
    // A whole number, which can be put back exactly.
    utimesSync(path, 1, 1);
    return path;
  }) as [string, string];
  const tools: ReadonlyMap<string, ToolCommand> = new Map([
    ['node', { executable: runtime, args: [runner] }],
    ['toy-compiler', { executable: runtime, args: ['--toy-compile'] }],
  ]);
  // The system sets the time of a change, so an older file needs a later clock.
  const now = Date.now;
  t.mock.method(Date, 'now', () => now() + age);
  const opened: string[] = [];
  const open = fs.openSync;
  const watched = t.mock.method(fs, 'openSync', (...given: Parameters<typeof fs.openSync>) => {
    if (String(given[0]).startsWith(folder)) opened.push(String(given[0]));
    return open(...given);
  });
  syncBuiltinESMExports();
  t.after(() => {
    watched.mock.restore();
    syncBuiltinESMExports();
  });
  return { folder, runtime, runner, tools, opened };
}

const profileOf = (tools: ReadonlyMap<string, ToolCommand>) =>
  environmentProfileDigest(toyEnvironment, tools);

/** Other bytes of the same length with the old times put back. */
function swapBytes(path: string) {
  const { atime, mtime, size } = statSync(path);
  writeFileSync(path, 'x'.repeat(size));
  utimesSync(path, atime, mtime);
}

/** Another file under the same name, with the size and times of the one before. */
function replaceFile(path: string) {
  const { atime, mtime, size } = statSync(path);
  writeFileSync(path + '-other', 'y'.repeat(size));
  utimesSync(path + '-other', atime, mtime);
  renameSync(path + '-other', path);
}

test('a command opens an unchanged tool file once, and the next command opens it again', async (t) => {
  const { tools, runtime, runner, opened } = sharedTools(t, { age: 60_000 });
  const alone = profileOf(tools);
  opened.length = 0;
  for (let command = 1; command <= 2; command++) {
    await inCommand(async () => {
      assert.equal(profileOf(tools), alone);
      assert.equal(profileOf(tools), alone);
    });
    assert.equal(opened.filter((path) => path === runtime).length, command);
    assert.equal(opened.filter((path) => path === runner).length, command);
  }
});

for (const change of [swapBytes, replaceFile])
  test(`a tool is hashed anew after ${change.name}, whatever its size and times say`, async (t) => {
    const { tools, runtime } = sharedTools(t, { age: 60_000 });
    await inCommand(async () => {
      const before = profileOf(tools);
      // Longer than a tick of the clock that stamps a change.
      await delay(50);
      change(runtime);
      const after = profileOf(tools);
      assert.notEqual(after, before, change.name);
      assert.equal(profileOf(tools), after, change.name);
      await delay(50);
      writeFileSync(runtime, 'toy runtime');
      assert.equal(profileOf(tools), before, change.name);
    });
  });

test('a tool that changed only just now is opened every time', async (t) => {
  const { tools, runtime, opened } = sharedTools(t, { age: 0 });
  await inCommand(async () => {
    const before = profileOf(tools);
    assert.equal(profileOf(tools), before);
    assert.equal(opened.filter((path) => path === runtime).length, 2);
    swapBytes(runtime);
    assert.notEqual(profileOf(tools), before);
  });
});

test('a tool that became a link is refused although its bytes are known', async (t) => {
  const { tools, runtime, folder } = sharedTools(t, { age: 60_000 });
  await inCommand(async () => {
    profileOf(tools);
    renameSync(runtime, join(folder, 'moved'));
    try {
      symlinkSync(join(folder, 'moved'), runtime, 'file');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
      return t.skip('host does not allow creating file symlinks');
    }
    assert.throws(() => profileOf(tools), { message: 'A tool file must be a regular file' });
  });
});

for (const changed of [false, true])
  test(`a command that ${changed ? 'changes' : 'keeps'} a known tool ${changed ? 'stops' : 'passes'} the run`, async (t) => {
    const { tools, runtime } = sharedTools(t, { age: 60_000 });
    const world = await executionWorld(t, { profile: profileOf(tools) });
    const act = () => (changed ? swapBytes(runtime) : void readFileSync(runtime));
    const input = world.input(
      { build: ends(0), beta: ends(0, green, act), alpha: ends(0, green) },
      { tools },
    );
    const run = executed(await inCommand(() => executePlan(input)));
    assert.equal(run.verdict, changed ? 'blocked' : 'passed');
    const blocked = run.obligations.find((entry) => entry.outcome === 'blocked');
    assert.equal(blocked?.outcome === 'blocked' && blocked.reason, changed && 'profile_changed');
  });
