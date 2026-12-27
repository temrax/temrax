import './support/helper-store.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { executionWith, UnconfirmedEnd } from '../src/execution.ts';
import { decodeWslResult } from '../src/wsl-result.ts';
import { wslExecution } from '../src/wsl.ts';
import type { State } from '../src/windows/index.ts';
import { temporary } from './support/temporary.ts';

test('a delayed start reservation is cancelled and awaited; occupied never cancels its owner', async () => {
  const slot = mkdtempSync(join(temporary(), 'temrax-start-error-')),
    ticket = { slot, generation: 1, token: randomUUID() },
    abort = new AbortController();
  const terminal: State = {
    state: 'confirmed-end',
    root: { pid: 17, created: 'fixture-birth' },
    exitCode: 1,
    output: 'complete',
    lostBytes: 0,
  };
  let calls = 0;
  const execute = executionWith(
    {
      async start(_slot, command) {
        command.capture!.closed();
        abort.abort();
        throw new Error('launch-unconfirmed', { cause: ticket });
      },
      inspect() {
        throw new Error('must cancel');
      },
      cancel(value) {
        assert.deepEqual(value, ticket);
        calls++;
        return calls === 1 ? { state: 'unconfirmed', reason: 'starting' } : terminal;
      },
    },
    slot,
  );
  const command = {
    executable: process.execPath,
    cwd: slot,
    args: [],
    env: {},
    input: '',
    signal: abort.signal,
  };
  try {
    const result = await execute(command);
    assert.equal(calls, 2);
    assert.equal(result.confirmedEnd, true);
    assert.equal(result.aborted, true);
    calls = 0;
    const occupied = executionWith(
      {
        async start() {
          throw new Error('occupied');
        },
        inspect() {
          return terminal;
        },
        cancel() {
          calls++;
          return terminal;
        },
      },
      slot,
    );
    await assert.rejects(occupied({ ...command, signal: undefined }), UnconfirmedEnd);
    assert.equal(calls, 0);
  } finally {
    rmSync(slot, { recursive: true, force: true });
  }
});

test('WSL accepts one complete authoritative end proof and rejects conflicting or incomplete states', () => {
  const ticket = { slot: '/fixture/slot', generation: 1, token: randomUUID() };
  const terminal = {
    state: 'confirmed-end',
    root: { pid: 31, created: randomUUID() + ':42' },
    exitCode: 0,
    output: 'complete',
    lostBytes: 0,
  };
  const result = {
    ticket,
    terminal,
    started: true,
    code: 0,
    stdout: Buffer.from('answer').toString('base64'),
    stderr: '',
    aborted: false,
    expired: false,
    confirmedEnd: true,
  };
  assert.equal(decodeWslResult(result, ticket.slot).stdout, 'answer');
  for (const changed of [
    { ...result, terminal: { ...terminal, output: 'incomplete' } },
    { ...result, terminal: { ...terminal, lostBytes: 1 } },
    { ...result, code: 3 },
    { ...result, ticket: { ...ticket, slot: '/wrong' } },
    { ...result, outcome: { ...result, ticket: { ...ticket, generation: 2 } } },
    { ...result, stdout: 'not base64!' },
  ])
    assert.throws(() => decodeWslResult(changed, ticket.slot), UnconfirmedEnd);
});

test('WSL already-aborted or expired execution starts no transport', async () => {
  const execute = wslExecution({
    executable: 'missing',
    distribution: 'fixture',
    node: '/missing',
    bridge: '/missing',
    slot: '/missing',
  });
  const abort = new AbortController();
  abort.abort();
  const command = { executable: '/missing', cwd: '/', args: [], env: {}, input: '' };
  assert.equal((await execute({ ...command, signal: abort.signal })).aborted, true);
  assert.equal((await execute({ ...command, deadline: 0 })).expired, true);
});

test(
  'a canonical ticket returned through a symlink slot is retained',
  { skip: process.platform !== 'linux' },
  async () => {
    const { mkdirSync, symlinkSync } = await import('node:fs');
    const folder = mkdtempSync(join(temporary(), 'temrax-linked-slot-'));
    const slot = join(folder, 'slot'),
      alias = join(folder, 'alias');
    mkdirSync(slot);
    symlinkSync(slot, alias);
    const ticket = { slot, generation: 1, token: randomUUID() };
    let cancellations = 0;
    const execute = executionWith(
      {
        async start() {
          throw new Error('launch-unconfirmed', { cause: ticket });
        },
        inspect() {
          throw new Error('must cancel');
        },
        cancel(value) {
          assert.deepEqual(value, ticket);
          cancellations++;
          return { state: 'launch-failed' };
        },
      },
      alias,
    );
    try {
      const result = await execute({
        executable: process.execPath,
        cwd: folder,
        args: [],
        env: {},
        input: '',
      });
      assert.equal(result.confirmedEnd, true);
      assert.equal(cancellations, 1);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  },
);

test('repeated cancellation I/O failure remains an unconfirmed end', async () => {
  const slot = mkdtempSync(join(temporary(), 'temrax-cancel-error-'));
  const ticket = { slot, generation: 1, token: randomUUID() };
  let cancellations = 0;
  const execute = executionWith(
    {
      async start() {
        throw new Error('launch-unconfirmed', { cause: ticket });
      },
      inspect() {
        throw new Error('must cancel');
      },
      cancel() {
        cancellations++;
        throw Object.assign(new Error('fixture storage full'), { code: 'ENOSPC' });
      },
    },
    slot,
  );
  try {
    await assert.rejects(
      execute({ executable: process.execPath, cwd: slot, args: [], env: {}, input: '' }),
      UnconfirmedEnd,
    );
    assert.equal(cancellations, 2);
  } finally {
    rmSync(slot, { recursive: true, force: true });
  }
});

for (const progress of [true, false]) {
  test(`pending output receipt ${progress ? 'preserves a progressing burst' : 'fails closed after progress stops'}`, async (t) => {
    const slot = mkdtempSync(join(temporary(), 'temrax-pending-output-'));
    const ticket = { slot, generation: 1, token: randomUUID() };
    const terminal: State = {
      state: 'confirmed-end',
      root: { pid: 17, created: 'fixture-birth' },
      exitCode: 0,
      output: 'complete',
      lostBytes: 0,
    };
    let capture: NonNullable<import('../src/windows/index.ts').Command['capture']>;
    let reads = 0,
      cancellations = 0,
      now = 0;
    t.mock.method(Date, 'now', () => now);
    const execute = executionWith(
      {
        async start(_slot, command) {
          capture = command.capture!;
          return ticket;
        },
        inspect() {
          reads++;
          now += progress ? 4000 : 6000;
          if (progress && reads <= 4) capture.output('stdout', Buffer.alloc(1024 * 1024, 65));
          if (progress && reads === 5) {
            capture.closed();
            return terminal;
          }
          return { state: 'unconfirmed', reason: 'writer-outstanding' };
        },
        cancel() {
          cancellations++;
          return progress ? terminal : { state: 'unconfirmed', reason: 'writer-outstanding' };
        },
      },
      slot,
    );
    try {
      const result = execute({
        executable: process.execPath,
        cwd: slot,
        args: [],
        env: {},
        input: '',
      });
      if (progress) {
        const completed = await result;
        assert.equal(completed.confirmedEnd, true);
        assert.equal(completed.stdout, 'A'.repeat(4 * 1024 * 1024));
        assert.equal(cancellations, 0);
      } else {
        await assert.rejects(result, UnconfirmedEnd);
        assert.equal(reads, 2);
        assert.equal(cancellations, 1);
      }
    } finally {
      rmSync(slot, { recursive: true, force: true });
    }
  });
}
