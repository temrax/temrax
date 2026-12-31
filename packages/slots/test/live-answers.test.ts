import assert from 'node:assert/strict';
import test from 'node:test';
import type { State, Ticket } from '@temrax/supervisor/host';
import { endsLiveAnswers, reading } from '../../core/test/support/live-answers.ts';
import { openSlotsWith } from '../src/slots.ts';
import { realProbe } from './support/probe.ts';
import { settings, stateRoot } from './support/world.ts';

test('a command in a slot ends the live answers before and after it, waiting for a slot does not', async (t) => {
  let started = 0;
  const supervisor = {
    async start(): Promise<Ticket> {
      started = reading();
      throw new Error('invalid-command');
    },
    inspect: (): State => assert.fail('nothing was started'),
    cancel: (): State => assert.fail('nothing was started'),
    recover: () => undefined,
  };
  const api = openSlotsWith(
    { stateRoot: stateRoot(t), settings: settings({ load: 1 }) },
    { identity: realProbe(), supervisor },
  );
  let hold: Awaited<ReturnType<typeof api.acquire>> | undefined;
  assert.equal(
    await endsLiveAnswers(async () => {
      hold = await api.acquire({ request: 'load' }, { label: 'toy' });
    }),
    false,
  );
  let before = 0;
  assert.equal(
    await endsLiveAnswers(async () => {
      before = reading();
      await assert.rejects(
        hold!.run({ executable: process.execPath, cwd: process.cwd(), args: [] }),
      );
      assert.equal(reading(), started + 1);
    }),
    true,
  );
  assert.equal(started, before + 1);
  await hold!.release();
});
