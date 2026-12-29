// The POSIX keeper passes a captured output on under back-pressure (README, "Streaming
// execution"): a caller that reads slowly holds the workload back instead of losing bytes, and the
// output of a job that ends by itself arrives whole; only a stop request or the deadline ends the
// wait, and then the loss is counted and the output is confirmed incomplete. Linux only: the keeper
// is built with cc. Each output is several MiB, far more than the pipes between the workload, the
// keeper and Node hold, so a caller that stops reading makes the keeper meet a full destination.
import './support/helper-store.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { nativeExecution } from '../src/execution.ts';
import { cancel, inspect, start } from '../src/posix/index.ts';
import type { State, Ticket } from '../src/posix/index.ts';

const linux = { skip: process.platform !== 'linux' && 'the POSIX keeper runs on Linux' };
const MiB = 1024 * 1024;

// The workload: `node -e WORKLOAD <stdout bytes> <stderr bytes>`. It writes a byte at once, then
// hexadecimal text that does not repeat (a SHA-256 chain) to stderr and stdout, after recording the
// digests of what it writes in `expected.json`; once stdout took its last byte it writes `written`.
const WORKLOAD = [
  "const { createHash } = require('node:crypto');",
  "const { writeFileSync } = require('node:fs');",
  "process.stdout.write('>');",
  "const chain = (seed, size) => { let text = ''; let link = seed;",
  "  while (text.length < size) { link = createHash('sha256').update(link).digest('hex'); text += link; }",
  '  return text.slice(0, size); };',
  "const out = chain('stdout', Number(process.argv[1]));",
  "const err = chain('stderr', Number(process.argv[2]));",
  "const sha = (text) => createHash('sha256').update(text).digest('hex');",
  "writeFileSync('expected.json', JSON.stringify({ stdout: sha('>' + out), stderr: sha(err) }));",
  'process.stderr.write(err);',
  "process.stdout.write(out, () => writeFileSync('written', 'yes'));",
].join('\n');

const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

function folderOf(t: TestContext): string {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-backpressure-')));
  t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
  return folder;
}

function expected(folder: string): { stdout: string; stderr: string } {
  return JSON.parse(readFileSync(join(folder, 'expected.json'), 'utf8'));
}

async function until<T>(read: () => T, accepts: (value: T) => boolean): Promise<T> {
  const limit = Date.now() + 60000;
  for (;;) {
    const value = read();
    if (accepts(value)) return value;
    if (Date.now() >= limit) throw new Error('test-observation-deadline');
    await delay(20);
  }
}

/** Blocks this thread, so Node reads nothing, for `ms` or until `done` answers true. */
function block(ms: number, done: () => boolean = () => false): boolean {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  const limit = Date.now() + ms;
  while (Date.now() < limit) {
    if (done()) return true;
    Atomics.wait(cell, 0, 0, 20);
  }
  return done();
}

/**
 * Starts the workload in `folder` through the POSIX adapter. Its capture keeps every chunk and
 * hands the first one to `onFirst`, which may block the thread: Node then reads nothing more.
 */
function launch(
  folder: string,
  sizes: { stdout: number; stderr: number },
  timeoutMs: number,
  onFirst: () => void,
) {
  const received = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
  let first = true;
  let closed = false;
  const slot = join(folder, 'slot');
  const started = start(slot, {
    executable: process.execPath,
    cwd: folder,
    args: ['-e', WORKLOAD, String(sizes.stdout), String(sizes.stderr)],
    timeoutMs,
    env: {},
    input: '',
    capture: {
      output(channel, bytes) {
        received[channel].push(bytes);
        if (!first) return;
        first = false;
        onFirst();
      },
      closed() {
        closed = true;
      },
    },
  });
  return {
    slot,
    received,
    async end(): Promise<Extract<State, { state: 'confirmed-end' }>> {
      const ticket = await started;
      const state = await until(
        () => inspect(ticket),
        (value) => value.state === 'confirmed-end',
      );
      await until(() => closed, Boolean);
      if (state.state !== 'confirmed-end') throw new Error('not-ended');
      return state;
    },
  };
}

/** The job's receipt exists: the keeper confirmed the end. */
const receipt = (slot: string) => existsSync(join(slot, 'generation-1', 'receipt'));

test('a capture of several MiB through the real keeper arrives byte for byte', linux, async (t) => {
  const folder = folderOf(t);
  const result = await nativeExecution(join(folder, 'jobs'))({
    executable: process.execPath,
    cwd: folder,
    args: ['-e', WORKLOAD, String(6 * MiB), String(1 * MiB)],
    env: {},
    input: '',
  });
  assert.equal(result.confirmedEnd, true);
  assert.equal(result.code, 0);
  assert.equal(result.stdout.length, 6 * MiB + 1);
  assert.equal(result.stderr.length, 1 * MiB);
  assert.deepEqual({ stdout: sha(result.stdout), stderr: sha(result.stderr) }, expected(folder));
});

test(
  'a caller that stops reading holds the workload back, and the output still arrives whole',
  linux,
  async (t) => {
    const folder = folderOf(t);
    // Node reads nothing from the first byte on. The two seconds of the pause count only from when
    // the workload has begun its 8 MiB, so the keeper meets a full destination during all of
    // them, and the workload cannot have written its output by their end.
    let beganWhileBlocked: boolean | undefined;
    let writtenWhileBlocked: boolean | undefined;
    const job = launch(folder, { stdout: 8 * MiB, stderr: 256 * 1024 }, 120000, () => {
      beganWhileBlocked = block(60_000, () => existsSync(join(folder, 'expected.json')));
      block(2000);
      writtenWhileBlocked = existsSync(join(folder, 'written'));
    });
    const state = await job.end();
    assert.equal(beganWhileBlocked, true);
    assert.equal(writtenWhileBlocked, false);
    assert.deepEqual(
      { exit: state.exitCode, output: state.output, lost: state.lostBytes },
      { exit: 0, output: 'complete', lost: 0 },
    );
    assert.equal(existsSync(join(folder, 'written')), true);
    assert.deepEqual(
      {
        stdout: sha(Buffer.concat(job.received.stdout)),
        stderr: sha(Buffer.concat(job.received.stderr)),
      },
      expected(folder),
    );
  },
);

test(
  'a stop request ends the wait for a caller that reads nothing, and the loss is counted',
  linux,
  async (t) => {
    const folder = folderOf(t);
    let endedWhileBlocked: boolean | undefined;
    const job = launch(folder, { stdout: 8 * MiB, stderr: 0 }, 120000, () => {
      // Node takes nothing more from here on. Once the workload has begun its 8 MiB, the stop
      // request comes from the blocked thread.
      block(60_000, () => existsSync(join(folder, 'expected.json')));
      block(300);
      const generation = join(job.slot, 'generation-1');
      const { token } = JSON.parse(readFileSync(join(generation, 'request'), 'utf8')) as Ticket;
      cancel({ slot: realpathSync.native(job.slot), generation: 1, token });
      endedWhileBlocked = block(60_000, () => receipt(job.slot));
    });
    const state = await job.end();
    assert.equal(endedWhileBlocked, true);
    assert.equal(state.output, 'incomplete');
    assert.ok(state.lostBytes > 0, String(state.lostBytes));
    assert.equal(state.exitCode, 128 + 9);
    assert.equal(existsSync(join(folder, 'written')), false);
  },
);

/**
 * How long the 8 MiB workload takes on this machine from its launch until it begins to write, with
 * a caller that reads promptly.
 */
async function writeStart(t: TestContext): Promise<number> {
  const folder = folderOf(t);
  const from = Date.now();
  const job = launch(folder, { stdout: 8 * MiB, stderr: 0 }, 120000, () => {});
  await until(() => existsSync(join(folder, 'expected.json')), Boolean);
  const took = Date.now() - from;
  await job.end();
  return took;
}

test(
  'the deadline ends the wait for a caller that reads nothing, and the loss is counted',
  linux,
  async (t) => {
    // The deadline leaves the workload four times its measured start plus two seconds, and at
    // least five seconds, to begin its 8 MiB: a busy machine moves the deadline, not the outcome.
    const deadline = Math.max(5000, 4 * (await writeStart(t)) + 2000);
    const folder = folderOf(t);
    const from = Date.now();
    let began: number | undefined;
    let endedWhileBlocked: boolean | undefined;
    const job = launch(folder, { stdout: 8 * MiB, stderr: 0 }, deadline, () => {
      if (block(deadline + 15_000, () => existsSync(join(folder, 'expected.json'))))
        began = Date.now() - from;
      endedWhileBlocked = block(deadline + 60_000, () => receipt(job.slot));
    });
    const state = await job.end();
    t.diagnostic(`deadline ${deadline} ms; the workload began to write after ${began} ms`);
    assert.ok(began !== undefined && began < deadline, 'the workload began before the deadline');
    assert.equal(endedWhileBlocked, true);
    assert.equal(state.output, 'incomplete');
    assert.ok(state.lostBytes > 0, String(state.lostBytes));
    assert.equal(state.exitCode, 128 + 9);
  },
);
