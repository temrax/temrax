// The slot state folder of verify runs through `temrax verify` and `temrax doctor`
// (`evidence.verify.stateDir`, configuration version 4): the valid twins of the refused folders and
// versions in verify-state-dir.test.ts plan, and `doctor` names the folder verify takes. The other
// folder tests are verify-state-dir-base.test.ts and verify-state-dir-wait.test.ts, the shared
// fixtures in support/verify-state-dir.ts. No network, no port; every name and value is invented.
import assert from 'node:assert/strict';
import test from 'node:test';
import { EXIT } from '../src/outcome.ts';
import { config, stateWorld } from './support/verify-state-dir.ts';
import { helperOptions } from '../../supervisor/test/support/host-guard.ts';

test(
  'claim 8 at `temrax verify` and `doctor`: the valid twins of the refused folders and versions plan, and doctor names their folder',
  helperOptions(),
  async (t) => {
    // The valid twins: the field names verify's folder, or is absent and verify shares the section's.
    for (const [base, folder] of [
      [config({ stateDir: 'example-verify' }), 'example-verify'],
      [config(), 'example-reviews'],
      [{ schemaVersion: 4 }, 'default'],
    ] as const) {
      const world = stateWorld(t, base);
      assert.equal(await world.verify('plan'), EXIT.passed, folder);
      assert.equal(world.line().outcome, 'planned', folder);
      const configuration = await world.doctor();
      assert.deepEqual(
        [configuration.status, configuration.detail.slotStateDir],
        ['passed', folder],
        folder,
      );
    }
  },
);
