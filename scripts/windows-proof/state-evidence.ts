import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { keeperSource } from '../../packages/supervisor/src/windows/keeper.ts';
import { win32Source } from '../../packages/supervisor/src/windows/win32.ts';
import { prepare } from '../../packages/supervisor/src/windows/compiler.ts';
import { cancel, reap, recover, start } from '../../packages/supervisor/src/windows/index.ts';
import type { Command } from '../../packages/supervisor/src/windows/index.ts';

export function checkEarlyCancel(slot: string, command: Command) {
  const exe = prepare(slot);
  const token = randomUUID();
  const request = randomUUID();
  const generation = join(slot, 'generation-1');
  const attempt = join(slot, 'test-attempt');
  mkdirSync(generation);
  mkdirSync(attempt);
  const birth = execFileSync(exe, ['birth', String(process.pid)], {
    encoding: 'utf8',
    windowsHide: true,
  });
  writeFileSync(
    join(generation, 'request'),
    [
      request,
      token,
      JSON.stringify([command.executable, command.cwd, command.args]),
      process.pid,
      birth,
    ].join('\n'),
  );
  // Recover the published request before allowing the real helper to bind and resume a root.
  const ticket = recover(slot);
  assert(ticket);
  assert.equal(cancel(ticket).state, 'stop-requested');
  execFileSync(
    exe,
    ['keeper', generation, attempt, token, command.executable, command.cwd, ...command.args],
    { cwd: command.cwd, windowsHide: true, timeout: 15000 },
  );
  const end = reap(ticket);
  assert(end.state === 'confirmed-end' && end.exitCode === 1);
}

export async function checkState(slot: string, scratch: string, command: Command) {
  const ticket = { slot, generation: 1, token: randomUUID() };
  const generation = join(slot, 'generation-1');
  mkdirSync(generation);
  // This deliberately wrong birth time identifies neither this process nor a recycled PID.
  writeFileSync(
    join(generation, 'keeper'),
    [ticket.token, process.pid, '116444736000000000'].join('\n'),
  );
  assert.deepEqual(reap(ticket), { state: 'launch-failed' });
  writeFileSync(join(generation, 'intent'), ticket.token + '\nlaunch');
  assert.deepEqual(reap(ticket), { state: 'unconfirmed', reason: 'witness-lost' });
  await assert.rejects(start(slot, command), /occupied/);
  writeFileSync(join(generation, 'receipt'), randomUUID() + '\nlaunch-failed');
  assert.equal(reap(ticket).state, 'unconfirmed');
  await assert.rejects(start(slot, command), /occupied/);
  writeFileSync(join(generation, 'receipt'), ticket.token + '\nconfirmed-end\n');
  await assert.rejects(start(slot, command), /occupied/);

  const compiler = join(
    process.env.SystemRoot!,
    'Microsoft.NET',
    'Framework64',
    'v4.0.30319',
    'csc.exe',
  );
  const source = join(scratch, 'drain-source.cs');
  const executable = join(scratch, 'DrainWitness.exe');
  writeFileSync(source, win32Source + keeperSource);
  execFileSync(
    compiler,
    [
      '/nologo',
      '/main:DrainWitness',
      '/out:' + executable,
      source,
      fileURLToPath(new URL('./DrainWitness.cs', import.meta.url)),
    ],
    { cwd: scratch, env: { ...process.env, TMP: scratch, TEMP: scratch }, windowsHide: true },
  );
  // The destination is an existing directory. The producer independently counts every byte it sends.
  execFileSync(executable, [generation, String(process.pid), ticket.token], {
    cwd: scratch,
    timeout: 10000,
    windowsHide: true,
    stdio: 'inherit',
  });
  unlinkSync(join(generation, 'receipt'));
  writeFileSync(
    join(generation, 'request'),
    [randomUUID(), ticket.token, '[]', process.pid, '116444736000000000'].join('\n'),
  );
  assert.deepEqual(reap(ticket), { state: 'unconfirmed', reason: 'pipe-read-failed' });
  await assert.rejects(start(slot, command), /occupied/);
}
