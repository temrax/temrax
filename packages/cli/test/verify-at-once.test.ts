// `temrax verify run` beside another one, at the command itself: worktrees of one repository at the
// same time, one checkout twice, and a test that outlives the Temrax that started it: ended by the
// next command when that Temrax is proven gone, left alone when it lives or cannot be judged. The tests of
// the projects write a witness when they begin and end, so no case rests on a guessed time. Every
// name is invented; no network, no port.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import type { Execution } from '@temrax/supervisor/execution';
import { ENDED_EARLIER } from '../src/checkout-owner.ts';
import { run } from '../src/cli.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { git } from './support/gate-world.ts';
import { gitPath, makeHost } from './support/world.ts';

const SETTINGS = {
  schemaVersion: 7,
  operation: { mode: 'single-user' },
  evidence: { verify: { effectLevel: 'required' } },
};

/** A project whose only test writes a witness and then waits for the file `go` beside the project. */
function project(t: TestContext) {
  const { host, root, home, output } = makeHost(t);
  const main = join(root, 'main');
  mkdirSync(join(main, 'test'), { recursive: true });
  const files = {
    'package.json': JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs"' } }),
    'temrax.config.json': JSON.stringify(SETTINGS),
    'test/a.test.mjs': `
      import { appendFileSync, existsSync } from 'node:fs';
      import { basename } from 'node:path';
      import test from 'node:test';
      const name = basename(process.cwd());
      const say = (word) => appendFileSync(${JSON.stringify(join(root, 'witness'))}, word + ' ' + name + ' ' + process.pid + '\\n');
      test('passes in its own time', async () => {
        say('begin');
        for (const end = Date.now() + 120000; !existsSync(${JSON.stringify(join(root, 'go'))}); )
          if (Date.now() > end) throw new Error('nobody let the test go');
          else await new Promise((resolve) => setTimeout(resolve, 50));
        say('end');
      });
    `,
  };
  for (const [name, text] of Object.entries(files)) writeFileSync(join(main, name), text);
  const commit = (folder: string, message: string) => {
    git(folder, ['add', '--all']);
    git(folder, ['commit', '--quiet', '--message', message]);
    return git(folder, ['rev-parse', 'HEAD']);
  };
  git(main, ['init', '--quiet', '--initial-branch=main']);
  const base = commit(main, 'Start');
  const worktree = (name: string, files: Readonly<Record<string, string>> = {}) => {
    const folder = join(root, name);
    git(main, ['worktree', 'add', '--quiet', '-b', name, folder, base]);
    writeFileSync(join(folder, `${name}.txt`), name);
    for (const [path, text] of Object.entries(files)) writeFileSync(join(folder, path), text);
    return { folder, head: commit(folder, `Change ${name}`) };
  };
  const witness = () =>
    existsSync(join(root, 'witness'))
      ? readFileSync(join(root, 'witness'), 'utf8').trim().split('\n')
      : [];
  const until = async (done: () => boolean, what: string) => {
    for (const end = Date.now() + 120_000; !done(); await delay(50))
      assert.ok(Date.now() < end, `${what}: ${witness().join(', ')}`);
  };
  const argv = (folder: string, operation = 'run', ...more: readonly string[]) => [
    ...['verify', operation, '--repository', folder, '--base', base, '--git', gitPath(), ...more],
  ];
  const verify = (folder: string, ...rest: readonly string[]) => verifyOn({}, folder, ...rest);
  const verifyOn = async (seams: Partial<Host>, folder: string, ...rest: readonly string[]) => {
    const lines: string[] = [];
    const write = (line: string) => void lines.push(line);
    const exit = await run(argv(folder, ...rest), { ...host, write, ...seams });
    return { exit, answer: JSON.parse(lines.at(-1)!) };
  };
  return {
    ...{ host, root, home, output, worktree, witness, until, argv, verify, verifyOn },
    /** A Temrax of its own process that verifies `folder`; the answer ends it hard. */
    async stopped(folder: string, name: string) {
      const source = (file: string) =>
        JSON.stringify(pathToFileURL(join(import.meta.dirname, '..', 'src', file)).href);
      const program = `
        const { run } = await import(${source('cli.ts')});
        const { processHost } = await import(${source('host.ts')});
        await run(${JSON.stringify(argv(folder))}, { ...processHost(), home: ${JSON.stringify(home)} });`;
      const temrax = spawn(process.execPath, ['--input-type=module', '--eval', program], {
        stdio: ['ignore', 'ignore', 'inherit'],
      });
      t.after(() => temrax.kill('SIGKILL'));
      await until(
        () => witness().some((line) => line.startsWith(`begin ${name} `)),
        'the test begins',
      );
      temrax.kill('SIGKILL');
      await once(temrax, 'exit');
    },
    /** The folders of the verifications, without the record of the owners. */
    folders: () =>
      readdirSync(join(placesOf(home).state, 'verify', 'jobs'))
        .filter((name) => name !== 'owners')
        .map((name) => join(placesOf(home).state, 'verify', 'jobs', name)),
    begun: (name: string) => witness().some((line) => line.startsWith(`begin ${name} `)),
    letGo: () => writeFileSync(join(root, 'go'), ''),
    jobs: () => readdirSync(join(placesOf(home).state, 'verify', 'jobs')),
    reports: () =>
      readdirSync(join(placesOf(home).state, 'verify')).filter((name) =>
        name.startsWith('reports-'),
      ),
  };
}

const RED = {
  'test/red.test.mjs':
    "import test from 'node:test';\ntest('green', () => {});\ntest('red', () => { throw new Error('no'); });\n",
};
/** What an answer says of its own run. */
const told = ({ exit, answer }: { readonly exit: number; readonly answer: any }) => {
  const { outcome, reason, stopped, counts, failures = [] } = answer;
  const failed = failures.map((step: { failed: unknown }) => step.failed);
  return { exit, outcome, reason, stopped, counts, failed };
};

test('two worktrees of one repository verify at the same moment, each with its own result', async (t) => {
  const p = project(t);
  const [left, right] = [p.worktree('left'), p.worktree('right', RED)];
  const both = Promise.all([p.verify(left.folder), p.verify(right.folder)]);
  // Both tests have begun before either may end.
  await p.until(() => p.begun('left') && p.begun('right'), 'both tests begin');
  p.letGo();
  const results = await both;
  const [green, red] = results.map(told);
  assert.partialDeepStrictEqual(green, { exit: EXIT.passed, outcome: 'passed', failed: [] });
  assert.partialDeepStrictEqual(red, { reason: 'red_evidence', failed: [['red']] });
  // Alone each of them says the same.
  assert.deepEqual(told(await p.verify(left.folder)), green);
  assert.deepEqual(told(await p.verify(right.folder)), red);
  // Nothing piles up: only the record of the owners stays.
  assert.deepEqual(p.jobs(), ['owners']);
});

test('a verification held at its adapter disturbs no other worktree, and each gets its own answer', async (t) => {
  const p = project(t);
  p.letGo();
  const left = p.worktree('left');
  const right = p.worktree('right', RED);
  // A job of the left one works where its adapter does, until the right one is through.
  const [held, release] = [join(p.root, 'held'), join(p.root, 'release')];
  const hold = `
    const { existsSync, writeFileSync } = require('node:fs');
    writeFileSync(${JSON.stringify(held)}, '');
    const look = setInterval(() => existsSync(${JSON.stringify(release)}) && clearInterval(look), 50);`;
  const execution = (slot: string): Execution => {
    const real = p.host.execution(slot);
    if (basename(slot) !== 'adapter') return real;
    return async (request) => {
      if (!existsSync(held)) await real({ ...request, args: ['--eval', hold], input: '' });
      return real(request);
    };
  };
  const waiting = p.verifyOn({ execution }, left.folder);
  await p.until(() => existsSync(held), 'the job of the left one works');
  const red = await p.verify(right.folder);
  writeFileSync(release, '');
  const green = await waiting;
  assert.partialDeepStrictEqual(told(green), { exit: EXIT.passed, outcome: 'passed', failed: [] });
  assert.partialDeepStrictEqual(told(red), {
    ...{ exit: EXIT.domainBlocked, reason: 'red_evidence' },
    failed: [['red']],
  });
  // Alone each of them says the same.
  assert.deepEqual(told(await p.verify(left.folder)), told(green));
  assert.deepEqual(told(await p.verify(right.folder)), told(red));
  assert.deepEqual(p.jobs(), ['owners']);
});

test('a second verification of one checkout stops at once and leaves the first one alone', async (t) => {
  const p = project(t);
  const { folder } = p.worktree('only');
  const first = p.verify(folder);
  await p.until(() => p.begun('only'), 'the first test begins');
  const link = join(p.root, 'link');
  symlinkSync(folder, link, 'junction');
  // Whatever it would do, and by whatever name. Nothing of it starts.
  const execution = () => assert.fail('started a job beside the first one');
  for (const [operation, at, more] of [
    ['run', link, []],
    ['run', folder, []],
    ['run', join(folder, 'test'), []],
    ['plan', folder, []],
    ['recheck', folder, ['--green', 'a'.repeat(64)]],
  ] as const) {
    const { exit, answer } = await p.verifyOn({ execution }, at, operation, ...more);
    assert.deepEqual([exit, answer.refusal], [EXIT.refused, 'checkout_busy'], operation);
    // The first one lives: it is named with since when, until when and the command that ends it.
    const [, since, latest] =
      /^Another Temrax verification is running in this checkout\. Start again when it has ended\. Its tests run since (\S+) and end by themselves at (\S+) at the latest\. To end them now: temrax slot cancel --acquisition [0-9a-f]{32}$/u.exec(
        answer.message,
      ) ?? [];
    assert.ok(since !== undefined && latest !== undefined, answer.message);
    // The step may run for the hour every project starts with.
    assert.equal(Date.parse(latest!) - Date.parse(since!), 3_600_000);
    assert.ok(Date.parse(since!) <= Date.now());
  }
  assert.equal(p.output.stderr, '');
  // The job of a merge queue asks for the checkout before it reads its plan.
  const lines: string[] = [];
  const queue = ['verify', 'queue-run', '--repository', folder, '--git', gitPath()];
  const folders = ['--plan', p.home, '--out', p.home, '--attempt', '1'];
  const host = { ...p.host, execution, write: (line: string) => void lines.push(line) };
  assert.equal(await run([...queue, ...folders], host), EXIT.refused);
  assert.equal(JSON.parse(lines.at(-1)!).refusal, 'checkout_busy');
  p.letGo();
  assert.equal((await first).answer.outcome, 'passed');
  assert.equal(p.witness().length, 2);
  assert.equal((await p.verify(folder)).answer.outcome, 'passed');
});

test('the command a refusal names ends the tests of the living verification', async (t) => {
  const p = project(t);
  const { folder } = p.worktree('only');
  const first = p.verify(folder);
  await p.until(() => p.begun('only'), 'the first test begins');
  const refused = await p.verify(folder);
  const [, acquisition] = /temrax slot cancel --acquisition ([0-9a-f]{32})$/u.exec(
    refused.answer.message,
  )!;
  const lines: string[] = [];
  const host = { ...p.host, write: (line: string) => void lines.push(line) };
  const cancel = ['slot', 'cancel', '--acquisition', acquisition!, '--config-dir', folder];
  assert.equal(await run(cancel, host), EXIT.passed, lines.join());
  const { exit, answer } = await first;
  assert.notEqual(exit, EXIT.passed);
  assert.notEqual(answer.outcome, 'passed');
  // Its test was ended and never reached its last line; the checkout is free at once.
  p.letGo();
  assert.equal((await p.verify(folder)).answer.outcome, 'passed');
  assert.equal(p.witness().filter((line) => line.startsWith('end only ')).length, 1);
});

test('a test whose Temrax was stopped is ended by the next command of its checkout, and by no other', async (t) => {
  const p = project(t);
  const [{ folder }, other] = [p.worktree('left'), p.worktree('right')];
  await p.stopped(folder, 'left');
  const [leftBehind] = p.witness();
  // Another checkout verifies beside it and ends nothing: the test of the first one is still there.
  const right = p.verify(other.folder);
  await p.until(() => p.begun('right'), 'the other test begins');
  assert.equal(p.folders().length, 2);
  assert.equal(p.output.stderr, '');

  // The next command of the same checkout ends what the stopped one left, says so and goes on.
  const again = p.verify(folder);
  await p.until(
    () => p.witness().filter((line) => line.startsWith('begin left ')).length === 2,
    'the test begins again',
  );
  assert.equal(p.output.stderr, ENDED_EARLIER + '\n');
  assert.equal(
    ENDED_EARLIER,
    'An earlier Temrax command was stopped before it finished. Its tests have been ended, starting again.',
  );
  p.letGo();
  assert.equal((await again).answer.outcome, 'passed');
  assert.equal((await right).answer.outcome, 'passed');
  // The test that was left behind never reached its end; the two others did.
  const ends = p.witness().filter((line) => line.startsWith('end '));
  assert.ok(!ends.includes(leftBehind!.replace('begin', 'end')), ends.join());
  assert.deepEqual(ends.map((line) => line.split(' ')[1]).sort(), ['left', 'right']);
  assert.equal(p.output.stderr, ENDED_EARLIER + '\n');
  assert.deepEqual([p.jobs(), p.reports()], [['owners'], []]);
});

test('a test whose starter cannot be proven gone keeps its checkout until it has ended', async (t) => {
  const p = project(t);
  const { folder } = p.worktree('left');
  await p.stopped(folder, 'left');
  const [leftBehind] = p.witness();
  const [verification] = p.folders();
  const refusedOnce = async (what: string) => {
    // A command that ends the tests and starts them again answers only when the new ones are
    // through. Its line and its new start are seen at once, so the test does not wait for that.
    let answered = false;
    const run = p.verify(folder).finally(() => (answered = true));
    for (; !answered; await delay(100)) {
      if (p.output.stderr === '' && p.witness().length === 1) continue;
      run.catch(() => {});
      p.letGo();
      assert.fail(what + ': the tests were ended or started again');
    }
    const { exit, answer } = await run;
    assert.deepEqual([exit, answer.refusal], [EXIT.refused, 'checkout_busy'], what);
    assert.match(
      answer.message,
      /^A job of an earlier Temrax verification still runs in this checkout\. Start again when it has ended\. Its tests run since \S+ and end by themselves at \S+ at the latest\. To end them now: temrax slot cancel --acquisition [0-9a-f]{32}$/u,
      what,
    );
  };
  // A note that names a process nobody can judge, a note of another form, and none at all.
  const note = join(verification!, 'starter');
  const written = JSON.parse(readFileSync(note, 'utf8')) as { pid: number; created: string };
  const { pid } = written;
  for (const [what, text] of [
    // The note of the ended starter itself, with one field more: another form, so it lives.
    ['a third field', JSON.stringify({ ...written, version: 2 })],
    ['a birth time nobody can compare', JSON.stringify({ pid, created: 'x' })],
    ['a living process', JSON.stringify({ pid: process.pid, created: 'x' })],
    ['no record', '[]'],
    ['no note', null],
  ] as const) {
    if (text === null) rmSync(note);
    else writeFileSync(note, text);
    await refusedOnce(what);
  }
  assert.equal(p.output.stderr, '');
  assert.equal(p.witness().length, 1);
  // It was never ended: let go, it reaches its own end, and then the checkout is free.
  p.letGo();
  await p.until(() => p.witness().includes(leftBehind!.replace('begin', 'end')), 'the test ends');
  let after = await p.verify(folder);
  const busy = () => after.answer.refusal === 'checkout_busy';
  for (const end = Date.now() + 30_000; busy() && Date.now() < end; await delay(200))
    after = await p.verify(folder);
  assert.equal(after.answer.outcome, 'passed', JSON.stringify(after.answer));
  assert.equal(p.output.stderr, '');
  assert.deepEqual([p.jobs(), p.reports()], [['owners'], []]);
});
