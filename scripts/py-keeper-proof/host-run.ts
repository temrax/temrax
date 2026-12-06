// The admission run on a Windows host with Smart App Control: runs run.ts under a tripwire that
// stops it at the first new Code Integrity block record (event 3077) of any file, and reports it.
// The Code Integrity log is read through the inbox wevtutil.exe, without elevation. A record that
// appears up to three seconds after the proof ended still counts.
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { systemTool } from '../windows-proof/process-table.ts';
import { blockRecords, CODE_INTEGRITY_LOG } from '../../packages/supervisor/src/windows/policy.ts';

const query = (filter: string, ...options: string[]) =>
  execFileSync(
    systemTool('wevtutil.exe'),
    ['qe', CODE_INTEGRITY_LOG, '/q:*[System[(EventID=3077)' + filter + ']]', ...options, '/f:xml'],
    { encoding: 'utf8', windowsHide: true, timeout: 10000 },
  );
const ids = (xml: string) =>
  [...xml.matchAll(/<EventRecordID>(\d+)<\/EventRecordID>/g)].map((match) => Number(match[1]));

const baseline = Math.max(0, ...ids(query('', '/rd:true', '/c:1')));
const fresh = () => query(' and (EventRecordID>' + baseline + ')');
const startedAt = new Date().toISOString();
console.log(JSON.stringify({ tripwire: 'armed', baseline, startedAt }));
const proof = spawn(process.execPath, [fileURLToPath(new URL('./run.ts', import.meta.url))], {
  stdio: 'inherit',
  windowsHide: true,
});
let exitCode: number | null | undefined;
proof.once('exit', (code) => {
  exitCode = code;
});
let tripped = '';
while (exitCode === undefined) {
  tripped = fresh();
  if (ids(tripped).length > 0) {
    execFileSync(systemTool('taskkill.exe'), ['/pid', String(proof.pid), '/t', '/f'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    break;
  }
  await delay(1000);
}
if (ids(tripped).length === 0) {
  await delay(3000);
  tripped = fresh();
}
const blocks = ids(tripped);
console.log(
  JSON.stringify({
    tripwire: blocks.length > 0 ? 'tripped' : 'clear',
    startedAt,
    endedAt: new Date().toISOString(),
    proofExit: exitCode ?? 'stopped',
    newRecords: blocks,
    blocked: blockRecords(tripped).map(({ systemTime, file, policyName }) => ({
      systemTime,
      file,
      policyName,
    })),
  }),
);
process.exitCode = blocks.length > 0 ? 2 : (exitCode ?? 1);
