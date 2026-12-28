import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { EXIT } from '../src/outcome.ts';
import { capture, pool, until } from './support/verify-interrupt.ts';
import { APPROVE, config, stateWorld } from './support/verify-state-dir.ts';

function windowsKeeperPaths(): { readonly python: string; readonly keeper: string } {
  const root = fileURLToPath(new URL('../../keeper-win32-x64', import.meta.url));
  const python = join(root, 'runtime', 'python.exe');
  const keeper = join(root, 'keeper.py');
  assert.equal(existsSync(python), true, `missing Windows keeper Python: ${python}`);
  assert.equal(existsSync(keeper), true, `missing Windows keeper script: ${keeper}`);
  return { python, keeper };
}

function readWindowsBirth(pid: number): string {
  const { python, keeper } = windowsKeeperPaths();
  const result = spawnSync(python, ['-I', '-S', '-B', keeper, 'birth', String(pid)], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 120_000,
  });
  assert.equal(result.status, 0, `keeper birth failed for pid ${pid}: ${result.stderr}`);
  const birth = result.stdout.trim();
  assert.match(birth, /^\d+$/u, `unexpected keeper birth output for pid ${pid}: ${birth}`);
  return birth;
}

function assertWindowsEnded(pid: number, birth: string): void {
  const { python, keeper } = windowsKeeperPaths();
  const result = spawnSync(python, ['-I', '-S', '-B', keeper, 'identity', String(pid), birth], {
    windowsHide: true,
    timeout: 120_000,
  });
  assert.equal(result.status, 3, `child ${pid} (${birth}) still alive after slot release`);
}

test('terminating a real verify step ends the child before capacity returns', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'verify-step-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pid = join(dir, 'pid');
  const latch = join(dir, 'wait');
  const code = `import test from 'node:test';
 import {existsSync,writeFileSync} from 'node:fs';
 import {setTimeout} from 'node:timers/promises';
 test('adds',async()=>{
   if(!existsSync(${JSON.stringify(latch)}))return;
   writeFileSync(${JSON.stringify(pid)},String(process.pid));
   const end=Date.now()+90000;
   while(existsSync(${JSON.stringify(latch)}) && Date.now()<end)await setTimeout(50);
 });\n`;
  const name = 'example-verify';
  const world = stateWorld(t, config({ stateDir: name }), code);
  const slots = pool(world, name);
  assert.equal(await world.verify('approve', ...APPROVE), EXIT.passed);
  const approval = world.line().approval;
  const listeners = capture();
  writeFileSync(latch, '');
  const running = world.verify('run', '--approval', approval);
  try {
    await until(async () => existsSync(pid) && readFileSync(pid, 'utf8').length > 0, running);
    const child = Number(readFileSync(pid, 'utf8'));
    assert.ok(Number.isSafeInteger(child) && child > 0);
    assert.equal((await slots.status()).holds.length, 1);
    const childBirth = process.platform === 'win32' ? readWindowsBirth(child) : null;
    listeners.send('SIGTERM');
    await until(async () => !(await slots.status()).holds.length, running);
    if (childBirth !== null) assertWindowsEnded(child, childBirth);
    else assert.throws(() => process.kill(child, 0), { code: 'ESRCH' });
    assert.notEqual(await running, EXIT.passed);
    assert.equal(world.line().green, null);
    assert.notEqual(world.line().outcome, 'passed');
    assert.deepEqual((await slots.status()).waiting, []);
    listeners.restored();
  } finally {
    rmSync(latch, { force: true });
    await running;
  }
  assert.equal(await world.verify('run', '--approval', approval), EXIT.passed);
  assert.equal(world.line().outcome, 'passed');
  assert.match(world.line().green, /^[a-f0-9]{64}$/u);
  listeners.restored();
});
