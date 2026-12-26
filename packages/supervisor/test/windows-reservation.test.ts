// Putting a job's reservation in place on Windows while another program holds its new files: the
// rename waits as the publish of a helper version does, and a start that gives up has reserved
// nothing. The rename, the pause and the clock are planted; the keeper and the job are real.
import { freshHelperStore, privateTestFolder } from './support/helper-store.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PUBLISH_PAUSE_MS, variantFolder } from '../src/artifact.ts';
import { HelperFailure } from '../src/helper.ts';
import { inspect, start } from '../src/windows/index.ts';
import type { Ticket } from '../src/windows/index.ts';
import { windowsBuilder } from '../src/windows/provision.ts';
import { plantedHost } from './support/planted-host.ts';

const onWindows = { skip: process.platform !== 'win32' };

function world(t: TestContext) {
  freshHelperStore(t);
  const folder = privateTestFolder('temrax-reservation-');
  t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
  const command = { executable: process.execPath, cwd: folder, args: ['-e', ''] };
  const ended = async (ticket: Ticket) => {
    for (
      const end = Date.now() + 60_000;
      inspect(ticket).state !== 'confirmed-end';
      await delay(50)
    )
      assert.ok(Date.now() < end, `the job is ${inspect(ticket).state}`);
  };
  /** The references of starts that the helper store holds. */
  const references = () => {
    const refs = join(variantFolder(windowsBuilder), 'refs');
    return existsSync(refs) ? readdirSync(refs) : [];
  };
  const generations = () => readdirSync(folder).filter((name) => name.startsWith('generation-'));
  return { folder, command, ended, references, generations };
}

test(
  'a reservation whose rename is refused with EPERM and then EBUSY is put in place on the third try',
  onWindows,
  async (t) => {
    const { folder, command, ended, generations } = world(t);
    const { host, seen } = plantedHost(['EPERM', 'EBUSY']);
    const ticket = await start(folder, command, randomUUID(), host);
    assert.equal(ticket.generation, 1);
    assert.deepEqual(seen, { renames: 3, pauses: [PUBLISH_PAUSE_MS, PUBLISH_PAUSE_MS] });
    assert.equal(PUBLISH_PAUSE_MS, 100);
    await ended(ticket);
    assert.deepEqual(generations(), ['generation-1']);
  },
);

test(
  'a reservation whose rename stays refused reserves nothing and says what holds the files and where',
  onWindows,
  async (t) => {
    const { folder, command, ended, references, generations } = world(t);
    const { host, seen } = plantedHost({ always: 'EACCES' });
    let failure: unknown;
    await start(folder, command, randomUUID(), host).catch((error: unknown) => (failure = error));
    assert.ok(failure instanceof HelperFailure, String(failure));
    const [attempt] = readdirSync(folder).filter((name) => name.startsWith('attempt-'));
    assert.deepEqual(failure.record, {
      outcome: 'helper_start_failed',
      cause: {
        call: 'reserve',
        executable: folder,
        code: null,
        errno: null,
        status: null,
        signal: null,
        detail: `reservation-held: another program, probably a virus scanner, holds the new files in ${join(folder, attempt!)}; start again`,
      },
      evidence: 'not_queried',
      policy: null,
    });
    // Fifty pauses of 100 ms are the five seconds, and no rename follows them.
    assert.deepEqual(seen, { renames: 50, pauses: Array.from({ length: 50 }, () => 100) });
    assert.deepEqual([generations(), references()], [[], []]);
    // Starting again, as the refusal says, reserves the first generation.
    const ticket = await start(folder, command);
    assert.equal(ticket.generation, 1);
    await ended(ticket);
  },
);

test(
  'a reservation another start makes during the wait is the answer: the first start meets its job',
  onWindows,
  async (t) => {
    const { folder, command, ended, generations } = world(t);
    // The other start's job is still at its work when the first start looks again.
    const other = { ...command, args: ['-e', 'setTimeout(() => {}, 3000)'] };
    let reserved: Promise<Ticket> | undefined;
    const { host, seen } = plantedHost({ always: 'EPERM' }, (pause) => {
      if (pause === 1) reserved = start(folder, other);
    });
    // A start reserves before it first waits, so the other reservation stands when the pause ends.
    await assert.rejects(start(folder, command, randomUUID(), host), /^Error: occupied$/u);
    assert.deepEqual(seen, { renames: 1, pauses: [PUBLISH_PAUSE_MS] });
    const ticket = await reserved!;
    assert.equal(ticket.generation, 1);
    await ended(ticket);
    assert.deepEqual(generations(), ['generation-1']);
  },
);

test(
  'a file that appears at the reservation name during the wait refuses the start and stays as it is',
  onWindows,
  async (t) => {
    const { folder, command, references } = world(t);
    // The start has listed the generations already; then something that is no folder takes the name.
    const taken = join(folder, 'generation-1');
    const { host, seen } = plantedHost({ always: 'EPERM' }, (pause) => {
      if (pause === 1) writeFileSync(taken, 'not a reservation');
    });
    await assert.rejects(
      start(folder, command, randomUUID(), host),
      /^Error: invalid-reservation$/u,
    );
    assert.deepEqual(seen, { renames: 1, pauses: [PUBLISH_PAUSE_MS] });
    assert.deepEqual(references(), []);
    assert.equal(readFileSync(taken, 'utf8'), 'not a reservation');
  },
);

test(
  'a reservation refused with another code fails with it at once and leaves no reference',
  onWindows,
  async (t) => {
    const { folder, command, references, generations } = world(t);
    const { host, seen } = plantedHost({ always: 'ENOSPC' });
    await assert.rejects(start(folder, command, randomUUID(), host), { code: 'ENOSPC' });
    assert.deepEqual(seen, { renames: 1, pauses: [] });
    assert.deepEqual([generations(), references()], [[], []]);
  },
);

test(
  'a reservation that was taken and is gone again when the start looks fails with what the system says',
  onWindows,
  async (t) => {
    const { folder, command, references, generations } = world(t);
    // The system says the name is taken, and nothing stands there when the start looks.
    const { host, seen } = plantedHost(['EEXIST']);
    await assert.rejects(start(folder, command, randomUUID(), host), { code: 'ENOENT' });
    assert.deepEqual(seen, { renames: 1, pauses: [] });
    assert.deepEqual([generations(), references()], [[], []]);
  },
);
