// CI only, for comparison: the shipped C# keeper on the same runner, built with the inbox compiler
// into a helper store of its own, as the product builds it. Prints one JSON document with the build
// time, the probe call and the start of short jobs. Never run on a host with Smart App Control.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ci, owned, summary } from './folders.ts';

assert(ci, 'reference.ts builds an unsigned executable: CI only');
const scratch = mkdtempSync(join(realpathSync.native(tmpdir()), 'temrax-cs-keeper-'));
owned(scratch, true);
process.env.TEMRAX_HELPER_STORE = join(scratch, 'helpers');
const { provision } = await import('../../packages/supervisor/src/windows/compiler.ts');
const { inspect, start } = await import('../../packages/supervisor/src/windows/index.ts');
try {
  const built = performance.now();
  const helper = provision().path;
  const buildMs = Math.round(performance.now() - built);
  const probes: number[] = [];
  for (let i = 0; i < 20; i++) {
    const since = performance.now();
    const answer = spawnSync(helper, ['birth', String(process.pid)], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10000,
    });
    probes.push(performance.now() - since);
    assert.equal(answer.status, 0);
  }
  const slot = join(scratch, 'slot');
  owned(slot);
  const starts: number[] = [];
  for (let i = 0; i < 5; i++) {
    const since = performance.now();
    const ticket = await start(slot, {
      executable: process.execPath,
      args: ['-e', 'process.stdout.write("finished")'],
      cwd: scratch,
    });
    starts.push(performance.now() - since);
    while (inspect(ticket).state !== 'confirmed-end') await delay(55);
  }
  console.log(
    JSON.stringify({ buildMs, probeCall: summary(probes), jobStart: summary(starts) }, null, 2),
  );
} finally {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
}
