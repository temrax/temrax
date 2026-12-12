// REQ-OBS-002: an emitter never waits for observation and never fails because of it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseObserverEvent } from '@temrax/schema/observer-event';
import { acquireLock, createInbox, inboxFilePattern } from '../src/index.ts';
import { inboxFiles, intervention, observation, settings, world } from './support/world.ts';

test('emit writes one validated file per event in the stream inbox and returns at once', (t) => {
  const root = world(t, { repository: false });
  const observer = observation(root);
  const outcome = observer.emit(intervention());
  assert.deepEqual(outcome, { status: 'written' });
  assert.equal(observer.emit(intervention({ stream: 'evaluation' })).status, 'written');
  const files = inboxFiles(observer.inbox());
  assert.equal(files.length, 1);
  assert.match(files[0]!, inboxFilePattern);
  const text = readFileSync(join(observer.inbox(), files[0]!), 'utf8');
  assert.ok(text.endsWith('\n') && text.indexOf('\n') === text.length - 1);
  assert.equal(parseObserverEvent(text.slice(0, -1)).kind, 'intervention');
  assert.equal(inboxFiles(join(root, '.temrax', 'observation', 'evaluation', 'inbox')).length, 1);
  assert.equal(readFileSync(join(root, '.temrax', 'observation', '.gitignore'), 'utf8'), '*\n');
});

test('emit is synchronous: it returns a plain outcome, not a promise', (t) => {
  const root = world(t, { repository: false });
  const outcome: unknown = observation(root).emit(intervention());
  assert.ok(!(outcome instanceof Promise));
});

test('a refused candidate writes nothing and says why', (t) => {
  const root = world(t, { repository: false });
  const observer = observation(root);
  assert.deepEqual(observer.emit({ ...intervention(), schemaVersion: 3 }), {
    status: 'refused',
    reason: 'unsupported_version',
  });
  assert.deepEqual(observer.emit({ ...intervention(), prompt: 'canary words' }), {
    status: 'refused',
    reason: 'invalid_document',
  });
  assert.deepEqual(inboxFiles(observer.inbox()), []);
});

test('a broken inbox never stops the emitting caller', (t) => {
  const root = world(t, { repository: false });
  // The inbox place is taken by a file.
  mkdirSync(join(root, '.temrax', 'observation', 'operational'), { recursive: true });
  writeFileSync(join(root, '.temrax', 'observation', 'operational', 'inbox'), 'occupied');
  const started = performance.now();
  assert.deepEqual(observation(root).emit(intervention()), { status: 'failed' });
  // A root that does not exist, a relative root and settings that throw.
  assert.deepEqual(
    createInbox({ root: join(root, 'missing'), settings: settings() }).emit(intervention()),
    { status: 'failed' },
  );
  assert.deepEqual(createInbox({ root: 'relative', settings: settings() }).emit(intervention()), {
    status: 'failed',
  });
  const hostile = {
    root,
    get settings(): never {
      throw new Error('canary settings failure');
    },
  };
  assert.deepEqual(createInbox(hostile).emit(intervention()), { status: 'failed' });
  const throwing = {
    get kind(): never {
      throw new Error('canary candidate failure');
    },
  };
  assert.deepEqual(observation(root).emit(throwing), {
    status: 'refused',
    reason: 'invalid_document',
  });
  assert.ok(performance.now() - started < 2000);
});

test('emit does not wait for a collector that holds the lock', (t) => {
  const root = world(t, { repository: false });
  const observer = observation(root);
  assert.equal(observer.emit(intervention()).status, 'written');
  const held = acquireLock(observer.streamFolder(), {
    retired: join(observer.streamFolder(), 'retired-locks'),
  });
  assert.equal(held.status, 'acquired');
  t.after(() => held.status === 'acquired' && held.lease.release());
  const started = performance.now();
  assert.equal(observer.emit(intervention()).status, 'written');
  assert.ok(performance.now() - started < 1000);
  assert.equal(inboxFiles(observer.inbox()).length, 2);
});

test('a link in the namespace fails the emit; nothing is written outside', (t) => {
  const root = world(t, { repository: false });
  const outside = join(root, 'outside');
  mkdirSync(outside);
  try {
    symlinkSync(outside, join(root, '.temrax'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    t.skip('links cannot be created here');
    return;
  }
  assert.deepEqual(observation(root).emit(intervention()), { status: 'failed' });
  assert.deepEqual(inboxFiles(outside), []);
});
