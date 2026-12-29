// The collector as the journal's owner (record 0008 decision 2): import once, resume after every
// crash point without loss or a second entry, disclose refused records, never wait.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { test } from 'node:test';
import fs, {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, join } from 'node:path';
import { plantLink } from '../../core/test/support/link-target.ts';
import {
  acquireLock,
  attemptMemory,
  collect,
  DestinationConflict,
  streamLayout,
  journalLines,
  readJournal,
  type JournalDestination,
} from '../src/index.ts';
import { analysisEvents } from '../src/analysis.ts';
import { sha256 } from './support/events.ts';
import { inboxFiles, intervention, observation, usage, world } from './support/world.ts';

const kinds = ['file', 'git-ref'] as const;

async function journalOf(destination: JournalDestination) {
  return readJournal(destination);
}

for (const destination of kinds) {
  test(`${destination}: emitted events reach the journal once; a second run changes nothing`, async (t) => {
    const root = world(t);
    const observer = observation(root, { destination });
    for (let index = 0; index < 3; index++) observer.emit(intervention());
    observer.emit(usage());
    const result = await observer.collect();
    assert.deepEqual(
      {
        status: result.status,
        appended: result.appended,
        refused: result.refused,
        pending: result.pending,
      },
      { status: 'collected', appended: 4, refused: 0, pending: 0 },
    );
    assert.deepEqual(inboxFiles(observer.inbox()), []);
    const again = await observer.collect();
    assert.equal(again.appended, 0);
    const journal = await journalOf(observer.destination);
    assert.deepEqual(
      journal.entries.map((entry) => entry.event.kind),
      ['intervention', 'intervention', 'intervention', 'usage'],
    );
  });

  test(`${destination}: the same event emitted twice, or observed later again, is written once`, async (t) => {
    const root = world(t);
    const observer = observation(root, { destination });
    const event = intervention();
    observer.emit(event);
    observer.emit(event);
    observer.emit({ ...event, observedAt: '2026-01-03T00:00:00Z' });
    const result = await observer.collect();
    assert.equal(result.appended, 1);
    assert.equal(result.duplicates, 2);
    observer.emit({ ...event, observedAt: '2026-01-04T00:00:00Z' });
    assert.equal((await observer.collect()).duplicates, 1);
    assert.equal((await journalOf(observer.destination)).entries.length, 1);
  });

  test(`${destination}: a crash between the append and the removal leaves no second entry`, async (t) => {
    const root = world(t);
    const observer = observation(root, { destination });
    observer.emit(intervention());
    observer.emit(intervention());
    const saved = join(root, 'saved');
    mkdirSync(saved);
    for (const name of inboxFiles(observer.inbox()))
      copyFileSync(join(observer.inbox(), name), join(saved, name));
    await observer.collect();
    // The removal never happened: the files are back.
    for (const name of readdirSync(saved))
      copyFileSync(join(saved, name), join(observer.inbox(), name));
    const resumed = await observer.collect();
    assert.deepEqual([resumed.appended, resumed.duplicates], [0, 2]);
    assert.deepEqual(inboxFiles(observer.inbox()), []);
    assert.equal((await journalOf(observer.destination)).entries.length, 2);
  });

  test(`${destination}: a conflicting event with a known id is refused and disclosed, the first stands`, async (t) => {
    const root = world(t);
    const observer = observation(root, { destination });
    const event = intervention();
    observer.emit(event);
    await observer.collect();
    observer.emit({ ...event, payload: { class: 'stop', count: 1 } });
    const result = await observer.collect();
    assert.deepEqual([result.appended, result.refused], [1, 1]);
    const journal = await journalOf(observer.destination);
    assert.deepEqual(journal.entries[0]!.event.payload, { class: 'clarification', count: 2 });
    assert.deepEqual(journal.entries[1]!.event.payload, {
      dimension: 'source',
      reason: 'invalid_record',
      records: 1,
    });
  });

  test(`${destination}: invalid inbox files are disclosed once as gaps and removed; good neighbours pass`, async (t) => {
    const root = world(t);
    const observer = observation(root, { destination, freeText: false });
    observer.emit(intervention());
    const inbox = observer.inbox();
    const name = (index: number) =>
      `${String(Date.now()).padStart(16, '0')}-1-${String(900000 + index)}-${'ab'.repeat(8)}.json`;
    writeFileSync(join(inbox, name(1)), 'not json\n');
    writeFileSync(
      join(inbox, name(2)),
      `${JSON.stringify({ ...intervention(), prompt: 'canary words' })}\n`,
    );
    writeFileSync(
      join(inbox, name(3)),
      `${JSON.stringify(intervention())}\n${JSON.stringify(intervention())}\n`,
    );
    writeFileSync(
      join(inbox, name(4)),
      `${JSON.stringify(intervention({ stream: 'evaluation' }))}\n`,
    );
    writeFileSync(join(inbox, name(5)), JSON.stringify(intervention()));
    writeFileSync(join(inbox, 'foreign.json'), 'left alone\n');
    const result = await observer.collect();
    assert.deepEqual([result.appended, result.refused], [6, 5]);
    assert.deepEqual(inboxFiles(inbox), ['foreign.json']);
    const journal = await journalOf(observer.destination);
    const gaps = journal.entries.filter((entry) => entry.event.kind === 'gap');
    assert.equal(gaps.length, 5);
    for (const gap of gaps) {
      assert.deepEqual(gap.event.payload, {
        dimension: 'source',
        reason: 'invalid_record',
        records: 1,
      });
      assert.deepEqual(gap.event.source, {
        adapter: 'observer-inbox',
        adapterVersion: 2,
        clientVersion: null,
        formatVersion: null,
      });
    }
    assert.ok(!JSON.stringify(journal.entries).includes('canary words'));
  });

  test(`${destination}: a newer version stays in the inbox and is disclosed once`, async (t) => {
    const root = world(t);
    const observer = observation(root, { destination });
    const inbox = join(observer.inbox());
    observer.emit(intervention());
    const newer = `${String(Date.now()).padStart(16, '0')}-1-000001-${'cd'.repeat(8)}.json`;
    writeFileSync(
      join(inbox, newer),
      `${JSON.stringify({ ...intervention(), schemaVersion: 4, future: 1 })}\n`,
    );
    const first = await observer.collect();
    assert.deepEqual([first.appended, first.pending], [2, 1]);
    const second = await observer.collect();
    assert.deepEqual([second.appended, second.pending], [0, 1]);
    assert.deepEqual(inboxFiles(inbox), [newer]);
    const gaps = (await journalOf(observer.destination)).entries.filter(
      (entry) => entry.event.kind === 'gap',
    );
    assert.deepEqual(
      gaps.map((gap) => gap.event.payload),
      [{ dimension: 'source', reason: 'unknown_format_version', records: 1 }],
    );
  });

  test(`${destination}: the evaluation stream never enters the operational journal`, async (t) => {
    const root = world(t);
    const operational = observation(root, { destination });
    const evaluation = observation(root, { destination }, 'evaluation');
    operational.emit(intervention());
    evaluation.emit(intervention({ stream: 'evaluation' }));
    await operational.collect();
    await evaluation.collect();
    assert.deepEqual(
      (await journalOf(operational.destination)).entries.map((entry) => entry.event.stream),
      ['operational'],
    );
    assert.deepEqual(
      (await journalOf(evaluation.destination)).entries.map((entry) => entry.event.stream),
      ['evaluation'],
    );
  });
}

for (const destination of kinds)
  test(`${destination}: appends that never got published keep the inbox; the next run writes each event once`, async (t) => {
    const root = world(t);
    const observer = observation(root, { destination });
    observer.emit(intervention());
    observer.emit(intervention());
    const appendAll = observer.destination.appendAll.bind(observer.destination);
    observer.destination.appendAll = async () => {
      throw new DestinationConflict();
    };
    const lost = await observer.collect();
    assert.equal(lost.status, 'conflict');
    assert.equal(inboxFiles(observer.inbox()).length, 2);
    observer.destination.appendAll = appendAll;
    const resumed = await observer.collect();
    assert.deepEqual([resumed.status, resumed.appended], ['collected', 2]);
    assert.equal((await readJournal(observer.destination)).entries.length, 2);
  });

test('file: a broken journal stops appends and keeps the inbox', async (t) => {
  const root = world(t, { repository: false });
  const observer = observation(root);
  observer.emit(intervention());
  observer.emit(intervention());
  await observer.collect();
  const file = join(observer.streamFolder(), 'journal', '0000000000000000.jsonl');
  const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
  writeFileSync(file, `${[lines[1], lines[0]].join('\n')}\n`);
  observer.emit(intervention());
  const result = await observer.collect();
  assert.equal(result.status, 'journal_broken');
  assert.equal(inboxFiles(observer.inbox()).length, 1);
  assert.equal(readFileSync(file, 'utf8'), `${[lines[1], lines[0]].join('\n')}\n`);
  assert.deepEqual(readdirSync(join(observer.streamFolder(), 'journal')), [
    '0000000000000000.jsonl',
  ]);
});

test('a slow observation drops a landed attempt without losing a refusal saved by another process', async (t) => {
  const root = world(t, { repository: false });
  const observer = observation(root);
  const layout = streamLayout(root, observer.settings, observer.stream);
  const memory = attemptMemory(layout);
  const at = '2030-01-01T00:00:00Z';
  const landed = { pullRequest: 1, head: 'a'.repeat(40), at };
  const open = { pullRequest: 2, head: 'b'.repeat(40), at };
  const fresh = { pullRequest: 3, head: 'c'.repeat(40), at };
  const retry = { ...landed, at: '2030-01-01T00:01:00Z' };
  memory.keep([landed, open]);
  const seen = memory.read();
  // Finish another process between this one's snapshot and collection, without relying on delays.
  const writer = `
    const { attemptMemory, collect, openDestination } = await import(process.argv[1]);
    const { layout, settings, fresh, retry } = JSON.parse(process.argv[2]);
    const seen = attemptMemory(layout).read();
    const result = await collect({
      root: layout.root, stream: layout.stream, settings,
      destination: openDestination(layout, settings.destination),
      attempts: { seen, open: [...seen, fresh, retry] },
    });
    if (result.status !== 'collected') throw Error(result.status);
  `;
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      writer,
      import.meta.resolve('@temrax/observer'),
      JSON.stringify({ layout, settings: observer.settings, fresh, retry }),
    ],
    { windowsHide: true },
  );
  assert.deepEqual(memory.read(), [landed, open, fresh, retry]);
  const remaining = seen.filter((item) => item.pullRequest !== 1);
  const update = { ...observer, attempts: { seen, open: remaining } };
  const held = acquireLock(observer.streamFolder(), {
    retired: join(observer.streamFolder(), 'retired-locks'),
  });
  assert.equal(held.status, 'acquired');
  try {
    assert.equal((await collect(update)).status, 'busy');
    assert.deepEqual(memory.read(), [landed, open, fresh, retry]);
  } finally {
    held.lease.release();
  }
  const result = await collect(update);
  assert.equal(result.status, 'collected');
  assert.deepEqual(memory.read(), [open, fresh]);
  // A second stale reader must not bring back the landed attempt either.
  assert.equal(
    (await collect({ ...observer, attempts: { seen, open: [...seen, retry] } })).status,
    'collected',
  );
  assert.deepEqual(memory.read(), [open, fresh]);
});

test('a live collector makes another one busy at once; a dead owner is retired', async (t) => {
  const root = world(t, { repository: false });
  const observer = observation(root);
  observer.emit(intervention());
  await observer.collect();
  const held = acquireLock(observer.streamFolder(), {
    retired: join(observer.streamFolder(), 'retired-locks'),
  });
  assert.equal(held.status, 'acquired');
  const timers = t.mock.method(globalThis, 'setTimeout');
  try {
    assert.equal((await observer.collect()).status, 'busy');
    assert.equal(timers.mock.callCount(), 0);
  } finally {
    timers.mock.restore();
  }
  if (held.status === 'acquired') held.lease.release();
  // A lock left by a process that is gone.
  const lock = join(observer.streamFolder(), 'collector.lock');
  mkdirSync(lock);
  writeFileSync(
    join(lock, 'owner.json'),
    JSON.stringify({ pid: 2147483646, startedAt: new Date().toISOString(), token: 'f'.repeat(32) }),
  );
  observer.emit(intervention());
  const recovered = await observer.collect();
  assert.deepEqual(
    [recovered.status, recovered.recovered, recovered.appended],
    ['collected', true, 1],
  );
  assert.deepEqual(readdirSync(join(observer.streamFolder(), 'retired-locks')), ['f'.repeat(32)]);
});

test('a link at the retired-locks folder fails the run; no lock leaves the namespace', async (t) => {
  const root = world(t, { repository: false });
  const observer = observation(root);
  observer.emit(intervention());
  await observer.collect();
  const outside = join(root, 'outside');
  mkdirSync(outside);
  rmSync(join(observer.streamFolder(), 'retired-locks'), { recursive: true, force: true });
  try {
    symlinkSync(
      outside,
      join(observer.streamFolder(), 'retired-locks'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
  } catch {
    t.skip('links cannot be created here');
    return;
  }
  const lock = join(observer.streamFolder(), 'collector.lock');
  mkdirSync(lock);
  const owner = { pid: 2147483646, startedAt: new Date().toISOString(), token: 'd'.repeat(32) };
  writeFileSync(join(lock, 'owner.json'), JSON.stringify(owner));
  observer.emit(intervention());
  assert.equal((await observer.collect()).status, 'failed');
  assert.deepEqual(readdirSync(outside), []);
  assert.ok(existsSync(join(lock, 'owner.json')));
  assert.equal(inboxFiles(observer.inbox()).length, 1);
});

test('an unreadable lock is never taken for stale', async (t) => {
  const root = world(t, { repository: false });
  const observer = observation(root);
  observer.emit(intervention());
  await observer.collect();
  // A lock folder whose owner cannot be read (an empty folder is free on POSIX, where a rename
  // replaces it).
  const lock = join(observer.streamFolder(), 'collector.lock');
  mkdirSync(lock);
  writeFileSync(join(lock, 'owner.json'), 'not an owner');
  assert.equal((await observer.collect()).status, 'lock_unreadable');
});

test('two processes racing acquireLock and release never see unreadable or strand collector.lock', async (t) => {
  const root = world(t, { repository: false });
  const observer = observation(root);
  observer.emit(intervention());
  await observer.collect();
  const folder = observer.streamFolder();
  const retired = join(folder, 'retired-locks');
  const script = `
    const { acquireLock } = await import(process.argv[1]);
    const { folder, retired } = JSON.parse(process.argv[2]);
    let acquired = 0;
    let busy = 0;
    for (let i = 0; i < 25; i++) {
      const outcome = acquireLock(folder, { retired });
      if (outcome.status === 'acquired') {
        acquired++;
        outcome.lease.guard();
        outcome.lease.release();
      } else if (outcome.status === 'busy') {
        busy++;
      } else {
        throw new Error('unexpected lock status: ' + outcome.status);
      }
    }
    process.stdout.write(JSON.stringify({ acquired, busy }) + '\\n');
  `;
  const runWorker = () =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          script,
          import.meta.resolve('@temrax/observer'),
          JSON.stringify({ folder, retired }),
        ],
        { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
  const [first, second] = await Promise.all([runWorker(), runWorker()]);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(second.code, 0, second.stderr);
  const firstCounts = JSON.parse(first.stdout.trim()) as { acquired: number; busy: number };
  const secondCounts = JSON.parse(second.stdout.trim()) as { acquired: number; busy: number };
  assert.equal(firstCounts.acquired + firstCounts.busy, 25);
  assert.equal(secondCounts.acquired + secondCounts.busy, 25);
  assert.equal(existsSync(join(folder, 'collector.lock')), false);
  const leftovers = readdirSync(folder).filter((name) => name.startsWith('.collector-'));
  assert.deepEqual(leftovers, []);
  const fresh = acquireLock(folder, { retired });
  assert.equal(fresh.status, 'acquired');
  fresh.lease.guard();
  fresh.lease.release();
  assert.equal(existsSync(join(folder, 'collector.lock')), false);
  assert.deepEqual(
    readdirSync(folder).filter((name) => name.startsWith('.collector-')),
    [],
  );
});

test('lock handoff serializes release and stale retirement so a fresh live successor is never lost', (t) => {
  const pauseAt = (
    matches: (from: string, to: string) => boolean,
    onPause: () => void,
  ): (() => boolean) => {
    const original = fs.renameSync;
    let paused = false;
    t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
      if (!paused && matches(String(from), String(to))) {
        paused = true;
        onPause();
      }
      return original(from, to);
    });
    syncBuiltinESMExports();
    return () => paused;
  };
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  // Direction 1: releasing collector pauses right before moving collector.lock off the live path.
  // A contender arriving mid-release gets busy instead of retiring and installing a successor that
  // the resuming release would delete.
  {
    const folder = world(t, { repository: false });
    const retired = join(folder, 'retired-locks');
    mkdirSync(retired);
    const take = (ms: number) =>
      acquireLock(folder, { retired, now: new Date(1_893_456_000_000 + ms) });
    const first = take(0);
    assert.equal(first.status, 'acquired');
    let contender: ReturnType<typeof acquireLock> | undefined;
    const hit = pauseAt(
      (from, to) =>
        from === join(folder, 'collector.lock') && basename(to).startsWith('.collector-release-'),
      () => {
        contender = take(600_001);
      },
    );
    first.lease.release();
    t.mock.restoreAll();
    syncBuiltinESMExports();
    assert.equal(hit(), true);
    assert.equal(contender?.status, 'busy');
    const next = take(600_002);
    assert.equal(next.status, 'acquired');
    next.lease.guard();
    next.lease.release();
    assert.deepEqual(
      readdirSync(folder).filter((name) => name.startsWith('.collector-')),
      [],
    );
  }

  // Direction 2: contender retiring an expired lock pauses right before renaming to retired-locks.
  // Neither the old owner's release nor a fresh acquirer can replace collector.lock during the
  // handoff, so no fresh live successor can ever be moved under the old token.
  {
    const folder = world(t, { repository: false });
    const retired = join(folder, 'retired-locks');
    mkdirSync(retired);
    const take = (ms: number) =>
      acquireLock(folder, { retired, now: new Date(1_893_456_000_000 + ms) });
    const first = take(0);
    assert.equal(first.status, 'acquired');
    let interloper: ReturnType<typeof acquireLock> | undefined;
    const hit = pauseAt(
      (from, to) => from === join(folder, 'collector.lock') && to.startsWith(retired),
      () => {
        first.lease.release();
        interloper = take(600_001);
      },
    );
    const second = take(600_001);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    assert.equal(hit(), true);
    assert.equal(interloper?.status, 'busy');
    assert.equal(second.status, 'acquired');
    second.lease.guard();
    second.lease.release();
    assert.deepEqual(
      readdirSync(folder).filter((name) => name.startsWith('.collector-')),
      [],
    );
  }

  // Direction 3: retiring a dead handoff guard keeps its token tombstone in place permanently
  // (like retired-locks) so a delayed second contender cannot move a new live guard onto the same
  // token path even if the dead guard's mtime was minutes old.
  {
    const folder = world(t, { repository: false });
    const retired = join(folder, 'retired-locks');
    mkdirSync(retired);
    const take = (ms: number) =>
      acquireLock(folder, { retired, now: new Date(1_893_456_000_000 + ms) });
    const first = take(0);
    assert.equal(first.status, 'acquired');
    const handoff = join(folder, '.collector-handoff');
    const token = 'a'.repeat(32);
    const oldTime = new Date(Date.now() - 120_000);
    mkdirSync(handoff);
    writeFileSync(
      join(handoff, 'owner.json'),
      JSON.stringify({ pid: 2147483646, startedAt: oldTime.toISOString(), token }),
      { flag: 'wx' },
    );
    fs.utimesSync(handoff, oldTime, oldTime);
    first.lease.release();
    const tombstone = join(folder, `.collector-handoff-dead-${token}`);
    assert.equal(existsSync(tombstone), true);
    assert.equal(existsSync(handoff), false);
    const next = take(600_001);
    assert.equal(next.status, 'acquired');
    next.lease.guard();
    next.lease.release();
    assert.equal(existsSync(tombstone), true);
  }
});

test('a lease taken over by another collector writes nothing', async (t) => {
  const root = world(t, { repository: false });
  const observer = observation(root);
  observer.emit(intervention());
  // A collector whose lock expired while it worked: the guard before the append notices.
  const resume = observer.destination.resume.bind(observer.destination);
  observer.destination.resume = async () => {
    const result = await resume();
    const lock = join(observer.streamFolder(), 'collector.lock');
    renameSync(lock, join(observer.streamFolder(), 'taken'));
    mkdirSync(lock);
    const owner = { pid: process.pid, startedAt: new Date().toISOString(), token: 'e'.repeat(32) };
    writeFileSync(join(lock, 'owner.json'), JSON.stringify(owner));
    return result;
  };
  const result = await observer.collect();
  assert.equal(result.status, 'lock_lost');
  assert.equal(inboxFiles(observer.inbox()).length, 1);
  assert.equal((await readJournal(observer.destination)).entries.length, 0);
});

test('git-ref: two collectors racing on one ref lose no record', async (t) => {
  const root = world(t);
  const first = observation(root, { destination: 'git-ref' });
  const second = observation(root, { destination: 'git-ref' });
  first.emit(intervention());
  // The second collector moves the ref between the first one's read and its append.
  const appendAll = first.destination.appendAll.bind(first.destination);
  let raced = false;
  first.destination.appendAll = async (lines) => {
    if (!raced) {
      raced = true;
      await readJournal(second.destination);
      await second.destination.appendAll(
        journalLines(
          null,
          [JSON.parse(JSON.stringify(intervention()))],
          '2026-01-02T03:05:00Z',
          false,
        ).lines,
      );
    }
    return appendAll(lines);
  };
  const result = await first.collect();
  assert.equal(result.status, 'collected');
  const journal = await readJournal(first.destination);
  assert.deepEqual(
    journal.entries.map((entry) => entry.sequence),
    [0, 1],
  );
  assert.equal(journal.outOfChain, 0);
});

test('a gap in a session file retires when a reader names it, and its neighbour stays', async (t) => {
  const observer = observation(world(t));
  const messageGap = (message: string) => ({
    ...{ schemaVersion: 2, kind: 'gap', stream: 'operational', occurredAt: null },
    ...{ eventId: sha256(`gap-${message}`), observedAt: '2026-01-03T00:00:00Z' },
    source: {
      ...{ adapter: 'claude-transcript', adapterVersion: 1 },
      ...{ formatVersion: 'structure-1', clientVersion: null },
    },
    context: { session: 'a'.repeat(64) },
    payload: { dimension: 'usage', reason: 'invalid_record', records: 1 },
  });
  for (const message of ['advised', 'other'])
    assert.equal(observer.emit(messageGap(message)).status, 'written');
  await observer.collect();
  const gaps = async () => {
    const { entries } = await journalOf(observer.destination);
    const lines = entries.map((entry) => JSON.stringify(entry));
    return [entries.length, ...analysisEvents(lines).events.map((event) => event.eventId)];
  };
  const both = [sha256('gap-advised'), sha256('gap-other')];
  assert.deepEqual((await gaps()).sort(), [2, ...both].sort());

  const readable = new Set([both[0]!, sha256('gap-of-nothing-here')]);
  assert.equal((await observer.collect({ readable })).appended, 1);
  assert.deepEqual(await gaps(), [3, both[1]]);
  assert.equal((await observer.collect({ readable })).appended, 0);
});

test('two inbox links beside a valid event produce exactly two gaps on the first collection', async (t) => {
  const observer = observation(world(t, { repository: false }));
  for (let index = 0; index < 3; index++) observer.emit(intervention());
  const inbox = observer.inbox();
  const files = inboxFiles(inbox);
  assert.equal(files.length, 3);
  for (const [index, kind] of (['populated', 'missing'] as const).entries()) {
    const entry = join(inbox, files[index]!);
    rmSync(entry);
    plantLink(t, kind, entry);
  }
  const first = await observer.collect();
  assert.deepEqual([first.status, first.appended, first.refused], ['collected', 3, 2]);
  assert.deepEqual(inboxFiles(inbox), []);
  const again = await observer.collect();
  assert.deepEqual([again.status, again.appended, again.refused], ['collected', 0, 0]);
  const { entries } = await journalOf(observer.destination);
  assert.deepEqual(entries.map(({ event }) => event.kind).sort(), ['gap', 'gap', 'intervention']);
  for (const { event } of entries) {
    if (event.kind === 'gap')
      assert.deepEqual(event.payload, {
        dimension: 'source',
        reason: 'invalid_record',
        records: 1,
      });
  }
});

for (const kind of ['missing', 'populated'] as const) {
  test(`an inbox link to a ${kind} directory is disclosed once`, async (t) => {
    const observer = observation(world(t, { repository: false }));
    observer.emit(intervention());
    const inbox = observer.inbox();
    const [name] = inboxFiles(inbox);
    assert.ok(name);
    const entry = join(inbox, name);
    rmSync(entry);
    plantLink(t, kind, entry);
    observer.emit(intervention());
    const folder = inboxFiles(inbox).find((file) => file !== name);
    assert.ok(folder);
    rmSync(join(inbox, folder));
    mkdirSync(join(inbox, folder));
    const first = await observer.collect();
    assert.deepEqual([first.status, first.appended, first.refused], ['collected', 1, 1]);
    assert.deepEqual(inboxFiles(inbox), [folder]);
    const again = await observer.collect();
    assert.deepEqual([again.status, again.appended, again.refused], ['collected', 0, 0]);
    const journal = await journalOf(observer.destination);
    const gaps = journal.entries.filter((entry) => entry.event.kind === 'gap');
    assert.equal(gaps.length, 1);
    for (const gap of gaps)
      assert.deepEqual(gap.event.payload, {
        dimension: 'source',
        reason: 'invalid_record',
        records: 1,
      });
  });
}
