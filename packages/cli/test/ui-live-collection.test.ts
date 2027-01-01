// Closing a page can race a collection. Use real segments, an isolated inbox and invented records.
import assert from 'node:assert/strict';
import fs, { copyFileSync, existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { acquireLock, collect, readJournal } from '@temrax/observer';
import { intervention, observation, world } from '../../observer/test/support/world.ts';
import { coversCurrentInput, positionOf, stopRequested, writer } from '../src/ui/live-inputs.ts';

test('the final read covers our own append, but a concurrent inbox entry and later append stay visible', async (t) => {
  const root = world(t, { repository: false });
  const stream = observation(root, { destination: 'file' });
  const store = { folder: stream.streamFolder(), git: null, ref: null };
  const first = intervention();
  const next = intervention();
  stream.emit(first);
  assert.equal((await stream.collect()).appended, 1);
  const covered = positionOf(store);
  assert.notEqual(covered, null);
  assert.equal((await readJournal(stream.destination)).entries.length, 1);
  assert.equal(positionOf(store), covered);
  stream.emit(next);
  assert.equal(positionOf(store), null);
  assert.equal((await stream.collect()).appended, 1);
  const latest = positionOf(store);
  assert.notEqual(latest, null);
  assert.notEqual(latest, covered);
  assert.deepEqual(
    (await readJournal(stream.destination)).entries.map((entry) => entry.event.eventId),
    [first.eventId, next.eventId],
  );
});

test('restoring a different journal with the same segment count invalidates the read', async (t) => {
  const root = world(t, { repository: false });
  const stream = observation(root, { destination: 'file' });
  const backup = observation(world(t, { repository: false }), { destination: 'file' });
  for (const source of [stream, backup]) {
    source.emit(intervention());
    assert.equal((await source.collect()).appended, 1);
  }
  const store = { folder: stream.streamFolder(), git: null, ref: null };
  const read = { ...store, position: positionOf(store) };
  const tip = join('journal', '0000000000000000.jsonl');
  assert.equal(coversCurrentInput(read), true);
  copyFileSync(join(backup.streamFolder(), tip), join(store.folder, tip));
  assert.equal(coversCurrentInput(read), false);
});

test('a Git journal compares the object id even when the file metadata stays equal', (t) => {
  const repository = world(t, { repository: false });
  const store = {
    git: join(repository, '.git'),
    folder: repository,
    ref: 'refs/temrax/toy/journal',
  };
  mkdirSync(join(repository, 'inbox'));
  mkdirSync(join(repository, '.git', 'refs', 'temrax', 'toy'), { recursive: true });
  const path = join(repository, '.git', store.ref);
  writeFileSync(path, 'a'.repeat(40) + '\n');
  const read = { ...store, position: positionOf(store) };
  const stat = fs.lstatSync;
  const original = stat(path, { bigint: true });
  t.mock.method(fs, 'lstatSync', (file: fs.PathLike, options: fs.StatOptions) =>
    file === path ? original : stat(file, options),
  );
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  assert.equal(coversCurrentInput(read), true);
  writeFileSync(path, 'b'.repeat(40) + '\n');
  assert.equal(coversCurrentInput(read), false);
});

test('a switch to reftable invalidates even an empty files journal', (t) => {
  const repository = world(t, { repository: false });
  const git = join(repository, '.git');
  const store = { repository, git, folder: repository, ref: 'refs/temrax/toy/journal' };
  mkdirSync(join(repository, 'inbox'));
  mkdirSync(git);
  const read = { ...store, position: positionOf(store) };
  assert.equal(read.position, 'empty');
  mkdirSync(join(git, 'reftable'));
  assert.equal(positionOf(store), null);
  assert.equal(coversCurrentInput(read), false);
});

test('packing an unchanged journal tip keeps the read current until its object id changes', (t) => {
  const repository = world(t, { repository: false });
  const store = {
    git: join(repository, '.git'),
    folder: repository,
    ref: 'refs/temrax/toy/journal',
  };
  mkdirSync(join(repository, 'inbox'));
  mkdirSync(join(repository, '.git', 'refs', 'temrax', 'toy'), { recursive: true });
  const path = join(repository, '.git', store.ref);
  const packed = join(repository, '.git', 'packed-refs');
  writeFileSync(path, 'a'.repeat(40) + '\n');
  const read = { ...store, position: positionOf(store) };
  writeFileSync(packed, 'a'.repeat(40) + ' ' + store.ref + '\n');
  renameSync(path, path + '.old');
  assert.equal(coversCurrentInput(read), true);
  writeFileSync(packed, 'b'.repeat(40) + ' ' + store.ref + '\n');
  assert.equal(coversCurrentInput(read), false);
});

test('a second collector empties the inbox between reading the old journal and attaching the watcher', async (t) => {
  const root = world(t, { repository: false });
  const reader = observation(root, { destination: 'file' });
  const other = observation(root, { destination: 'file' });
  reader.emit(intervention());
  assert.equal((await reader.collect()).appended, 1);
  const store = { folder: reader.streamFolder(), git: null, ref: null };
  other.emit(intervention());
  const before = { ...store, position: positionOf(store) };
  assert.equal(before.position, null);
  assert.equal((await readJournal(reader.destination)).entries.length, 1);
  assert.equal((await other.collect()).appended, 1);
  assert.equal(coversCurrentInput(before), false);
  const again = { ...store, position: positionOf(store) };
  assert.equal((await readJournal(reader.destination)).entries.length, 2);
  assert.equal(coversCurrentInput(again), true);
});

test('stop during an append waits for the lock, keeps a complete journal and permits another reader immediately', async (t) => {
  const root = world(t, { repository: false });
  const stream = observation(root, { destination: 'file' });
  const { destination, settings } = stream;
  const folder = stream.streamFolder();
  const lock = join(folder, 'collector.lock');
  const retired = join(folder, 'retired-locks');
  const flag = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  let released = false;
  const control = writer(flag, () => {
    assert.equal(existsSync(lock), false);
    released = true;
  });
  const first = intervention();
  const second = intervention();
  stream.emit(first);
  const append = destination.appendAll.bind(destination);
  destination.appendAll = async (lines) => {
    assert.equal(existsSync(lock), true);
    assert.equal(stopRequested(flag), true);
    assert.equal(released, false);
    await append(lines);
    stream.emit(second);
  };
  control.enter();
  try {
    await assert.rejects(
      collect({ root, settings, stream: stream.stream, destination, working: control.working }),
      /Page closed/u,
    );
  } finally {
    control.leave();
  }
  assert.equal(released, true);
  assert.throws(control.enter, /Page closed/u);
  const next = acquireLock(folder, { retired });
  assert.equal(next.status, 'acquired');
  assert.equal(next.lease.recovered, null);
  next.lease.release();
  const again = observation(root, { destination: 'file' });
  assert.equal((await again.collect()).status, 'collected');
  const journal = await readJournal(again.destination);
  assert.deepEqual([journal.invalid, journal.outOfChain], [0, 0]);
  assert.deepEqual(
    journal.entries.map((entry) => entry.event.eventId),
    [first.eventId, second.eventId],
  );
  assert.equal(existsSync(lock), false);
});

test('a close before acquisition prevents a later writer from entering', () => {
  const flag = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const control = writer(flag, () => assert.fail('No writer started'));
  assert.equal(stopRequested(flag), false);
  assert.throws(control.enter, /Page closed/u);
});
