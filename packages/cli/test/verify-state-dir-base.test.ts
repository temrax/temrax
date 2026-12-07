// The slot state folder of verify runs (`evidence.verify.stateDir`, configuration version 4) is
// taken from the base commit only, never from the candidate, and a link in its place is never used
// as slot state. The other folder tests are verify-state-dir.test.ts,
// verify-state-dir-twins.test.ts and verify-state-dir-wait.test.ts, the shared fixtures in support/verify-state-dir.ts. No network, no
// port; every name and value is invented.
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { approveAndRun, config, stateWorld } from './support/verify-state-dir.ts';
import { helperOptions } from '../../supervisor/test/support/host-guard.ts';

test('the folder comes from the base, never from the candidate', helperOptions(), async (t) => {
  // A change of the rules alone is admitted and runs; the candidate names another folder, and the
  // base's own (none: the shared one; then one of verify's own) decides where the run holds its slot
  // and puts its job directories.
  for (const [base, expected] of [
    [config(), 'example-reviews'],
    [config({ stateDir: 'example-verify' }), 'example-verify'],
  ] as const) {
    const world = stateWorld(t, base);
    world.rulesOnlyCandidate(config({ stateDir: 'example-candidate' }));
    assert.equal((await world.doctor()).detail.slotStateDir, expected);
    const ran = await approveAndRun(world);
    assert.deepEqual([ran.outcome, ran.reason, ran.counts.fresh], ['passed', null, 1], expected);
    assert.deepEqual(world.executionEntries(), [expected, `${expected}.jobs`], expected);
  }
});

test(
  'a link in place of the verify folder is never used as slot state',
  helperOptions(),
  async (t) => {
    const world = stateWorld(t, config({ stateDir: 'example-verify' }));
    const elsewhere = join(world.root, 'elsewhere');
    mkdirSync(elsewhere);
    mkdirSync(join(world.state, 'execution'), { recursive: true });
    symlinkSync(
      elsewhere,
      join(world.state, 'execution', 'example-verify'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const ran = await approveAndRun(world);
    assert.deepEqual([ran.outcome, ran.reason], ['blocked', 'interrupted']);
    // Nothing was written through the link.
    assert.deepEqual(readdirSync(elsewhere), []);
  },
);
