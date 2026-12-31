// What one start of a command costs on Windows in processes, and what each of them protects. The
// programs are counted where Node creates them; keeper, checker, folders and jobs are real.
import { freshHelperStore, privateTestFolder } from './support/helper-store.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { HelperFailure } from '../src/helper.ts';
import { identityProbe, provisionCurrentHelper } from '../src/host.ts';
import { inspect, recover, start } from '../src/windows/index.ts';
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
