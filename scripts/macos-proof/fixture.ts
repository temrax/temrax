// Workload roles of the proof. Every process carries `<folder> <run> <role>` as its last arguments,
// so the observer finds it in the process table. Files in the run folder release each step; every
// role ends by itself after two minutes, so a failed run leaves nothing behind for long.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture } from './process-table.ts';

const [folder, run, role] = process.argv.slice(2) as [string, string, string];
const deadline = Date.now() + 120000;
const stopped = () => existsSync(join(folder, 'stop')) || !existsSync(folder);

/** Starts a role. `detached` gives it a new session; `quiet` gives it no inherited stream. */
function launch(childRole: string, options: { detached?: boolean; quiet?: boolean } = {}) {
  const child = spawn(process.execPath, [fixture, folder, run, childRole], {
    stdio: options.quiet ? 'ignore' : ['ignore', 1, 2],
    detached: options.detached ?? false,
  });
  child.unref();
}

async function waitFor(marker: string) {
  while (!stopped() && !existsSync(join(folder, marker)) && Date.now() < deadline) await delay(40);
}

switch (role) {
  case 'short':
    writeSync(1, 'finished\n');
    break;
  case 'marker':
    // A replacement job: proves by its line that it actually ran.
    appendFileSync(join(folder, 'replacement-runs'), 'started\n');
    break;
  case 'root':
    launch('child');
    launch('bridge');
    await waitFor('stop');
    break;
  case 'family':
    launch('child');
    await waitFor('root-exit');
    break;
  case 'child':
    launch('grandchild');
    await waitFor('stop');
    break;
  case 'grandchild':
    await waitFor('stop');
    break;
  case 'forker':
    await waitFor('fork');
    launch('grandchild');
    await waitFor('stop');
    break;
  case 'bridge':
    launch('orphan', { detached: true });
    await waitFor('orphanize');
    break;
  case 'daemon-root':
    launch('daemon-bridge');
    await waitFor('root-exit');
    break;
  case 'daemon-bridge':
    launch('daemon', { detached: true, quiet: true });
    await waitFor('orphanize');
    break;
  case 'writer-root':
    launch('writer', { detached: true });
    await waitFor('root-exit');
    break;
  case 'orphan':
  case 'writer':
    await waitFor('probe-writer');
    if (!stopped()) writeSync(1, role + ' alive\n');
    await waitFor('stop');
    break;
  case 'daemon':
    await waitFor('stop');
    break;
  case 'job':
    launch('child');
    launch('bridge');
    await waitFor('stop');
    break;
  default:
    throw new Error('Unknown fixture role');
}
