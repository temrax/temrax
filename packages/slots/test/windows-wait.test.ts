// Exercise the actual Windows wait, its shared reader and the independently checked retry.
import assert from 'node:assert/strict';
import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { firstCause } from '../../supervisor/src/helper.ts';
import test from 'node:test';
import {
  createOwnedFolder,
  HELPER_STORE_VARIABLE,
  hostSupervisor,
  withFolderChecks,
  type HostSupervisor,
} from '@temrax/supervisor/host';
import { freshHelperStore } from '../../supervisor/test/support/helper-store.ts';
import { openSlotsWith } from '../src/slots.ts';
import { settings, stateRoot } from './support/world.ts';

const windows = { skip: process.platform !== 'win32' };

for (const scenario of ['pass', 'fail', 'second timeout'] as const) {
  test('one Windows ownership timeout while waiting: ' + scenario, windows, async (t) => {
    const store = join(freshHelperStore(t), 'private');
    const root = join(stateRoot(t), 'state');
    createOwnedFolder(store);
    createOwnedFolder(root);
    process.env[HELPER_STORE_VARIABLE] = store;

    let misses = 0;
    let repeats = 0;
    let generation = '';
    let unavailable = false;
    const supervisor: HostSupervisor = {
      ...hostSupervisor,
      recover(slot) {
        if (unavailable) throw new Error('record-unreadable');
        return hostSupervisor.recover(slot);
      },
      async inspectWaiting(ticket, deadline, current) {
        generation = join(ticket.slot, 'generation-' + ticket.generation);
        const wait = Atomics.wait;
        const reader = t.mock.method(Atomics, 'wait', ((...args: Parameters<typeof wait>) => {
          if (misses === 0) {
            misses++;
            return 'timed-out';
          }
          return wait(...args);
        }) as typeof wait);
        const exec = child.execFileSync;
        const bootstrap = t.mock.method(child, 'execFileSync', ((
          file: string,
          args: string[],
          options: object,
        ) => {
          if (file.endsWith('cscript.exe') && args[3] === ticket.slot) {
            repeats++;
            if (scenario === 'second timeout')
              throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
          }
          return exec(file, args, options);
        }) as typeof exec);
        syncBuiltinESMExports();
        try {
          return await hostSupervisor.inspectWaiting!(ticket, deadline, current);
        } finally {
          reader.mock.restore();
          bootstrap.mock.restore();
          syncBuiltinESMExports();
        }
      },
    };
    await withFolderChecks(async () => {
      const api = openSlotsWith(
        { stateRoot: root, settings: settings({ load: 1 }) },
        { supervisor },
      );
      const hold = await api.acquire({ request: 'load' }, { label: 'wait' });
      const code = scenario === 'fail' ? 1 : 0;
      let output = '';
      const result = await hold.run(
        {
          executable: process.execPath,
          cwd: root,
          inherit: false,
          args: ['-e', `console.log("done");process.exitCode=${code}`],
        },
        {
          output: (_, bytes) => {
            output += bytes.toString();
          },
        },
      );
      assert.equal(misses, 1);
      assert.equal(repeats, 1);
      if (scenario === 'second timeout') {
        assert.equal(result.outcome, 'unconfirmed');
        assert.equal(result.helper?.cause.call, 'storage-reader');
        assert.equal(result.helper?.cause.detail, 'storage check timed out');
        assert.deepEqual(firstCause(generation), result.helper);
        // The wait kept the hold. An explicit release must obtain its own proof.
        unavailable = true;
        assert.equal((await api.status()).holds[0]?.acquisition, hold.acquisition);
        await assert.rejects(hold.release(), { code: 'run_active' });
        unavailable = false;
        await hold.release();
        return;
      }
      assert.equal(firstCause(generation), undefined);
      assert.deepEqual(result, {
        outcome: 'ended',
        exitCode: code,
        output: 'complete',
        cancel: null,
      });
      assert.equal(output.trim(), 'done');
      await hold.release();
    });
  });
}
