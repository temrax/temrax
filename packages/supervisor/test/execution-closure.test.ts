import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executionWith, UnconfirmedEnd } from '../src/execution.ts';
import { decodeWslResult } from '../src/wsl-result.ts';
import { wslExecution } from '../src/wsl.ts';
import type { State } from '../src/windows/index.ts';

test('a delayed start reservation is cancelled and awaited; occupied never cancels its owner', async () => {
  const slot = mkdtempSync(join(tmpdir(), 'temrax-start-error-')),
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
