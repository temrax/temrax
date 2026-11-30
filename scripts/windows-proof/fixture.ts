import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture, observe, sameProcess } from './process-table.ts';

const [folder, run, role] = process.argv.slice(2) as [string, string, string];
const stopped = () => existsSync(join(folder, 'stop')) || !existsSync(folder);
const deadline = Date.now() + 120000;

function launch(childRole: string, detached = false) {
  const child = spawn(process.execPath, [fixture, folder, run, childRole], {
    stdio: ['ignore', 1, 'ignore'],
    windowsHide: true,
    detached,
  });
  child.unref();
  return child.pid;
}

async function waitForRelease(marker: string) {
  while (!stopped() && !existsSync(join(folder, marker)) && Date.now() < deadline) await delay(40);
}

const record = join(folder, 'root.json');
switch (role) {
  case 'original': {
    const pid = launch('root', true);
    const root = observe(run).get('root');
    assert(root && root.pid === pid);
    writeFileSync(record, JSON.stringify(root), { flag: 'wx' });
    await waitForRelease('restart');
    break;
  }
  case 'replacement': {
    const saved = JSON.parse(readFileSync(record, 'utf8'));
    const current = observe(run).get('root');
    assert(sameProcess(saved, current));
    assert(!sameProcess({ ...saved, created: 'different birth time' }, current));
    await waitForRelease('release');
    break;
  }
  case 'root':
    launch('branch');
    launch('bridge');
    await waitForRelease('stop');
    break;
  case 'branch':
    launch('grandchild');
    await waitForRelease('stop');
    break;
  case 'bridge':
    launch('orphan', true);
    await waitForRelease('orphanize');
    break;
  case 'orphan':
    await waitForRelease('probe-writer');
    if (!stopped()) writeSync(1, 'orphan writer alive\n');
    await waitForRelease('stop');
    break;
  case 'grandchild':
    await waitForRelease('stop');
    break;
  default:
    throw new Error('Unknown fixture role');
}
