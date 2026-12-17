// Expectations come from the sequence of starts and terminal answers, independently of
// the slot implementation. Reopen the API after each failure with only shared storage.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { SlotBackend } from '@temrax/core/execution';
import type { HostSupervisor, IdentityState, State, Ticket } from '@temrax/supervisor/host';
import { slotJobRoot, openSlotsWith } from '../src/slots.ts';
import { realProbe } from './support/probe.ts';
import { invented, settings, stateRoot } from './support/world.ts';

function scenario(t: TestContext) {
  const root = stateRoot(t);
  const owner = invented(71, process.platform !== 'win32');
  const ended: State = {
    state: 'confirmed-end',
    root: owner,
    exitCode: 0,
    output: 'complete',
    lostBytes: 0,
  };
  const damaged: State = { state: 'unconfirmed', reason: 'record-unreadable' };
  let latest: Ticket | undefined;
  let observed: State = ended;
  let historyLost = false;
  let malformed = false;
  let text: string | null = null;
  const backend: SlotBackend = {
    kind: 'memory',
    read: async () => text,
    async compareAndSet(expected, next) {
      if (text !== expected) return false;
      text = next;
      return true;
    },
  };
  const supervisor: HostSupervisor = {
    async start(slot, command) {
      const generation = (latest?.generation ?? 0) + 1;
      mkdirSync(join(slot, 'generation-' + generation));
      latest = { slot, generation, token: randomUUID() };
      if (generation > 1) observed = damaged;
      command.capture?.closed();
      return latest;
    },
    inspect: () => observed,
    cancel: () => ended,
    recover() {
      if (malformed) throw new SyntaxError('damaged request');
      if (historyLost) throw new Error('record-unreadable');
      return latest;
    },
  };
  const open = (life: IdentityState) =>
    openSlotsWith(
      { stateRoot: root, backend, settings: settings({ load: 1 }) },
      { identity: { current: () => owner, state: () => life }, supervisor, pollMs: 5 },
    );
  const live = open('living');
  return {
    live,
    open,
    command: { executable: process.execPath, cwd: root, args: [] },
    lose(history = false) {
      observed = damaged;
      historyLost = history;
    },
    breakHistory() {
      malformed = true;
    },
    runAgain() {
      observed = { state: 'running' };
    },
    readerFailed() {
      observed = { state: 'unconfirmed', reason: 'pipe-read-failed' };
    },
    differentToken() {
      latest = { ...latest!, token: randomUUID() };
    },
    newerDirectory() {
      mkdirSync(join(latest!.slot, 'generation-' + (latest!.generation + 1)));
    },
  };
}

for (const action of ['reap', 'operator'] as const) {
  for (const [event, mayRelease] of [
    ['end then lose record', true],
    ['end then lose history', true],
    ['malformed history', true],
    ['malformed while running', false],
    ['cancel then lose history', true],
    ['no terminal answer', false],
    ['second start without an end', false],
    ['conflicting token', false],
    ['unrecorded later generation', false],
    ['reader failure', false],
    ['still running', false],
  ] as const) {
    test(action + ' after ' + event, async (t) => {
      const s = scenario(t);
      const hold = await s.live.acquire({ request: 'load' }, { label: 'proof' });
      if (event === 'no terminal answer' || event === 'cancel then lose history') s.lose();
      const first = await hold.run(s.command);
      if (event === 'cancel then lose history') {
        assert.equal(first.outcome, 'unconfirmed');
        assert.equal((await s.live.cancel(hold.acquisition)).outcome, 'ended');
      } else if (event === 'no terminal answer') assert.equal(first.outcome, 'unconfirmed');
      else assert.equal(first.outcome, 'ended');
      if (event === 'second start without an end') {
        // Recovery still reads the first end until the second start reserves its ticket.
        assert.equal((await hold.run(s.command)).outcome, 'unconfirmed');
      }
      s.lose(event.endsWith('history') || event === 'unrecorded later generation');
      if (event === 'conflicting token') s.differentToken();
      if (event === 'unrecorded later generation') s.newerDirectory();
      if (event === 'reader failure') s.readerFailed();
      if (event.startsWith('malformed')) s.breakHistory();
      if (event === 'still running' || event === 'malformed while running') s.runAgain();
      await assert.rejects(hold.release(), { code: 'run_active' });
      for (const life of ['living', 'unknown'] as const) {
        const other = s.open(life);
        assert.equal((await other.reap()).released.length, 0);
        assert.equal(
          (
            await other.operatorRelease(hold.acquisition, {
              record: () => assert.fail('premature release'),
            })
          ).outcome,
          'refused',
        );
      }
      const after = s.open('ended');
      if (action === 'reap') {
        const result = await after.reap();
        assert.deepEqual(
          result.released.map((x) => x.acquisition),
          mayRelease ? [hold.acquisition] : [],
        );
        assert.deepEqual(
          result.kept.map((x) => x.reason),
          mayRelease ? [] : ['run_unconfirmed'],
        );
      } else {
        const log: string[] = [];
        const result = await after.operatorRelease(hold.acquisition, {
          record: (entry) => log.push(entry.job),
        });
        assert.equal(result.outcome, mayRelease ? 'released' : 'refused');
        assert.deepEqual(log, mayRelease ? ['ended'] : []);
      }
      assert.equal((await after.status()).holds.length, mayRelease ? 0 : 1);
    });
  }
}

test('real terminal receipt can be lost but a damaged saved end has no authority', async (t) => {
  const options = { stateRoot: stateRoot(t), settings: settings({ load: 1 }) };
  const probe = realProbe();
  const api = openSlotsWith(options, { identity: probe });
  const hold = await api.acquire({ request: 'load' }, { label: 'receipt' });
  const outcome = await hold.run({
    executable: process.execPath,
    cwd: options.stateRoot,
    args: ['-e', 'process.exitCode=0'],
  });
  assert.equal(outcome.outcome, 'ended');
  const folder = join(
    slotJobRoot(options.stateRoot, options.settings.slots.stateDir),
    hold.acquisition,
  );
  const record = join(folder, 'generation-1', 'receipt');
  assert.ok(readFileSync(record).length > 0);
  writeFileSync(record, 'damaged');
  await assert.rejects(hold.release(), { code: 'run_active' });
  const dead = openSlotsWith(options, {
    identity: { current: () => probe.current(), state: () => 'ended' },
  });
  const copy = join(folder, 'ended-1');
  const bytes = readFileSync(copy);
  for (const changed of [bytes.subarray(1), Buffer.alloc(bytes.length, 0x61)]) {
    writeFileSync(copy, changed);
    assert.equal((await dead.reap()).kept[0]?.reason, 'run_unconfirmed');
  }
  writeFileSync(copy, bytes);
  assert.deepEqual(
    (await dead.reap()).released.map((x) => x.acquisition),
    [hold.acquisition],
  );
});
