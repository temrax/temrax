// The environment a protected run receives: by default its own values over this process's
// environment; with `inherit: false` exactly its own values and the resources' run environment.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { State } from '@temrax/supervisor/host';
import { openSlotsWith } from '../src/slots.ts';
import { SlotRefusal } from '../src/refusal.ts';
import { realProbe } from './support/probe.ts';
import { settings, stateRoot } from './support/world.ts';
import { helperOptions } from '../../supervisor/test/support/host-guard.ts';

// A supervisor that records the command it is asked to start and refuses it before reserving.
function recordingSupervisor() {
  const seen: { env?: Readonly<Record<string, string>> }[] = [];
  const ended: State = { state: 'launch-failed' } as State;
  return {
    seen,
    supervisor: {
      async start(
        _slot: string,
        command: { env?: Readonly<Record<string, string>> },
      ): Promise<never> {
        seen.push({ ...(command.env === undefined ? {} : { env: command.env }) });
        throw new Error('toy-refusal');
      },
      inspect: (): State => ended,
      cancel: (): State => ended,
      recover: () => undefined,
    },
  };
}

test(
  'a run that inherits nothing receives exactly its own environment',
  helperOptions(),
  async (t) => {
    const inherited = 'TEMRAX_TOY_INHERITED_VALUE';
    process.env[inherited] = 'toy-inherited';
    t.after(() => delete process.env[inherited]);
    for (const inherit of [false, undefined] as const) {
      const recording = recordingSupervisor();
      const api = openSlotsWith(
        { stateRoot: stateRoot(t), settings: settings({ load: 1 }) },
        { identity: realProbe(), supervisor: recording.supervisor as never, pollMs: 20 },
      );
      const hold = await api.acquire({ request: 'load' }, { label: 'toy' });
      await assert.rejects(
        hold.run({
          executable: process.execPath,
          cwd: process.cwd(),
          args: [],
          env: { TOY_OWN: 'toy-own' },
          ...(inherit === undefined ? {} : { inherit }),
        }),
        (error) => error instanceof SlotRefusal && error.code === 'invalid_request',
      );
      await hold.release();
      const env = recording.seen[0]!.env!;
      assert.equal(env.TOY_OWN, 'toy-own');
      if (inherit === false) assert.deepEqual(env, { TOY_OWN: 'toy-own' });
      else assert.equal(env[inherited], 'toy-inherited');
    }
  },
);
