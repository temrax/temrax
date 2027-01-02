// Output retention errors, unreadable folders, disappearing files and byte limits for command verify.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename, join } from 'node:path';
import test from 'node:test';
import type { Execution } from '@temrax/supervisor/execution';
import { watchCommands } from '../src/commands/answer.ts';
import { copyPath, outputPath } from '../src/commands/judge.ts';
import { cures, withLeftRunning } from '../src/cures.ts';
import { EXIT } from '../src/outcome.ts';
import {
  command,
  commandWorld,
  configuration,
  FAILED,
  PASSED,
  type ToolPlan,
} from './support/test-command.ts';
import { makeHost } from './support/world.ts';

const plan = (value: ToolPlan) => ({ 'plan.json': JSON.stringify(value) });
const own = configuration([command()]);
const WINDOWS = process.platform === 'win32';

test('a run whose output cannot be kept ends like one whose output is kept', async (t) => {
  const tool = plan({ print: 'an error', exit: 1, write: { 'target/a.xml': FAILED } });
  const end = async (...blocked: string[]) => {
    const world = commandWorld(t, tool, own);
    const verifying = join(world.home, '.temrax', 'state', 'verify');
    const execution = (slot: string): Execution => {
      const real = world.host.execution(slot);
      if (blocked.length === 0 || basename(slot) !== 'adapter') return real;
      return async (request) => {
        // The report is read after the command ended and before anything of it is kept.
        if (JSON.parse(request.input).operation !== 'evidence') return real(request);
        const [journal] = readdirSync(join(verifying, 'journal'));
        const [run] = readdirSync(join(verifying, 'journal', journal!));
        const folder = join(verifying, 'results', createHash('sha256').update(run!).digest('hex'));
        // Folders stand where these files have to be.
        for (const name of blocked) mkdirSync(join(folder, name), { recursive: true });
        return real(request);
      };
    };
    const { exit, line } = await world.verify({}, { execution });
    const [{ output, reports, ...answer }] = line.commands;
    const { outcome, stopped, reason, hint } = line;
    return { kept: [output, reports], told: { exit, outcome, stopped, reason, hint, answer } };
  };
  const [free, blocked, silent] = await Promise.all([
    end(),
    end('output-tests.log', 'report-tests-1.xml'),
    end('output-tests.log'),
  ]);
  assert.ok(free!.kept.every((entry) => entry !== undefined));
  assert.deepEqual(blocked!.kept, [undefined, undefined]);
  assert.deepEqual([silent!.kept[0], silent!.kept[1].length], [undefined, 1]);
  assert.equal(free!.told.hint, withLeftRunning(cures.redTestOfCommand));
  for (const { told } of [blocked!, silent!]) {
    assert.equal(told.hint, withLeftRunning(cures.redTestOfSilentCommand));
    const { hint: _expectedHint, ...expectedRest } = free!.told;
    const { hint: _actualHint, ...actualRest } = told;
    assert.deepEqual(actualRest, expectedRest);
  }
  assert.deepEqual([free!.told.reason, free!.told.answer.failed], ['red_evidence', ['keeps']]);
});

test(
  'a command that failed stays red beside a folder that cannot be read',
  {
    skip:
      WINDOWS || process.getuid?.() === 0 ? 'this user can read every folder of the test' : false,
  },
  async (t) => {
    const ended = async (files: string, exit: number) => {
      const write = { 'target/a.xml': PASSED, 'target/locked/b.xml': PASSED };
      const tool = plan({ write, lock: 'target/locked', exit });
      const tests = command({ reports: [{ files }] });
      const world = commandWorld(t, tool, configuration([tests]));
      const { line } = await world.verify();
      chmodSync(join(world.repository, 'target/locked'), 0o755);
      const [{ failed, problems }] = line.commands ?? [{}];
      assert.deepEqual(failed, [], JSON.stringify(line));
      assert.equal(line.green, null);
      return { reason: line.reason, hint: line.hint, problems };
    };
    const [red, blocked, beside] = await Promise.all([
      ended('target/**/*.xml', 1),
      ended('target/**/*.xml', 0),
      // The search does not reach the folder. Nobody knows what the command read there.
      ended('target/*.xml', 0),
    ]);
    const problems = ['"target/locked" cannot be read, so a report that lies there is missing.'];
    const hint = withLeftRunning(cures.unread(['target/locked']));
    assert.deepEqual(red, {
      reason: 'red_evidence',
      hint: withLeftRunning(cures.silentCommand),
      problems,
    });
    assert.deepEqual(blocked, { reason: 'no_results', hint, problems });
    assert.deepEqual(beside, { reason: 'no_results', hint, problems: [] });
  },
);

test('a file that disappears while Temrax looks blocks nothing, and one it cannot read does', async (t) => {
  const real = fs.lstatSync;
  const realAsync = fsPromises.lstat;
  const ended = async (code: 'ENOENT' | 'EACCES', exit = 0) => {
    const write = { 'target/a.xml': PASSED, 'target/cache/entry.txt': 'of a daemon' };
    const world = commandWorld(t, plan({ write, exit }), own);
    const entry = join(world.repository, 'target', 'cache', 'entry.txt');
    const lstatSync = (path: string, ...rest: []) => {
      if (path !== entry) return real(path, ...rest);
      throw Object.assign(new Error('as the system says it'), { code });
    };
    const lstat = async (path: string, ...rest: []) => {
      if (path !== entry) return realAsync(path, ...rest);
      throw Object.assign(new Error('as the system says it'), { code });
    };
    Object.assign(fs, { lstatSync });
    Object.assign(fsPromises, { lstat });
    syncBuiltinESMExports();
    try {
      const { line } = await world.verify();
      return [line.outcome, line.reason, line.hint];
    } finally {
      Object.assign(fs, { lstatSync: real });
      Object.assign(fsPromises, { lstat: realAsync });
      syncBuiltinESMExports();
    }
  };
  assert.deepEqual(await ended('ENOENT'), ['passed', null, undefined]);
  const hint = cures.unread(['target/cache/entry.txt']);
  assert.ok(hint.includes('"target/cache/entry.txt"'), hint);
  assert.deepEqual(await ended('EACCES'), ['blocked', 'no_results', withLeftRunning(hint)]);
  assert.deepEqual(await ended('EACCES', 1), [
    'failed',
    'red_evidence',
    withLeftRunning(cures.silentCommand),
  ]);
});

test('a long output keeps its end, and an interrupted command keeps what it printed', (t) => {
  const root = realpathSync.native(makeHost(t).root);
  const put = (path: string, text: string) => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  // The limit counts bytes, and the umlaut has two.
  put(outputPath('long'), `the start${'.'.repeat(1024 * 1024 - 2)}äthe end`);
  put(outputPath('streams'), 'an error');
  put(copyPath('streams', 0), 'a report\n');
  put(outputPath('quiet'), '');
  put(outputPath('exact'), 'x'.repeat(1024 * 1024));
  put(outputPath('over'), `y${'x'.repeat(1024 * 1024)}`);
  const limit = 1024 * 1024;
  put(copyPath('both', 0), 'r'.repeat(limit + 5));
  put(outputPath('both'), `${'e'.repeat(limit)}the end`);
  const commands = ['long', 'streams', 'both', 'exact', 'over', 'quiet'].map((name) => ({
    name,
    format: 'junit-xml',
  }));
  using watch = watchCommands(
    root,
    commands,
    () => undefined,
    () => null,
  );
  const { commands: [long, streams, both, exact, over, ...rest] = [] } = watch.answer({
    folder: join(root, 'kept'),
    passed: new Set(),
  });
  const kept = readFileSync(long!.output!, 'utf8');
  assert.match(kept, /^\[16 earlier bytes are left out\]\n\.+äthe end$/u);
  assert.deepEqual([streams!.exit, streams!.problems], [null, ['The command did not finish.']]);
  assert.equal(readFileSync(streams!.output!, 'utf8'), 'a report\nan error');
  // What just fits is kept as it is.
  assert.equal(readFileSync(exact!.output!, 'utf8'), 'x'.repeat(limit));
  const notice = '[1 earlier bytes are left out]\n';
  assert.equal(readFileSync(over!.output!, 'utf8'), notice + 'x'.repeat(limit));
  // One limit and one notice at the top, also for two streams.
  assert.equal(
    readFileSync(both!.output!, 'utf8'),
    `[${limit + 12} earlier bytes are left out]\n${'e'.repeat(limit - 7)}the end`,
  );
  assert.deepEqual(rest, []);
  // What printed nothing leaves no file.
  const names = ['both', 'exact', 'long', 'over', 'streams'].map((name) => `output-${name}.log`);
  assert.deepEqual(readdirSync(join(root, 'kept')).sort(), names);
});
