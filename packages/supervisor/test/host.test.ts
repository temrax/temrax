import { privateTestFolder } from './support/helper-store.ts';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import test from 'node:test';
import {
  hostSupervisor,
  identityProbe,
  runEnvironment,
  terminalStates,
  type Ticket,
} from '../src/host.ts';

const windows = process.platform === 'win32';
const supported = windows || process.platform === 'linux';
const host = new URL('../src/host.ts', import.meta.url).href;

test(
  'identity answers living, ended and unknown as the OS proves it',
  { skip: !supported },
  async () => {
    const probe = identityProbe();
    const me = probe.current();
    assert.equal(me.pid, process.pid);
    assert.equal(probe.state(me), 'living');
    // Another start at the same PID is another process.
    const other = windows ? String(BigInt(me.created) + 1n) : me.created.replace(/:\d+$/, ':1');
    assert.equal(probe.state({ pid: me.pid, created: other }), 'ended');
    // A child reports its own identity, then is killed: its identity is proven ended.
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { identityProbe } = await import(${JSON.stringify(host)});` +
          `process.stdout.write(JSON.stringify(identityProbe().current()) + '\\n');` +
          'setInterval(() => {}, 1000);',
      ],
      { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true },
    );
    const line = await new Promise<string>((resolve) =>
      createInterface({ input: child.stdout! }).once('line', resolve),
    );
    const identity = JSON.parse(line);
    assert.equal(identity.pid, child.pid);
    assert.equal(probe.state(identity), 'living');
    child.kill('SIGKILL');
    await new Promise((resolve) => child.once('exit', resolve));
    assert.equal(probe.state(identity), 'ended');
    // What the probe cannot judge stays unknown: the other platform's form or an invalid PID.
    const foreign = windows
      ? {
          pid: me.pid,
          created: ['0123abcd', '0000', '4000', '8000', '00000000beef'].join('-') + ':7',
        }
      : { pid: me.pid, created: '133000000000000000' };
    assert.equal(probe.state(foreign), 'unknown');
    assert.equal(probe.state({ pid: 0, created: me.created }), 'unknown');
    assert.deepEqual(terminalStates, ['confirmed-end', 'launch-failed', 'crash-cleanup']);
  },
);

const jobPlatforms = { skip: !supported && process.platform !== 'darwin' };

async function waitForEnd(ticket: Ticket) {
  const deadline = performance.now() + 120_000;
  while (performance.now() < deadline) {
    const state = hostSupervisor.inspect(ticket);
    if (terminalStates.includes(state.state)) return state.state;
    if (state.state === 'unconfirmed') {
      // On Windows the job can be empty while the keeper finishes the output receipt.
      assert.equal(state.helper, undefined);
      assert.ok(state.reason === 'starting' || state.reason === 'writer-outstanding', state.reason);
    }
    await delay(50);
  }
  assert.fail('Timed out waiting 120 seconds for the job to end');
}

test(
  'a fresh start and recovery read the last request, replay checks the whole history',
  jobPlatforms,
  async (t) => {
    const slot = privateTestFolder('temrax-fresh-');
    t.after(() => rmSync(slot, { recursive: true, force: true, maxRetries: 5 }));
    const command = {
      executable: process.execPath,
      cwd: slot,
      args: ['-e', ''],
      timeoutMs: 60_000,
    };
    const id = randomUUID();
    const run = async (request?: string) => {
      const ticket = await hostSupervisor.start(slot, command, request);
      assert.equal(await waitForEnd(ticket), 'confirmed-end');
      return ticket;
    };
    const first = await run(id);
    const second = await run();
    assert.equal(second.generation, 2);
    assert.deepEqual(await hostSupervisor.start(slot, command, id), first);
    await assert.rejects(
      hostSupervisor.start(slot, { ...command, timeoutMs: 3000 }, id),
      /request-conflict/,
    );

    const earlier = join(slot, 'generation-1', 'request');
    const saved = readFileSync(earlier);
    writeFileSync(earlier, '{}');
    await assert.rejects(hostSupervisor.start(slot, command, randomUUID()), /record-unreadable/);
    assert.deepEqual(hostSupervisor.recover(slot), second);
    const third = await run();
    assert.equal(third.generation, 3);
    writeFileSync(earlier, saved);

    const middle = join(slot, 'generation-2');
    const aside = join(slot, 'aside');
    renameSync(middle, aside);
    assert.throws(() => hostSupervisor.recover(slot), /invalid-generation/);
    await assert.rejects(hostSupervisor.start(slot, command), /invalid-generation/);
    renameSync(aside, middle);

    const last = join(slot, 'generation-3');
    const receipt = join(last, 'receipt');
    const proof = readFileSync(receipt);
    writeFileSync(receipt, 'incomplete');
    assert.equal(hostSupervisor.inspect(third).state, 'unconfirmed');
    await assert.rejects(hostSupervisor.start(slot, command), /occupied/);
    writeFileSync(receipt, proof);

    writeFileSync(join(last, 'request'), '{}');
    assert.throws(() => hostSupervisor.recover(slot), /record-unreadable/);
    await assert.rejects(hostSupervisor.start(slot, command), /record-unreadable/);
    assert.equal(existsSync(join(slot, 'generation-4')), false);
  },
);

test('two simultaneous starts contend for one generation', jobPlatforms, async (t) => {
  const slot = privateTestFolder('temrax-contenders-');
  t.after(() => rmSync(slot, { recursive: true, force: true, maxRetries: 5 }));
  const command = {
    executable: process.execPath,
    cwd: slot,
    args: ['-e', 'setInterval(() => {}, 1000)'],
    timeoutMs: 60_000,
  };
  const results = await Promise.allSettled([
    hostSupervisor.start(slot, command),
    hostSupervisor.start(slot, command, randomUUID()),
  ]);
  const tickets = results.flatMap((result) =>
    result.status === 'fulfilled' ? [result.value] : [],
  );
  try {
    assert.equal(tickets.length, 1);
    assert.equal(tickets[0]!.generation, 1);
    assert.deepEqual(hostSupervisor.recover(slot), tickets[0]);
    for (const result of results)
      if (result.status === 'rejected') assert.match(String(result.reason), /occupied/);
  } finally {
    for (const ticket of tickets) {
      hostSupervisor.cancel(ticket);
      await waitForEnd(ticket);
    }
  }
});

test('a job environment puts its own values over the caller environment, once per name', () => {
  const name = 'TEMRAX_HOST_TEST_VALUE';
  process.env[name] = 'inherited';
  try {
    const own = name.toLowerCase();
    const environment = runEnvironment({ [own]: 'own' });
    assert.equal(environment[own], 'own');
    // Windows compares names without case: the inherited entry gives way; Linux keeps both.
    assert.equal(Object.hasOwn(environment, name), !windows);
    assert.equal(environment[name], windows ? undefined : 'inherited');
  } finally {
    delete process.env[name];
  }
});
