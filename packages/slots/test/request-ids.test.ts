// A guard for the supervisor's start contract: one request ID is started by one caller at a time,
// and a helper failure from `start` proves only that this call reserved nothing. The slots' runs and
// the streaming execution never reuse a request ID: every start gets a fresh one, so neither can
// infer a request's state from another call's failure. Paths are the test's own.
import '../../supervisor/test/support/helper-store.ts';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { hostSupervisor, type HostSupervisor, type Ticket } from '@temrax/supervisor/host';
import { nativeExecution } from '@temrax/supervisor/execution';
import { openSlotsWith } from '../src/slots.ts';
import { ownedFolder } from './support/folder.ts';
import { realProbe } from './support/probe.ts';
import { settings, stateRoot } from './support/world.ts';
import { helperOptions } from '../../supervisor/test/support/host-guard.ts';

const supported = { skip: !(process.platform === 'win32' || process.platform === 'linux') };

// The request ID the supervisor recorded for a ticket's generation, in either platform's form.
function requestIdOf(ticket: Ticket): string {
  const text = readFileSync(
    join(ticket.slot, 'generation-' + ticket.generation, 'request'),
    'utf8',
  );
  return text.startsWith('{') ? (JSON.parse(text) as { id: string }).id : text.split('\n')[0]!;
}

test(
  'the streaming execution starts every job with a fresh request ID',
  helperOptions(supported),
  async (t) => {
    const folder = ownedFolder('temrax-request-ids-');
    t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
    const job = { executable: process.execPath, cwd: folder, args: ['-e', ''], env: {}, input: '' };
    const first = await nativeExecution(folder)(job);
    const second = await nativeExecution(folder)(job);
    assert.equal(first.confirmedEnd && second.confirmedEnd, true);
    // Two consecutive starts in one job directory reserved two generations under different IDs: a
    // reused ID would have answered the second start with the first generation's ticket.
    const ids = [first.ticket!, second.ticket!].map(requestIdOf);
    assert.deepEqual([first.ticket!.generation, second.ticket!.generation], [1, 2]);
    assert.notEqual(ids[0], ids[1]);
  },
);

test(
  'the slots start every protected run with a fresh request ID',
  helperOptions(supported),
  async (t) => {
    const calls: { requestId: string | undefined; recorded: string }[] = [];
    // The real supervisor, observed: the request ID each start was given and the ticket it reserved.
    const supervisor: HostSupervisor = {
      async start(jobDirectory, command, requestId) {
        const ticket = await hostSupervisor.start(jobDirectory, command, requestId);
        // The ID the supervisor recorded, read before the slots remove the job directory.
        calls.push({ requestId, recorded: requestIdOf(ticket) });
        return ticket;
      },
      inspect: hostSupervisor.inspect,
      cancel: hostSupervisor.cancel,
      recover: hostSupervisor.recover,
    };
    const api = openSlotsWith(
      { stateRoot: stateRoot(t), settings: settings({ load: 1 }) },
      { identity: realProbe(), supervisor, pollMs: 20 },
    );
    const run = { executable: process.execPath, cwd: process.cwd(), args: ['-e', ''] };
    for (let n = 0; n < 2; n++) {
      const hold = await api.acquire({ request: 'load' }, { label: 'toy' });
      assert.equal((await hold.run(run)).outcome, 'ended');
      await hold.release();
    }
    assert.equal(calls.length, 2);
    // No ID is passed in, so the supervisor draws a fresh one for each start.
    assert.deepEqual(
      calls.map((call) => call.requestId),
      [undefined, undefined],
    );
    const ids = calls.map((call) => call.recorded);
    assert.notEqual(ids[0], ids[1]);
  },
);
