import './support/helper-store.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import childProcess, { type SpawnOptions } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { start, inspect } from '../src/posix/index.ts';
import { nativeExecution } from '../src/execution.ts';
import type { Ticket } from '../src/posix/index.ts';

test(
  'a POSIX keeper exiting before binding seals the reservation and permits replacement',
  { skip: process.platform !== 'linux' },
  async () => {
    const slot = mkdtempSync(join(tmpdir(), 'temrax-unbound-start-'));
    const original = childProcess.spawn;
    childProcess.spawn = ((_exe: string, _args: readonly string[], options: SpawnOptions) =>
      original(
        process.execPath,
        ['-e', 'process.exit(0)'],
        options ?? {},
      )) as unknown as typeof original;
    syncBuiltinESMExports();
    const command = { executable: process.execPath, cwd: slot, args: ['-e', 'process.exit(0)'] };
    try {
      let ticket: Ticket | undefined;
      await assert.rejects(start(slot, command), (error: Error) => {
        ticket = error.cause as Ticket;
        return error.message === 'launch-unconfirmed';
      });
      assert.ok(ticket);
      assert.equal(inspect(ticket).state, 'launch-failed');
      childProcess.spawn = original;
      syncBuiltinESMExports();
      const result = await nativeExecution(slot)({ ...command, env: {}, input: '' });
      assert.equal(result.confirmedEnd, true);
      assert.equal(result.code, 0);
    } finally {
      childProcess.spawn = original;
      syncBuiltinESMExports();
      rmSync(slot, { recursive: true, force: true });
    }
  },
);
