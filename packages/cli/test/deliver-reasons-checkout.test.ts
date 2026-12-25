// Checkout, admission, inventory and ownership refusals during delivery.
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { ownCheckout } from '../src/checkout-owner.ts';
import { run } from '../src/cli.ts';
import { cures } from '../src/cures.ts';
import { deliverProject } from '../src/deliver.ts';
import { EXIT } from '../src/outcome.ts';
import { setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';
import { gitPath } from './support/world.ts';

/** What `temrax verify run` says of the project that a delivery has just stopped in. */
async function verified(world: Awaited<ReturnType<typeof setup>>['world']) {
  const place = ['--repository', world.work, '--base', world.base, '--git', gitPath()];
  await run(['verify', 'run', ...place], world.host);
  return world.last();
}

test('a delivery from a checkout with a file of its own names the file', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t);
  writeFileSync(join(world.work, 'foreign-file'), 'untracked');
  assert.equal(await deliverProject(hostFor([row]), target), EXIT.domainBlocked);
  const { stage, reason, hint } = world.last();
  assert.deepEqual([stage, reason], ['admission', 'dirty_tree']);
  assert.equal(hint, cures.untracked(['foreign-file']));
  assert.deepEqual(service.advances(), []);
  // The verification has the more exact reason one place further in.
  assert.equal((await verified(world)).admission.reason, reason);
});

test('a delivery that cannot start its tests names the stage and the exact reason', async (t) => {
  const stopped = async (mode: 'reviewed' | 'counted', change: (work: string) => void) => {
    const { world, service, target, row, hostFor } = await setup(t, mode);
    change(world.work);
    git(world.work, ['add', '--all']);
    git(world.work, ['commit', '--quiet', '--message', 'Change']);
    row.head = git(world.work, ['rev-parse', 'HEAD']).trim();
    assert.equal(
      await deliverProject(hostFor([row]), { ...target, head: row.head }),
      EXIT.domainBlocked,
    );
    assert.deepEqual(service.advances(), []);
    const { stage, reason, hint } = world.last();
    return { stage, reason, hint };
  };
  // Rules and product in one change. A run says 'unbound_plan' there and has this one below it.
  const mixed = await stopped('reviewed', (work) => {
    appendFileSync(join(work, 'temrax.config.json'), '\n');
    writeFileSync(join(work, 'src/b.ts'), 'export const b = 1;\n');
  });
  assert.deepEqual([mixed.stage, mixed.reason], ['admission', 'mixed_change']);
  // The tests cannot be listed.
  assert.deepEqual(await stopped('counted', (work) => rmSync(join(work, 'list.mjs'))), {
    ...{ stage: 'inventory', reason: 'inventory_missing', hint: cures.notListed },
  });
});

test('a delivery names what holds its checkout, sends nothing, and lands once it is free', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t);
  const deliver = () => deliverProject(hostFor([row]), target);
  const jobs = await ownCheckout(world.host, world.work, async (places) => {
    await assert.rejects(deliver(), { code: 'checkout_busy', message: /Start again when it has/u });
    // A job of this verification leaves records that prove no end.
    mkdirSync(join(places.jobs, 'listing', 'generation-1'), { recursive: true });
    return places.jobs;
  });
  await assert.rejects(deliver(), { code: 'end_unconfirmed', message: /without a confirmed end/u });
  assert.deepEqual(service.advances(), []);
  rmSync(jobs, { recursive: true });
  assert.equal(await deliver(), EXIT.passed);
  assert.equal(service.advances().length, 1);
  // The delivery verified and judged in more than one checkout. Nothing of them stays.
  assert.deepEqual(readdirSync(dirname(jobs)), ['owners']);
});
