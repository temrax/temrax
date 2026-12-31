// Checkout, admission, inventory and ownership refusals during delivery.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { hostSupervisor } from '@temrax/supervisor/host';
import { ENDED_EARLIER, ownCheckout } from '../src/checkout-owner.ts';
import { run } from '../src/cli.ts';
import { cures } from '../src/cures.ts';
import { deliverProject } from './support/deliver-command.ts';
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

test('a delivery ends what a stopped command left in its checkout, says so once and lands', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t);
  const source = (path: string) =>
    JSON.stringify(pathToFileURL(join(import.meta.dirname, '..', path)).href);
  // A verification of another process starts a job in this checkout and is then ended hard.
  const program = `
    import { mkdirSync } from 'node:fs';
    import { join } from 'node:path';
    const { ownCheckout } = await import(${source('src/checkout-owner.ts')});
    const { processHost } = await import(${source('src/host.ts')});
    const { hostSupervisor } = await import(${source('../supervisor/src/host.ts')});
    const [work, home] = process.argv.slice(1);
    await ownCheckout({ ...processHost(), home }, work, async ({ jobs }) => {
      const slot = join(jobs, 'listing');
      mkdirSync(slot, { recursive: true });
      const job = { executable: process.execPath, cwd: home, timeoutMs: 180000 };
      // One mark every 100 ms while it lives.
      const beat = "setInterval(() => require('node:fs').appendFileSync(process.argv[1], 'x'), 100)";
      const ticket = await hostSupervisor.start(slot, { ...job, args: ['-e', beat, join(home, 'beat')] });
      process.stdout.write(JSON.stringify(ticket));
      await new Promise(() => setInterval(() => {}, 1000));
    });`;
  const stopped = spawn(
    process.execPath,
    ['--input-type=module', '--eval', program, world.work, world.host.home],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  t.after(() => stopped.kill('SIGKILL'));
  const [bytes] = (await once(stopped.stdout, 'data')) as [Buffer];
  const ticket = JSON.parse(bytes.toString('utf8')) as Parameters<typeof hostSupervisor.inspect>[0];
  t.after(() => {
    try {
      hostSupervisor.cancel(ticket);
    } catch {
      // Its records went with its folder.
    }
  });
  // The job is at its work before its starter goes.
  const beat = join(world.host.home, 'beat');
  const marks = () => (existsSync(beat) ? readFileSync(beat).length : 0);
  for (const end = Date.now() + 30_000; marks() === 0; await delay(50))
    assert.ok(Date.now() < end, 'the job did not begin its work');
  stopped.kill('SIGKILL');
  await once(stopped, 'exit');
  assert.equal(hostSupervisor.inspect(ticket).state, 'running');

  let said = '';
  const host = {
    ...hostFor([row]),
    output: (channel: 'stdout' | 'stderr', text: Uint8Array) => {
      if (channel === 'stderr') said += Buffer.from(text).toString('utf8');
    },
  };
  assert.equal(await deliverProject(host, target), EXIT.passed);
  assert.equal(said, ENDED_EARLIER + '\n');
  assert.equal(service.advances().length, 1);
  // The job was ended: it leaves no further mark.
  const after = marks();
  await delay(1000);
  assert.equal(marks(), after);
  assert.deepEqual(readdirSync(dirname(dirname(ticket.slot))), ['owners']);
});
