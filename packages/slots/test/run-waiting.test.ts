// How a run waits for its job: it inspects only when the supervisor no longer sees the job running,
// looks again soon when only the receipt is missing, and a stop reaches a job that is seen running.
import assert from 'node:assert/strict';
import { syncBuiltinESMExports } from 'node:module';
import test, { type TestContext } from 'node:test';
import timers from 'node:timers/promises';
import type { Command, State, Ticket } from '@temrax/supervisor/host';
import { openSlotsWith } from '../src/slots.ts';
import { realProbe } from './support/probe.ts';
import { settings, stateRoot } from './support/world.ts';

const ended: State = {
  state: 'confirmed-end',
  root: { pid: 4242, created: '133000000000000000' },
  exitCode: 0,
  output: 'complete',
  lostBytes: 0,
};
const outstanding: State = { state: 'unconfirmed', reason: 'writer-outstanding' };

/** A supervisor whose one job is seen running for `rounds` looks and then answers `states`. */
function scripted(rounds: number | undefined, states: readonly State[], stopped: State = ended) {
  const calls: string[] = [];
  const left = [...states];
  const answer = (state: State, close: () => void) => {
    if (state.state === 'confirmed-end') close();
    return state;
  };
  let close = () => {};
  let looks = 0;
  const supervisor = {
    async start(slot: string, command: Command): Promise<Ticket> {
      close = () => command.capture!.closed();
      return { slot, generation: 1, token: '01234567-0000-4000-8000-000000000001' };
    },
    inspect(): State {
      calls.push('inspect');
      return answer(left.shift()!, close);
    },
    cancel(): State {
      calls.push('cancel');
      return answer(stopped, close);
    },
    recover: () => undefined,
    ...(rounds === undefined
      ? {}
      : {
          seenRunning() {
            calls.push('look');
            return looks++ < rounds;
          },
        }),
  };
  return { supervisor, calls };
}

async function runOnce(
  t: TestContext,
  supervisor: ReturnType<typeof scripted>['supervisor'],
  during: (cancel: () => void) => void = () => {},
) {
  const api = openSlotsWith(
    { stateRoot: stateRoot(t), settings: settings({ load: 1 }) },
    { identity: realProbe(), supervisor },
  );
  const hold = await api.acquire({ request: 'load' }, { label: 'toy' });
  const pauses: number[] = [];
  const original = timers.setTimeout;
  const mock = t.mock.method(timers, 'setTimeout', ((ms: number, ...rest: []) => {
    pauses.push(ms);
    return original(ms, ...rest);
  }) as typeof original);
  syncBuiltinESMExports();
  try {
    during(() => void api.cancel(hold.acquisition));
    const outcome = await hold.run({
      executable: process.execPath,
      cwd: process.cwd(),
      args: [],
    });
    return { outcome, pauses };
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
}

test('a job seen running is not inspected; one that owes its receipt is looked at soon', async (t) => {
  const { supervisor, calls } = scripted(2, [outstanding, ended]);
  const { outcome, pauses } = await runOnce(t, supervisor);
  assert.equal(outcome.outcome, 'ended');
  assert.deepEqual(calls, ['look', 'look', 'look', 'inspect', 'look', 'inspect']);
  assert.deepEqual(pauses, [20, 20, 20]);
});

test('without that sight every round inspects, and a running job is left alone for longer', async (t) => {
  const { supervisor, calls } = scripted(undefined, [{ state: 'running' }, outstanding, ended]);
  const { outcome, pauses } = await runOnce(t, supervisor);
  assert.equal(outcome.outcome, 'ended');
  assert.deepEqual(calls, ['inspect', 'inspect', 'inspect']);
  assert.deepEqual(pauses, [200, 20]);
});

test('a requested cancellation stops a job that is still seen running', async (t) => {
  const { supervisor, calls } = scripted(Infinity, []);
  const { outcome } = await runOnce(t, supervisor, (cancel) => setTimeout(cancel, 100));
  assert.equal(outcome.outcome, 'ended');
  assert.equal(outcome.outcome === 'ended' && outcome.cancel, 'requested');
  assert.ok(!calls.includes('inspect'));
  assert.ok(calls.includes('cancel'));
});

test('output that the supervisor lost is never called complete', async (t) => {
  for (const output of ['complete', 'incomplete'] as const) {
    const { supervisor } = scripted(undefined, [{ ...ended, output }]);
    const { outcome } = await runOnce(t, supervisor);
    assert.equal(outcome.outcome === 'ended' && outcome.output, output);
  }
});
