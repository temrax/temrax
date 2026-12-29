// Counter-test of the end paths of one WSL request: a hand-written table, written from the rule's text
// before the transport's branches were read. The rule:
//
//   - an answered request settles with its answer; an answered error whose child then closed without
//     a forced end settles as that error (the request's own end is confirmed, it has no result); a
//     child that fails, or ends without an answer, settles as an unconfirmed end;
//   - an abort or the request's own limit sends one cancel; when the child has not ended within the
//     grace period it is ended once, and the request settles as an unconfirmed end (a forced end proves
//     nothing about the bridge's own process);
//   - when the child's pipes do not close after the forced end either, they are released and the child
//     is let go, so that no handle keeps the process alive; the request settles as an unconfirmed end;
//   - nothing is sent or ended after the request has settled; every timer is cleared and no listener
//     of the request stays on the child or its pipes, in every path.
//
// A fake child stands in for `wsl.exe`: no process starts.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { UnconfirmedEnd } from '../src/execution.ts';
import { WslAnswerError, wslTransport } from '../src/wsl.ts';
import type { WslChild } from '../src/wsl.ts';

const TIMING = { limitMs: 60_000, graceMs: 40, releaseMs: 40 };
const ID = 'example-request-1';

// One length-prefixed JSON frame, as the bridge writes it.
function framed(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value));
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
}

interface Fake {
  readonly child: WslChild;
  readonly stdin: PassThrough;
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
  readonly sent: () => string;
  readonly kills: () => number;
  readonly unrefs: () => number;
  readonly close: (code: number | null) => void;
  readonly fail: () => void;
}

// `onKill`: the child's pipes close after it is ended, or they never close.
function fake(onKill: 'closes' | 'never'): Fake {
  const stdin = new PassThrough(),
    stdout = new PassThrough(),
    stderr = new PassThrough();
  const emitter = new EventEmitter();
  let written = Buffer.alloc(0),
    kills = 0,
    unrefs = 0,
    closed = false;
  stdin.on('data', (bytes: Buffer) => {
    written = Buffer.concat([written, bytes]);
  });
  const close = (code: number | null) => {
    if (closed) return;
    closed = true;
    emitter.emit('close', code);
  };
  const child = Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    kill: () => {
      kills++;
      if (onKill === 'closes') setImmediate(() => close(null));
      return true;
    },
    unref: () => {
      unrefs++;
    },
  }) as unknown as WslChild;
  return {
    child,
    stdin,
    stdout,
    stderr,
    sent: () => written.toString('latin1'),
    kills: () => kills,
    unrefs: () => unrefs,
    close,
    fail: () => emitter.emit('error', new Error('invented child failure')),
  };
}

const cancels = (f: Fake) => f.sent().split('"type":"cancel"').length - 1;
const whenCancelled = (f: Fake): Promise<void> =>
  cancels(f) >= 1
    ? Promise.resolve()
    : new Promise((resolve) => {
        const onData = () => {
          if (cancels(f) >= 1) {
            f.stdin.off('data', onData);
            resolve();
          }
        };
        f.stdin.on('data', onData);
      });
const timers = () => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;

interface Row {
  readonly name: string;
  readonly onKill: 'closes' | 'never';
  readonly limitMs?: number;
  readonly graceMs?: number;
  // What happens around the request, in order, after it is sent.
  readonly script: (f: Fake, abort: () => void) => Promise<void>;
  readonly expected: {
    readonly settles: 'answer' | 'answered-error' | 'unconfirmed';
    readonly cancels: number;
    readonly kills: number;
    readonly released: boolean;
  };
}

const answer = (f: Fake, item: Record<string, unknown>, code: number) => {
  f.stdout.write(framed({ id: ID, type: 'terminal', ...item }));
  setImmediate(() => f.close(code));
};

const ROWS: readonly Row[] = [
  {
    name: 'answered',
    onKill: 'never',
    script: async (f) => answer(f, { result: ['record'] }, 0),
    expected: { settles: 'answer', cancels: 0, kills: 0, released: false },
  },
  {
    name: 'answered with an error',
    onKill: 'never',
    script: async (f) => answer(f, { error: 'bridge-failed' }, 1),
    expected: { settles: 'answered-error', cancels: 0, kills: 0, released: false },
  },
  {
    name: 'aborted, the bridge confirms its stop within the grace period',
    onKill: 'never',
    graceMs: 500,
    script: async (f, abort) => {
      abort();
      await delay(5);
      answer(f, { error: 'bridge-failed' }, 1);
    },
    expected: { settles: 'answered-error', cancels: 1, kills: 0, released: false },
  },
  {
    name: 'aborted, the bridge answers its result within the grace period',
    onKill: 'never',
    graceMs: 500,
    script: async (f, abort) => {
      abort();
      await delay(5);
      answer(f, { result: 'stopped' }, 0);
    },
    expected: { settles: 'answer', cancels: 1, kills: 0, released: false },
  },
  {
    name: 'aborted, the bridge stays silent, the child ends when ended',
    onKill: 'closes',
    script: async (_f, abort) => abort(),
    expected: { settles: 'unconfirmed', cancels: 1, kills: 1, released: false },
  },
  {
    name: 'aborted, the bridge stays silent, the pipes never close',
    onKill: 'never',
    script: async (_f, abort) => abort(),
    expected: { settles: 'unconfirmed', cancels: 1, kills: 1, released: true },
  },
  {
    name: 'its own limit, the bridge stays silent, the child ends when ended',
    onKill: 'closes',
    limitMs: 20,
    script: async () => undefined,
    expected: { settles: 'unconfirmed', cancels: 1, kills: 1, released: false },
  },
  {
    name: 'its own limit, the bridge answers within the grace period',
    onKill: 'never',
    limitMs: 20,
    graceMs: 500,
    script: async (f) => {
      await whenCancelled(f);
      answer(f, { result: 'stopped' }, 0);
    },
    expected: { settles: 'answer', cancels: 1, kills: 0, released: false },
  },
  {
    name: 'a frame of another request, then silence',
    onKill: 'closes',
    script: async (f) => {
      f.stdout.write(framed({ id: 'example-request-2', type: 'terminal', result: [] }));
    },
    expected: { settles: 'unconfirmed', cancels: 1, kills: 1, released: false },
  },
  {
    name: 'aborted twice and past its limit: one cancel, one end',
    onKill: 'closes',
    limitMs: 10,
    script: async (_f, abort) => {
      abort();
      abort();
      await delay(20);
    },
    expected: { settles: 'unconfirmed', cancels: 1, kills: 1, released: false },
  },
  {
    name: 'a child that fails, then closes',
    onKill: 'never',
    script: async (f) => {
      f.fail();
      setImmediate(() => f.close(1));
    },
    expected: { settles: 'unconfirmed', cancels: 0, kills: 0, released: false },
  },
  {
    name: 'a child that closes without an answer',
    onKill: 'never',
    script: async (f) => f.close(0),
    expected: { settles: 'unconfirmed', cancels: 0, kills: 0, released: false },
  },
  {
    name: 'answered with an error, then error output',
    onKill: 'never',
    script: async (f) => {
      f.stderr.write('invented error output');
      answer(f, { error: 'bridge-failed' }, 1);
    },
    expected: { settles: 'unconfirmed', cancels: 0, kills: 0, released: false },
  },
  {
    name: 'answered with a result, then a non-zero exit',
    onKill: 'never',
    script: async (f) => answer(f, { result: ['record'] }, 1),
    expected: { settles: 'unconfirmed', cancels: 0, kills: 0, released: false },
  },
];

for (const row of ROWS)
  test(`WSL request end path: ${row.name}`, async () => {
    const before = timers();
    const f = fake(row.onKill);
    const controller = new AbortController();
    const request = wslTransport(
      f.child,
      framed({ id: ID, type: 'request', operation: 'records' }),
      ID,
      controller.signal,
      {
        ...TIMING,
        limitMs: row.limitMs ?? TIMING.limitMs,
        graceMs: row.graceMs ?? TIMING.graceMs,
      },
    );
    const settled = request.then(
      (value) => ({ settles: 'answer' as const, value }),
      (error: unknown) => {
        if (error instanceof WslAnswerError)
          return { settles: 'answered-error' as const, value: null };
        assert.ok(error instanceof UnconfirmedEnd, String(error));
        return { settles: 'unconfirmed' as const, value: null };
      },
    );
    await row.script(f, () => controller.abort());
    const outcome = await settled;
    // Nothing is sent or ended once the request has settled.
    controller.abort();
    await delay(TIMING.graceMs + TIMING.releaseMs + 20);
    assert.deepEqual(
      {
        settles: outcome.settles,
        cancels: cancels(f),
        kills: f.kills(),
        released: f.unrefs() === 1 && f.stdin.destroyed && f.stdout.destroyed && f.stderr.destroyed,
      },
      row.expected,
    );
    // Every timer of the request is cleared: the active timers return to their baseline.
    assert.equal(timers(), before);
    // No listener of the request stays on the child or its pipes; at most one error sink each.
    const child = f.child as unknown as EventEmitter;
    assert.deepEqual(
      {
        close: child.listenerCount('close'),
        data: f.stdout.listenerCount('data') + f.stderr.listenerCount('data'),
        childErrors: child.listenerCount('error') <= 1,
        stdinErrors: f.stdin.listenerCount('error') <= 1,
      },
      { close: 0, data: 0, childErrors: true, stdinErrors: true },
    );
  });
