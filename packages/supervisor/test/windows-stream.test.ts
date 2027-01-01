import './support/helper-store.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { keeperArguments, prepare } from '../src/windows/provision.ts';
import { start, inspect, cancel } from '../src/windows/index.ts';
import { waitForJob } from './support/job-state.ts';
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
  const end = Date.now() + 120_000;
  while (!check()) {
    assert.ok(Date.now() < end);
    await delay(20);
  }
}
test(
  'Windows stalled output forwarding cannot prevent an incomplete terminal receipt',
  { skip: process.platform !== 'win32' },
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
  { skip: process.platform !== 'win32' },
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
  { skip: process.platform !== 'win32' },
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

test(
  'Windows streaming preserves a multi-megabyte output burst',
  { skip: process.platform !== 'win32' },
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
  { skip: process.platform !== 'win32' },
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
  { skip: process.platform !== 'win32' },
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

const idle = ['-e', 'setInterval(() => {}, 1000)'];
// Copies of Node under the names of programs that a command leaves behind.
function standIns(folder: string, names: readonly string[]) {
  for (const name of names) copyFileSync(process.execPath, join(folder, name));
}
// Starts these programs, fails if one of them is gone while the command still runs, and ends with 7.
const leaving = (names: readonly string[]) => [
  '-e',
  `const { spawn } = require('node:child_process');
const options = { detached: true, stdio: 'ignore', windowsHide: true };
const left = ${JSON.stringify(names)}.map((name) => spawn('./' + name, ${JSON.stringify(idle)}, options));
setTimeout(() => {
  for (const { pid } of left) process.kill(pid, 0);
  require('node:fs').writeFileSync('left.json', JSON.stringify(left.map(({ pid }) => pid)));
  process.exit(7);
}, 1000);`,
];

test(
  'Windows ends the helpers of the Microsoft compiler that a command left, and no others',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const folder = scratch();
    const names = ['vctip.exe', 'mspdbsrv.exe'];
    standIns(folder, names);
    const outside = spawn(join(folder, 'vctip.exe'), idle, { stdio: 'ignore', windowsHide: true });
    try {
      const result = await nativeExecution(join(folder, 'slot'))({
        executable: process.execPath,
        cwd: folder,
        args: leaving(names),
        deadline: Date.now() + 30_000,
        env: {},
        input: '',
        signal: t.signal,
      });
      assert.equal(result.confirmedEnd, true);
      assert.equal(result.expired, false);
      assert.equal(result.code, 7);
      assert.equal(outside.exitCode ?? outside.signalCode, null);
    } finally {
      if (outside.exitCode === null && outside.signalCode === null) {
        const gone = new Promise((resolve) => outside.once('exit', resolve));
        outside.kill();
        await gone;
      }
      rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
    }
  },
);

test(
  'Windows waits for any other program a command left, and leaves the helpers beside it alone',
  { skip: process.platform !== 'win32' },
  async () => {
    const folder = scratch();
    const names = ['vctip.exe', 'other.exe'];
    standIns(folder, names);
    let ticket;
    try {
      ticket = await start(folder, {
        executable: process.execPath,
        cwd: folder,
        args: leaving(names),
      });
      await waitForJob(ticket, 'running', () => existsSync(join(folder, 'left.json')));
      await delay(2000);
      assert.equal(inspect(ticket).state, 'running');
      for (const pid of JSON.parse(readFileSync(join(folder, 'left.json'), 'utf8')) as number[])
        process.kill(pid, 0);
    } finally {
      if (ticket) {
        cancel(ticket);
        await waitForJob(ticket, 'confirmed-end');
      }
      rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
    }
  },
);

test(
  'Windows gives every command a debug server of its own',
  { skip: process.platform !== 'win32' },
  async () => {
    const folder = scratch();
    try {
      const endpoint = async () => {
        const { stdout } = await nativeExecution(folder)({
          executable: process.execPath,
          cwd: folder,
          args: ['-p', 'process.env._MSPDBSRV_ENDPOINT_'],
          env: { _MSPDBSRV_ENDPOINT_: 'shared' },
          input: '',
        });
        return stdout.trim();
      };
      const first = await endpoint();
      assert.match(first, /^[0-9a-f]{32}$/);
      assert.notEqual(await endpoint(), first);
    } finally {
      rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
    }
  },
);
