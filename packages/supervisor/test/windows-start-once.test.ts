// What one start of a command costs on Windows in processes, and what each of them protects. The
// programs are counted where Node creates them; keeper, checker, folders and jobs are real.
import { freshHelperStore, privateTestFolder } from './support/helper-store.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { nativeExecution } from '../src/execution.ts';
import { HelperFailure } from '../src/helper.ts';
import { identityProbe, provisionCurrentHelper } from '../src/host.ts';
import { cancel, inspect, recover, start, stillRunning } from '../src/windows/index.ts';
import type { Ticket } from '../src/windows/index.ts';
import { keeperArguments } from '../src/windows/provision.ts';
import { injected, refusedSync } from './support/inject.ts';

const onWindows = { skip: process.platform !== 'win32' };
type Call = (file: string, args: unknown, ...rest: unknown[]) => unknown;

/** What a call starts: the keeper's verb, or the program's name. */
function program(file: string, args: unknown): string {
  const name = basename(file).toLowerCase();
  return name === 'python.exe' ? String((args as string[])[keeperArguments('', []).length]) : name;
}

/** Runs `body` and gives the programs this process created meanwhile, in order. */
async function counted<T>(body: () => Promise<T> | T): Promise<{ result: T; started: string[] }> {
  const started: string[] = [];
  const note = (original: unknown, file: string, args: unknown, ...rest: unknown[]) => {
    started.push(program(file, args));
    return (original as Call)(file, args, ...rest);
  };
  const result = await injected({ spawn: note, spawnSync: note, execFileSync: note }, body);
  return { result, started };
}

function world(t: TestContext) {
  freshHelperStore(t);
  const slot = privateTestFolder('temrax-start-once-');
  t.after(() => rmSync(slot, { recursive: true, force: true, maxRetries: 5 }));
  const command = { executable: process.execPath, cwd: slot, args: ['-e', ''] };
  provisionCurrentHelper();
  return { slot, command };
}

async function ended(ticket: Ticket): Promise<void> {
  const until = Date.now() + 60_000;
  while (inspect(ticket).state !== 'confirmed-end') {
    assert.ok(Date.now() < until, 'the job has no confirmed end');
    await delay(50);
  }
}

const requestOf = (ticket: Ticket) =>
  readFileSync(join(ticket.slot, `generation-${ticket.generation}`, 'request'), 'utf8').split('\n');

// The first test of this file that starts a job: only here the creation time is not known yet.
test(
  'the creation time of this process is asked until one answer is exact, then never again',
  onWindows,
  async (t) => {
    const { slot, command } = world(t);
    const answers: [string, (file: string) => unknown][] = [
      ['a call that did not run', (file) => refusedSync(file)],
      ['no creation time', () => ({ status: 0, signal: null, stdout: 'unknown', stderr: '' })],
    ];
    for (const [what, answer] of answers)
      await injected(
        {
          spawnSync: (original, file, args, ...rest) =>
            program(file, args) === 'birth'
              ? answer(file)
              : (original as Call)(file, args, ...rest),
        },
        async () => {
          await assert.rejects(start(slot, command), HelperFailure, what);
          assert.equal(recover(slot), undefined, what + ': nothing reserved');
        },
      );
    const births = (started: string[]) => started.filter((name) => name === 'birth').length;
    const first = await counted(() => start(slot, command));
    assert.equal(births(first.started), 1);
    await ended(first.result);
    const second = await counted(() => start(slot, command));
    assert.equal(births(second.started), 0);
    await ended(second.result);
    // Windows' own answer for this process, asked anew, is what both requests recorded.
    const { pid, created } = identityProbe().current();
    for (const ticket of [first.result, second.result])
      assert.deepEqual(requestOf(ticket).slice(3), [String(pid), created]);
  },
);

test(
  'the kept creation time answers for no other process: a reused number is another process',
  onWindows,
  async (t) => {
    const { slot, command } = world(t);
    const ticket = await start(slot, command);
    await ended(ticket);
    const { pid, created } = identityProbe().current();
    // A reservation nothing has bound, made by a process of the given number and creation time.
    const reserved = (generation: number, born: string): Ticket => {
      const folder = join(slot, `generation-${generation}`);
      const token = randomUUID();
      mkdirSync(folder);
      writeFileSync(
        join(folder, 'request'),
        [randomUUID(), token, 'invented-fingerprint', pid, born].join('\n'),
      );
      return { slot, generation, token };
    };
    // Its maker lives, as Windows says: the launch may still come.
    assert.deepEqual(inspect(reserved(2, created)), { state: 'unconfirmed', reason: 'starting' });
    // The same number with another creation time: that maker has ended, so the launch never comes.
    const earlier = String(BigInt(created) - 1n);
    assert.deepEqual(inspect(reserved(3, earlier)), { state: 'launch-failed' });
  },
);

const keeperVerbs = ['birth', 'identity', 'seal', 'cleanup'];
const asked = (started: string[]) => started.filter((name) => keeperVerbs.includes(name));
const quick = (cwd: string, script: string) => ({
  executable: process.execPath,
  cwd,
  args: ['-e', script],
  env: {},
  input: '',
});

test(
  'a job waited for by the process that started it costs no helper call from start to confirmed end',
  onWindows,
  async (t) => {
    const { slot, command } = world(t);
    await ended(await start(slot, command));
    const { result, started } = await counted(() =>
      nativeExecution(slot)(quick(slot, 'setTimeout(() => process.stdout.write("ran"), 700)')),
    );
    assert.equal(result.confirmedEnd, true);
    assert.equal(result.stdout, 'ran');
    assert.deepEqual(asked(started), []);
    assert.equal(started.filter((name) => name === 'stream').length, 1);
  },
);

test(
  'a keeper that dies without a receipt is proven ended by the helper before its job is cleaned up',
  onWindows,
  async (t) => {
    const { slot, command } = world(t);
    const ticket = await start(slot, { ...command, args: ['-e', 'setInterval(() => {}, 1000)'] });
    const keeper = Number(
      readFileSync(join(slot, 'generation-1', 'keeper'), 'utf8').split('\n')[1],
    );
    // The living twin: the same job answers without a helper call while its keeper runs.
    const alive = await counted(() => inspect(ticket));
    assert.equal(alive.result.state, 'running');
    assert.deepEqual(asked(alive.started), []);
    assert.equal(stillRunning(ticket), true);
    process.kill(keeper);
    const until = Date.now() + 60_000;
    let after = await counted(() => inspect(ticket));
    while (after.result.state !== 'crash-cleanup' && Date.now() < until) {
      await delay(50);
      after = await counted(() => inspect(ticket));
    }
    assert.equal(after.result.state, 'crash-cleanup');
    // Its end first, then the empty job, then the end of its root: each by the helper itself.
    assert.deepEqual(asked(after.started), ['identity', 'cleanup', 'identity']);
    assert.equal(stillRunning(ticket), false);
  },
);

test(
  'a keeper record that names another process than the one started here is asked of the helper',
  onWindows,
  async (t) => {
    const { slot, command } = world(t);
    const ticket = await start(slot, { ...command, args: ['-e', 'setInterval(() => {}, 1000)'] });
    const record = join(slot, 'generation-1', 'keeper');
    const own = readFileSync(record, 'utf8');
    try {
      const { pid, created } = identityProbe().current();
      writeFileSync(record, [ticket.token, pid, created].join('\n'));
      const other = await counted(() => inspect(ticket));
      assert.equal(other.result.state, 'running');
      assert.deepEqual(asked(other.started), ['identity']);
    } finally {
      writeFileSync(record, own);
      cancel(ticket);
      await ended(ticket);
    }
  },
);

test(
  'a standing receipt needs no identity, and counts only beside the unchanged recorded helper',
  onWindows,
  async (t) => {
    const { slot, command } = world(t);
    const ticket = await start(slot, command);
    await ended(ticket);
    while (stillRunning(ticket)) await delay(20);
    const intact = await counted(() => inspect(ticket));
    assert.equal(intact.result.state, 'confirmed-end');
    assert.deepEqual(asked(intact.started), []);
    const script = join(dirname(provisionCurrentHelper().path), 'keeper.py');
    const bytes = readFileSync(script);
    writeFileSync(script, Buffer.concat([bytes, Buffer.from('#')]));
    const unavailable = { state: 'unconfirmed', reason: 'artifact-unavailable' };
    assert.deepEqual(inspect(ticket), unavailable);
    writeFileSync(script, bytes);
    assert.equal(inspect(ticket).state, 'confirmed-end');
    // Without the receipt the keeper's identity decides again: it ended and left no witness.
    rmSync(join(slot, 'generation-1', 'receipt'));
    rmSync(join(slot, 'generation-1', 'request'));
    const lost = await counted(() => inspect(ticket));
    assert.deepEqual(lost.result, { state: 'unconfirmed', reason: 'witness-lost' });
    assert.deepEqual(asked(lost.started), ['identity']);
  },
);
