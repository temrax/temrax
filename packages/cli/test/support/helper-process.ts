import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { identityProbe, type ProcessIdentity } from '@temrax/supervisor/host';
import { nativeFields } from '../../../supervisor/test/posix-oracle.ts';

const root = fileURLToPath(new URL('../../../keeper-win32-x64', import.meta.url));
const python = join(root, 'runtime', 'python.exe');
const keeper = join(root, 'keeper.py');

// A positive int32 beyond the PID ranges on Linux and macOS. Windows allocates
// multiples of four. Never borrow the number of a child that just exited.
export function absentPid(): number {
  const pid = 2_147_483_647;
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  return pid;
}

export function windowsBirthAvailable(): boolean {
  return existsSync(python) && existsSync(keeper);
}

// The helper records its own birth before it can be stopped. A later lookup by the
// test might already find a different process. Publish the complete record at once.
export function publishHelper(file: string): string {
  let birth: string;
  if (process.platform === 'linux') {
    birth = "fs.readFileSync('/proc/self/stat', 'utf8')";
  } else if (process.platform === 'win32') {
    assert.ok(windowsBirthAvailable(), 'missing Windows keeper');
    birth = `(await import('node:child_process')).execFileSync(${JSON.stringify(python)},
      ['-I', '-S', '-B', ${JSON.stringify(keeper)}, 'birth', String(process.pid)],
      { encoding: 'utf8', windowsHide: true, timeout: 120_000 }).trim()`;
  } else {
    birth = `(await import(${JSON.stringify(import.meta.resolve('@temrax/supervisor/host'))})).identityProbe().current().created`;
  }
  return `const fs = await import('node:fs');
    const file = ${JSON.stringify(file)};
    fs.writeFileSync(file + '.tmp', JSON.stringify({ pid: process.pid, created: ${birth} }));
    fs.renameSync(file + '.tmp', file);`;
}

export function readHelper(file: string): ProcessIdentity {
  const { pid, created } = JSON.parse(readFileSync(file, 'utf8')) as ProcessIdentity;
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  assert.ok(typeof created === 'string' && created.length > 0);
  if (process.platform === 'linux') {
    assert.ok(created.startsWith(`${pid} (`));
    const start = nativeFields(created)[19];
    assert.ok(start && /^\d+$/u.test(start));
    return { pid, created: start };
  }
  if (process.platform === 'win32') assert.match(created, /^\d+$/u);
  return { pid, created };
}

export function helperEnded({ pid, created }: ProcessIdentity): boolean {
  if (process.platform === 'linux') {
    // Keep counting a zombie until it is reaped, just as signal zero did.
    try {
      const start = nativeFields(readFileSync(`/proc/${pid}/stat`, 'utf8'))[19];
      assert.ok(start && /^\d+$/u.test(start));
      return start !== created;
    } catch (error) {
      if (['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) return true;
      throw error;
    }
  }
  if (process.platform === 'win32') {
    const { status } = spawnSync(
      python,
      ['-I', '-S', '-B', keeper, 'identity', String(pid), created],
      {
        windowsHide: true,
        timeout: 120_000,
      },
    );
    if (status === 3) return true;
    assert.equal(status, 0, `unexpected keeper identity status for ${pid}`);
    return false;
  }
  const state = identityProbe().state({ pid, created });
  assert.notEqual(state, 'unknown');
  return state === 'ended';
}
