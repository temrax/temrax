// A verify run with its own slot state folder (`evidence.verify.stateDir`, configuration version 4)
// does not wait for a holder of the `execution.slots` folder, and without it does. The other folder
// tests are verify-state-dir.test.ts, verify-state-dir-twins.test.ts and
// verify-state-dir-base.test.ts, the shared fixtures in support/verify-state-dir.ts. No network, no port; every name and value is invented.
import assert from 'node:assert/strict';
import test from 'node:test';
import { executionDefaults } from '@temrax/core/execution';
import { openSlots } from '@temrax/slots';
import { EXIT } from '../src/outcome.ts';
import {
  APPROVE,
  SHARED,
  config,
  stateWorld,
  type StateWorld,
} from './support/verify-state-dir.ts';
import { helperOptions } from '../../supervisor/test/support/host-guard.ts';

test(
  'a verify run with its own folder does not wait for a holder of the shared folder; without it, it waits',
  helperOptions(),
  async (t) => {
    // A holder of the one load slot of the shared folder, as the pinned-review starter holds it; the
    // run starts beside it, and the shared folder's queue is watched until a verify contender joins
    // it or the run ends.
    const race = async (world: StateWorld) => {
      const slots = openSlots({
        stateRoot: world.state,
        settings: { ...executionDefaults, slots: { ...executionDefaults.slots, ...SHARED } },
      });
      const held = await slots.acquire({ request: 'load' }, { label: 'review' });
      assert.equal(await world.verify('approve', ...APPROVE), EXIT.passed);
      let settled = false;
      const running = world
        .verify('run', '--approval', world.line().approval)
        .finally(() => (settled = true));
      for (;;) {
        const status = await slots.status();
        if (status.waiting.some((entry) => entry.label === 'verify')) {
          // Queued while the holder still holds the one slot; the run goes on once it lets go.
          assert.deepEqual(
            status.holds.map((entry) => entry.label),
            ['review'],
          );
          await held.release();
          return { queued: true, exit: await running };
        }
        if (settled) {
          // Ended without queueing: the holder is still the only one in the shared folder.
          const after = await slots.status();
          assert.deepEqual(
            [after.holds.map((entry) => entry.label), after.waiting],
            [['review'], []],
          );
          await held.release();
          return { queued: false, exit: await running };
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    };

    // With the field: the run takes its own folder and passes while the shared slot stays held.
    const own = stateWorld(t, config({ stateDir: 'example-verify' }));
    assert.deepEqual(await race(own), { queued: false, exit: EXIT.passed });
    assert.deepEqual(
      [own.line().outcome, own.line().reason, own.line().stopped],
      ['passed', null, null],
    );
    assert.deepEqual(own.execution(), ['example-reviews', 'example-verify']);

    // Without it: the run queues behind the same holder in the shared folder and passes only after
    // the holder let go.
    const waiting = stateWorld(t, config());
    assert.deepEqual(await race(waiting), { queued: true, exit: EXIT.passed });
    assert.deepEqual([waiting.line().outcome, waiting.line().reason], ['passed', null]);
    assert.deepEqual(waiting.execution(), ['example-reviews']);
  },
);
