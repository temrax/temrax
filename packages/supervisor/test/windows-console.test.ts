import './support/helper-store.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { nativeExecution } from '../src/execution.ts';
import { inspect, start } from '../src/windows/index.ts';
import { assertMayBuildExecutables, helperOptions } from './support/host-guard.ts';

const windows = process.platform === 'win32';
const system = (tool: string) => join(process.env.SystemRoot!, 'System32', tool);

// A supervised job must never open a window on the user's desktop. The probe asks the OS
// for its console window: zero means a console without a window.
function prepareProbe() {
  assertMayBuildExecutables('compiling the console probe');
  const folder = mkdtempSync(join(tmpdir(), 'temrax-windows-console-'));
  const sid = /"(S-1-[0-9-]+)"\s*$/i.exec(
    execFileSync(system('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
      encoding: 'utf8',
      windowsHide: true,
    }),
  )![1]!;
  execFileSync(
    system('icacls.exe'),
    [folder, '/inheritance:r', '/grant:r', '*' + sid + ':(OI)(CI)F'],
    { stdio: 'ignore', windowsHide: true },
  );
  const probe = join(folder, 'ConsoleProbe.exe');
  execFileSync(
    join(process.env.SystemRoot!, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    [
      '/nologo',
      '/out:' + probe,
      fileURLToPath(new URL('./fixtures/ConsoleProbe.cs', import.meta.url)),
    ],
    { cwd: folder, env: { ...process.env, TEMP: folder, TMP: folder }, windowsHide: true },
  );
  return { folder, probe };
}

test(
  'Windows streamed job and its child have no console window',
  helperOptions({ skip: !windows }),
  async () => {
    const { folder, probe } = prepareProbe();
    try {
      const result = await nativeExecution(folder)({
        executable: probe,
        cwd: folder,
        args: [],
        env: { SystemRoot: process.env.SystemRoot! },
        input: '',
      });
      assert.equal(result.confirmedEnd, true);
      assert.equal(result.code, 0);
      assert.equal(result.stdout, 'root=0 leaf=0');
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  },
);

test(
  'Windows file-output job and its child have no console window',
  helperOptions({ skip: !windows }),
  async () => {
    const { folder, probe } = prepareProbe();
    try {
      const ticket = await start(folder, { executable: probe, cwd: folder, args: [] });
      const end = Date.now() + 15000;
      while (inspect(ticket).state !== 'confirmed-end') {
        assert.ok(Date.now() < end, 'job end not confirmed');
        await delay(25);
      }
      const state = inspect(ticket);
      assert.ok(state.state === 'confirmed-end' && state.output === 'complete');
      assert.equal(readFileSync(join(folder, 'generation-1', 'output'), 'utf8'), 'root=0 leaf=0');
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  },
);
