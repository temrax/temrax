import { spawn } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  existsSync,
  readFileSync,
  readlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
const [folder, scenario, role = 'root'] = process.argv.slice(2);
const stat = readFileSync('/proc/self/stat', 'utf8');
writeFileSync(
  join(folder, role + '.json'),
  JSON.stringify({
    pid: process.pid,
    stat,
    pipe: readlinkSync('/proc/self/fd/1'),
  }),
);
if (role === 'root') appendFileSync(join(folder, 'launches'), 'root\n');
setTimeout(() => process.exit(0), 15000);
if (role === 'root' || role === 'branch') {
  const next = role === 'root' ? 'branch' : 'leaf';
  const child = spawn(process.execPath, [import.meta.filename, folder, scenario, next], {
    detached: role === 'branch',
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  child.unref();
  const waiting = setInterval(() => {
    if (existsSync(join(folder, 'leaf.json'))) {
      clearInterval(waiting);
      if (role === 'branch' || scenario === 'orphan') process.exit(0);
      if (scenario === 'closed-pipe') {
        closeSync(1);
        closeSync(2);
        process.exit(0);
      }
    }
  }, 5);
} else if (scenario === 'closed-pipe') {
  closeSync(1);
  closeSync(2);
}
