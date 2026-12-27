import assert from 'node:assert/strict';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { environmentProfileDigest, readGreenRecord } from '../src/index.ts';
import { ends, toyEnvironment, toyReport, toyTools } from './support/execution.ts';
import { inventoryAnswer, passing, verificationWorld } from './support/verification.ts';
import { temporaryFolder } from './support/world.ts';

for (const change of ['none', 'alpha', 'beta', 'remove'] as const) {
  test(`profile at dispatch completion, configuration change: ${change}`, async (t) => {
    const settings = join(temporaryFolder(t, 'interpreter'), 'pyvenv.cfg');
    writeFileSync(settings, 'include-system-site-packages = false\n');
    const tools = new Map(toyTools(temporaryFolder(t, 'tools')));
    tools.set('node', { ...tools.get('node')!, files: [settings] });
    const world = await verificationWorld(t, {
      profile: environmentProfileDigest(toyEnvironment, tools),
    });
    const inventory = inventoryAnswer(world.world.plan);
    const { digest } = await world.approveCounted(inventory);
    const scripts = passing();
    if (change !== 'none') {
      const step = change === 'beta' ? 'beta' : 'alpha';
      scripts[step] = ends(0, toyReport({ passed: 3, failed: 0 }), () => {
        if (change === 'remove') unlinkSync(settings);
        else writeFileSync(settings, 'include-system-site-packages = true\n');
      });
    }
    const result = await world.verify(inventory, digest, scripts, undefined, undefined, { tools });
    assert.deepEqual(
      world.witnessed.map((call) => call.member),
      change === 'beta' ? ['build', 'beta'] : ['build', 'beta', 'alpha'],
    );
    if (change === 'none') {
      assert.equal(result.result.verdict, 'passed');
      assert.ok(result.green);
      assert.ok(await readGreenRecord(world.store, result.green));
      return;
    }
    assert.equal(result.green, null);
    assert.equal(result.result.verdict, 'blocked');
    assert.equal(result.result.reason, 'stale_plan');
    assert.equal(result.execution?.outcome, 'executed');
    const blocked = result.execution.obligations.find((item) => item.outcome === 'blocked');
    assert.ok(blocked?.outcome === 'blocked');
    assert.equal(blocked.step, world.stepOf(change === 'beta' ? 'beta' : 'alpha').id);
    assert.equal(blocked.reason, 'profile_changed');
  });
}
