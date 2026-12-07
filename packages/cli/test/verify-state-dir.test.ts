// The slot state folder of verify runs through `temrax verify` and `temrax doctor`
// (`evidence.verify.stateDir`, configuration version 4): an invalid name or an unknown version
// stops both commands beside its valid twin. The folder taken from the base commit only is in
// verify-state-dir-base.test.ts, the run that does or does not wait for a holder of the
// `execution.slots` folder in verify-state-dir-wait.test.ts, the shared fixtures in
// support/verify-state-dir.ts. No network, no port; every name and value is invented.
import assert from 'node:assert/strict';
import test from 'node:test';
import { EXIT } from '../src/outcome.ts';
import { config, stateWorld } from './support/verify-state-dir.ts';
import { helperOptions } from '../../supervisor/test/support/host-guard.ts';

test(
  'claim 8 at `temrax verify` and `doctor`: an invalid folder or unknown version stops both; the valid twin plans',
  helperOptions(),
  async (t) => {
    const refused: [string, unknown, string][] = [
      ['a climbing name', config({ stateDir: '../example' }), 'invalid_document'],
      ['a path', config({ stateDir: 'example/verify' }), 'invalid_document'],
      ['upper case', config({ stateDir: 'Example' }), 'invalid_document'],
      ['a device name', config({ stateDir: 'nul' }), 'invalid_document'],
      [
        'the field in version 3',
        { ...config({ stateDir: 'example-verify' }), schemaVersion: 3 },
        'invalid_document',
      ],
      [
        'an unknown version',
        { ...config({ stateDir: 'example-verify' }), schemaVersion: 5 },
        'unsupported_version',
      ],
    ];
    for (const [name, base, code] of refused) {
      const world = stateWorld(t, base);
      assert.equal(await world.verify('plan'), EXIT.domainBlocked, name);
      const stopped = world.line();
      assert.deepEqual(
        [stopped.outcome, stopped.stage, stopped.reason, stopped.detail],
        ['blocked', 'plan', 'configuration_refused', { code }],
        name,
      );
      const configuration = await world.doctor();
      assert.deepEqual(
        [configuration.status, configuration.reason, configuration.detail],
        ['blocked', 'configuration_refused', { code }],
        name,
      );
      // No slot state folder was made, under any name.
      assert.deepEqual(world.execution(), [], name);
    }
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
