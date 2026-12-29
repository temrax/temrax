import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { nativeExecution } from '../src/execution.ts';
import { HelperFailure } from '../src/helper.ts';
import { privateTestFolder } from './support/helper-store.ts';

const onlyWindows = { skip: process.platform !== 'win32' };
const refused = (call: string) => (error: unknown) =>
  error instanceof HelperFailure && error.record.cause.call === call;

test(
  'only the new job leaf gets its owner set, a failed setup leaves no lock, and a retry runs',
  onlyWindows,
  async (t) => {
    const root = privateTestFolder('temrax-new-slot-');
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
    const slot = join(root, 'new-parent', 'adapter');
    const run = nativeExecution(slot);
    const command = {
      executable: process.execPath,
      cwd: root,
      args: ['-e', ''],
      env: {},
      input: '',
    };
    const original = childProcess.execFileSync;
    const owned: string[] = [];
    let fail = true;
    const calls = t.mock.method(
      childProcess,
      'execFileSync',
      (file: string, args: string[], options: object) => {
        if (
          basename(file).toLowerCase() === 'icacls.exe' &&
          args[1] === '/setowner' &&
          dirname(args[0]!) === dirname(slot)
        ) {
          owned.push(args[0]!);
          if (fail) throw Object.assign(new Error('owner refused'), { status: 1 });
        }
        return original(file, args, options);
      },
    );
    syncBuiltinESMExports();
    try {
      await assert.rejects(run(command), refused('owner-set'));
      assert.deepEqual(owned, [slot]);
      assert.equal(existsSync(slot), false);
      fail = false;
      assert.equal((await run(command)).code, 0);
      assert.equal((await run(command)).code, 0);
      assert.deepEqual(owned, [slot, slot]);
    } finally {
      calls.mock.restore();
      syncBuiltinESMExports();
    }
  },
);

test('a pre-existing writable job folder stays refused and unchanged', onlyWindows, async (t) => {
  const root = privateTestFolder('temrax-existing-slot-');
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const slot = join(root, 'adapter');
  mkdirSync(slot);
  const tool = join(process.env.SystemRoot!, 'System32', 'icacls.exe');
  const acl = (...args: string[]) =>
    childProcess.execFileSync(tool, [slot, ...args], { windowsHide: true });
  acl('/grant', '*S-1-1-0:(W)');
  const before = acl();
  await assert.rejects(
    nativeExecution(slot)({
      executable: process.execPath,
      cwd: root,
      args: ['-e', ''],
      env: {},
      input: '',
    }),
    refused('owner-check'),
  );
  assert.deepEqual(acl(), before);
  assert.deepEqual(readdirSync(slot), []);
});
