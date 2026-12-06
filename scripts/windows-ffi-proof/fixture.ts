// Node fixtures of the proof beside the shared process tree of scripts/windows-proof/fixture.ts.
//   share <folder>                 root inside the job; offers its output handle to the holder
//   hold-writer <folder>           outside the job; copies that handle and holds it until released
//   hold-job <folder> <ticket>     outside the job; holds a handle to the job until released
import { existsSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { closeHandle, duplicateFrom, raw, standardOutput, wide, winJobName } from './native.ts';

const [role, folder, ticket] = process.argv.slice(2) as [string, string, string | undefined];
const deadline = Date.now() + 120000;

async function waitFor(marker: string): Promise<void> {
  while (!existsSync(join(folder, marker))) {
    if (Date.now() >= deadline) throw new Error('fixture timeout waiting for ' + marker);
    await delay(25);
  }
}

switch (role) {
  case 'share': {
    writeFileSync(join(folder, 'share.handle'), process.pid + '\n' + standardOutput());
    writeSync(1, 'shared writer\n');
    await waitFor('writer.held');
    break;
  }
  case 'hold-writer': {
    await waitFor('share.handle');
    const [pid, handle] = readFileSync(join(folder, 'share.handle'), 'utf8').split('\n');
    const copy = duplicateFrom(Number(pid), BigInt(handle!));
    writeFileSync(join(folder, 'writer.held'), '');
    await waitFor('release.writer');
    closeHandle(copy);
    break;
  }
  case 'hold-job': {
    const queryAccess = 4;
    const job = raw.kernel32.OpenJobObjectW(queryAccess, 0, wide(winJobName(ticket!)));
    writeFileSync(join(folder, job === 0n ? 'job.failed' : 'job.held'), '');
    await waitFor('release.job');
    if (job !== 0n) closeHandle(job);
    break;
  }
  default:
    throw new Error('Unknown fixture role');
}
