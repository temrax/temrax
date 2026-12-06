import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { keeperArguments, prepare } from '../../packages/supervisor/src/windows/provision.ts';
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
  const birth = execFileSync(exe, keeperArguments(exe, ['birth', String(process.pid)]), {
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
    keeperArguments(exe, [
      'keeper',
      generation,
      attempt,
      token,
      command.executable,
      command.cwd,
      ...command.args,
    ]),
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

  // The keeper's own drain, run by the keeper's python.exe: the destination is an existing
  // directory, and the producer independently counts every byte it sends.
  const python = prepare(slot);
  const witness = fileURLToPath(new URL('./drain-witness.py', import.meta.url));
  execFileSync(python, ['-I', '-S', '-B', witness, dirname(python), generation, ticket.token], {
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
