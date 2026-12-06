import './support/helper-store.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { keeperArguments, prepare } from '../src/windows/provision.ts';
import { start, inspect, cancel } from '../src/windows/index.ts';
import { wslRequest } from '../src/wsl.ts';
import childProcess, { type SpawnOptions } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
// The system tools by absolute path: a bare name finds Git's own `whoami` first on a Git Bash PATH.
const system = (tool: string) => join(process.env.SystemRoot!, 'System32', tool);
function scratch() {
  const folder = mkdtempSync(join(tmpdir(), 'temrax-windows-stream-'));
  const sid = /"(S-1-[0-9-]+)"\s*$/i.exec(
    execFileSync(system('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }),
  )![1]!;
  execFileSync(
    system('icacls.exe'),
    [folder, '/inheritance:r', '/grant:r', '*' + sid + ':(OI)(CI)F'],
    {
      stdio: 'ignore',
    },
  );
  return folder;
}
async function until(check: () => boolean) {
  const end = Date.now() + 10000;
  while (!check()) {
    assert.ok(Date.now() < end);
    await delay(20);
  }
}
test(
  'Windows stalled output forwarding cannot prevent an incomplete terminal receipt',
  helperOptions({ skip: process.platform !== 'win32' }),
  async () => {
    const folder = scratch(),
      generation = join(folder, 'generation-1'),
      attempt = join(folder, 'attempt'),
      token = randomUUID();
    mkdirSync(generation);
    mkdirSync(attempt);
    const python = prepare(folder);
    const child = spawn(
      python,
      keeperArguments(python, [
        'stream',
        generation,
        attempt,
        token,
        process.execPath,
        folder,
        '500',
        '-e',
        `const fs=require('node:fs');for(let i=0;i<256;i++)fs.writeSync(1,Buffer.alloc(32768,65));setInterval(()=>{},1000);`,
      ]),
      { stdio: 'pipe', windowsHide: true },
    );
    child.stdin.end(); // Deliberately keep stdout connected without consuming it.
    try {
      await until(() => existsSync(join(generation, 'receipt')));
      const fields = readFileSync(join(generation, 'receipt'), 'utf8').split('\n');
      assert.equal(fields[1], 'confirmed-end');
      assert.equal(fields[5], 'incomplete');
      assert.ok(Number(fields[6]) > 0);
    } finally {
      child.stdout.destroy();
      child.stderr.destroy();
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null) resolve();
        else child.once('exit', () => resolve());
      });
      rmSync(folder, { recursive: true, force: true });
    }
  },
);
test(
  'Windows legacy file output honors its accepted timeout',
  helperOptions({ skip: process.platform !== 'win32' }),
  async () => {
    const folder = scratch();
    let ticket;
    try {
      ticket = await start(folder, {
        executable: process.execPath,
        cwd: folder,
        args: ['-e', 'setInterval(()=>{},1000)'],
        timeoutMs: 100,
      });
      await until(() => inspect(ticket!).state === 'confirmed-end');
    } finally {
      if (ticket) cancel(ticket);
      rmSync(folder, { recursive: true, force: true });
    }
  },
);
test(
  'oversized WSL request is rejected before transport spawn',
  helperOptions({ skip: process.platform !== 'win32' }),
  () => {
    const original = childProcess.spawn;
    let calls = 0;
    childProcess.spawn = (() => {
      calls++;
      throw new Error('unexpected-spawn');
    }) as unknown as typeof original;
    syncBuiltinESMExports();
    try {
      assert.throws(
        () =>
          wslRequest(
            {
              executable: process.execPath,
              distribution: 'fixture',
              node: '/node',
              bridge: '/bridge',
              slot: '/slot',
            },
            { input: 'x'.repeat(64 * 1024 * 1024) },
          ),
        /protocol-limit/,
      );
      assert.equal(calls, 0);
    } finally {
      childProcess.spawn = original;
      syncBuiltinESMExports();
    }
  },
);
import { nativeExecution } from '../src/execution.ts';
import { helperOptions } from './support/host-guard.ts';

test(
  'Windows streaming preserves a multi-megabyte output burst',
  helperOptions({ skip: process.platform !== 'win32' }),
  async () => {
    const folder = scratch();
    try {
      const size = 4 * 1024 * 1024;
      const result = await nativeExecution(folder)({
        executable: process.execPath,
        cwd: folder,
        args: ['-e', `require('node:fs').writeSync(1, Buffer.alloc(${size}, 65))`],
        env: {},
        input: '',
      });
      assert.equal(result.confirmedEnd, true);
      assert.equal(result.code, 0);
      assert.equal(result.stdout, 'A'.repeat(size));
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  },
);

test(
  'Windows setup failure retains its ticket and observes the launch-failed receipt',
  helperOptions({ skip: process.platform !== 'win32' }),
  async () => {
    const folder = scratch();
    const original = childProcess.spawn;
    // The keeper's arguments follow `-I -S -B keeper.py`: verb, generation, attempt, ticket, then
    // the root executable, which this test replaces by one that does not exist.
    const root = keeperArguments('', []).length + 4;
    childProcess.spawn = ((exe: string, args: readonly string[], options: SpawnOptions) =>
      original(
        exe,
        (args as string[]).map((arg, index) =>
          index === root ? join(folder, 'missing-root.exe') : arg,
        ),
        options ?? {},
      )) as unknown as typeof original;
    syncBuiltinESMExports();
    try {
      const result = await nativeExecution(folder)({
        executable: process.execPath,
        cwd: folder,
        args: ['-e', 'process.exit(0)'],
        env: {},
        input: '',
      });
      assert.equal(result.started, false);
      assert.equal(result.confirmedEnd, true);
    } finally {
      childProcess.spawn = original;
      syncBuiltinESMExports();
      rmSync(folder, { recursive: true, force: true });
    }
  },
);

test(
  'Windows disconnected forwarding records lost bytes',
  helperOptions({ skip: process.platform !== 'win32' }),
  async () => {
    const folder = scratch(),
      generation = join(folder, 'generation-1'),
      attempt = join(folder, 'attempt'),
      token = randomUUID();
    mkdirSync(generation);
    mkdirSync(attempt);
    const python = prepare(folder);
    const child = spawn(
      python,
      keeperArguments(python, [
        'stream',
        generation,
        attempt,
        token,
        process.execPath,
        folder,
        '5000',
        '-e',
        "setTimeout(()=>require('node:fs').writeSync(1, Buffer.alloc(4<<20, 65)),200)",
      ]),
      { stdio: 'pipe', windowsHide: true },
    );
    child.stdin.end();
    child.stdout.destroy();
    child.stderr.resume();
    try {
      await until(() => existsSync(join(generation, 'receipt')));
      const fields = readFileSync(join(generation, 'receipt'), 'utf8').split('\n');
      assert.equal(fields[1], 'confirmed-end');
      assert.equal(fields[5], 'incomplete');
      assert.ok(Number(fields[6]) > 0);
    } finally {
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null) resolve();
        else child.once('exit', () => resolve());
      });
      rmSync(folder, { recursive: true, force: true });
    }
  },
);
