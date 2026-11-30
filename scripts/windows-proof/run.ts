import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, release } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { fixture, observe, sameProcess, systemTool } from './process-table.ts';

assert.equal(process.platform, 'win32');
const folder = mkdtempSync(join(tmpdir(), 'temrax-windows-proof-'));
const run = randomUUID();
const signal = (name: string) => writeFileSync(join(folder, name), '');
const cases: { name: string; result: string; observation: string; durationMs: number }[] = [];
let started = performance.now();
function measure(name: string, result: string, observation: string) {
  cases.push({ name, result, observation, durationMs: Math.round(performance.now() - started) });
  started = performance.now();
}

async function until(condition: () => boolean, message: string) {
  const deadline = Date.now() + 20000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(message);
    await delay(60);
  }
}

function supervisor(role: string) {
  const child = spawn(process.execPath, [fixture, folder, run, role], {
    stdio: ['ignore', 'pipe', 'inherit'],
    windowsHide: true,
  });
  const exit = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', resolve);
  });
  return { child, exit };
}

async function witnessGroup() {
  const compiler = join(
    process.env.SystemRoot!,
    'Microsoft.NET',
    'Framework64',
    'v4.0.30319',
    'csc.exe',
  );
  const source = fileURLToPath(new URL('./GroupWitness.cs', import.meta.url));
  const witness = join(folder, 'GroupWitness.exe');
  execFileSync(compiler, ['/nologo', '/target:exe', '/out:' + witness, source], {
    cwd: folder,
    env: { ...process.env, TMP: folder, TEMP: folder },
    windowsHide: true,
  });
  const options = { cwd: folder, detached: true, windowsHide: true, stdio: 'ignore' } as const;
  const leader = spawn(witness, ['leader'], options);
  const leaderExit = once(leader, 'exit');
  try {
    await until(
      () => existsSync(join(folder, 'member.ready')) && existsSync(join(folder, 'leader.ready')),
      'Console receivers missing',
    );
    const sender = spawn(witness, ['sender', String(leader.pid)], options);
    const [senderCode] = await once(sender, 'exit');
    assert.equal(senderCode, 0, 'Group routing or the other-group control failed');
  } finally {
    signal('group.stop');
    const [leaderCode] = await leaderExit;
    assert.equal(leaderCode, 0, 'Leader and member must each receive exactly one event');
  }
}

try {
  await witnessGroup();
  measure(
    'group start',
    'yes',
    'A sender in another group shared the console. Only the addressed leader and its child received the first break. The sender received the second break targeted to its own group.',
  );
  const first = supervisor('original');
  let eof = false;
  let output = '';
  first.child.stdout
    .setEncoding('utf8')
    .on('data', (chunk: string) => {
      output += chunk;
    })
    .once('end', () => {
      eof = true;
    });
  await until(() => observe(run).size === 6, 'Incomplete fixture tree');
  const tree = observe(run);
  const root = tree.get('root')!;
  const orphan = tree.get('orphan')!;
  assert.equal(root.parent, first.child.pid);
  assert.equal(tree.get('branch')!.parent, root.pid);
  assert.equal(tree.get('grandchild')!.parent, tree.get('branch')!.pid);
  assert.equal(tree.get('bridge')!.parent, root.pid);
  assert.equal(orphan.parent, tree.get('bridge')!.pid);
  signal('orphanize');
  await until(() => !observe(run).has('bridge'), 'Orphan parent still present');
  signal('restart');
  assert.equal(await first.exit, 0);
  const second = supervisor('replacement');
  second.child.stdout.resume();
  await until(() => observe(run).has('replacement'), 'Replacement missing');
  const resumed = observe(run);
  assert(!resumed.has('original'));
  assert(sameProcess(root, resumed.get('root')));
  assert(sameProcess(orphan, resumed.get('orphan')));
  signal('release');
  assert.equal(await second.exit, 0);
  measure(
    'identity after restart',
    'root only',
    'Two supervisor lifetimes bracketed the same root PID and WMI creation time. A changed birth time was rejected. This identifies one process.',
  );
  assert(!eof);
  assert(sameProcess(root, observe(run).get('root')));
  execFileSync(systemTool('taskkill.exe'), ['/pid', String(root.pid), '/t', '/f'], {
    windowsHide: true,
    timeout: 10000,
  });
  await until(() => {
    const live = observe(run);
    return !live.has('root') && !live.has('branch') && !live.has('grandchild');
  }, 'Connected descendants survived the tree kill');
  assert(sameProcess(orphan, observe(run).get('orphan')));
  measure(
    'tree cancellation',
    'no',
    'Root, branch and grandchild disappeared. The child of the exited bridge remained alive with its original creation time.',
  );
  signal('probe-writer');
  await until(
    () => output.includes('orphan writer alive\n'),
    'Missing post-cancellation pipe write',
  );
  assert(!eof, 'EOF while an orphan should still own the write end');
  signal('stop');
  await until(() => eof && observe(run).size === 0, 'Missing EOF or a surviving process');
  measure(
    'end confirmation',
    'conditional',
    'The orphan wrote through the inherited pipe after tree cancellation. EOF and an empty fixture process table followed release of the last writer.',
  );
  console.log(
    JSON.stringify(
      {
        windows: release(),
        node: process.version,
        runner: process.env.GITHUB_ACTIONS === 'true' ? 'windows-latest' : 'local',
        cases,
        nativeHelperNeeded: true,
      },
      null,
      2,
    ),
  );
} finally {
  signal('stop');
  await until(() => observe(run).size === 0, 'Fixture cleanup incomplete');
  rmSync(folder, { recursive: true });
}
