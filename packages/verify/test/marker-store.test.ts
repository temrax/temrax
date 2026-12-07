// The marker store as a Git ref (REQ-VCS-007): read, compare-and-set, concurrent writers, and the
// marker ref read exactly (claim 8). Markers, refs and hosts are invented.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Marker } from '@temrax/schema/verify';
import { canonicalText, gitMarkerStore, type GitMarkerStoreInput } from '../src/index.ts';
import { toyFiles, toyRepository } from './support/world.ts';

const ref = 'refs/temrax/marker';
const host = '1'.repeat(64);

export function markerOf(overrides: Partial<Marker> = {}): string {
  return canonicalText({
    schemaVersion: 1,
    kind: 'marker',
    revision: 1,
    lastGreen: null,
    running: null,
    updatedAt: '2026-12-04T10:00:00Z',
    ...overrides,
  });
}

function repository(context: TestContext) {
  const toy = toyRepository(context, toyFiles());
  const store: GitMarkerStoreInput = { repository: toy.repository, git: toy.git, ref };
  return { toy, store, markers: gitMarkerStore(store) };
}

test('read is null before the first write; compare-and-set writes only on the expected marker', async (t) => {
  const { toy, markers } = repository(t);
  assert.equal(markers.kind, 'git-ref');
  assert.equal(await markers.read(), null);
  const first = markerOf();
  const second = markerOf({ revision: 2, lastGreen: toy.run('rev-parse', 'HEAD') });
  // Absent is expected as null; any other expectation fails without writing.
  assert.equal(await markers.compareAndSet(second, first), false);
  assert.equal(await markers.read(), null);
  assert.equal(await markers.compareAndSet(null, first), true);
  assert.equal(await markers.read(), first);
  assert.equal(await markers.compareAndSet(null, second), false);
  assert.equal(await markers.read(), first);
  assert.equal(await markers.compareAndSet(first, second), true);
  assert.equal(await markers.read(), second);
  // Every write is a commit on the previous tip: the history stays reachable.
  assert.equal(toy.run('rev-list', '--count', ref), '2');
});

test('of concurrent writers on the same marker exactly one writes', async (t) => {
  const { toy, store, markers } = repository(t);
  const start = markerOf();
  assert.equal(await markers.compareAndSet(null, start), true);
  const head = toy.run('rev-parse', 'HEAD');
  const candidates = Array.from({ length: 6 }, (_, index) =>
    markerOf({
      revision: 2,
      running: {
        run: index.toString(16).padStart(32, '0'),
        candidate: head,
        since: '2026-12-04T10:00:01Z',
        holder: { pid: 100 + index, created: '1' + '0'.repeat(17) },
        host,
      },
    }),
  );
  // Each writer through a store of its own, as separate processes would be.
  const answers = await Promise.all(
    candidates.map((next) => gitMarkerStore({ ...store }).compareAndSet(start, next)),
  );
  assert.equal(answers.filter(Boolean).length, 1);
  assert.equal(await markers.read(), candidates[answers.indexOf(true)]);
  // Concurrent first writes on an absent marker: exactly one as well.
  const other = repository(t);
  const firsts = await Promise.all(
    candidates.map((next) => gitMarkerStore({ ...other.store }).compareAndSet(null, next)),
  );
  assert.equal(firsts.filter(Boolean).length, 1);
});

test('a marker to write or expect that is no canonical marker record is refused', async (t) => {
  const { markers } = repository(t);
  for (const text of [
    '{}',
    markerOf().replace('"revision":1', '"revision":1.5'),
    JSON.stringify(JSON.parse(markerOf()), null, 1),
    markerOf().replace('"kind":"marker"', '"kind":"green-record"'),
  ]) {
    await assert.rejects(markers.compareAndSet(null, text), { code: 'invalid_marker' });
    await assert.rejects(markers.compareAndSet(text, markerOf()), { code: 'invalid_marker' });
  }
  assert.equal(await markers.read(), null);
});

const hashObject = (toy: ReturnType<typeof repository>['toy'], text: string) =>
  toy.feed(text, 'hash-object', '-w', '--stdin');

/** Writes `ref` to a commit whose tree is built from `entries` (`mode type object\tname`). */
function forge(toy: ReturnType<typeof repository>['toy'], entries: readonly string[]) {
  const tree = toy.feed(entries.map((entry) => entry + '\n').join(''), 'mktree');
  const commit = toy.run('commit-tree', tree, '-m', 'forged');
  toy.run('update-ref', ref, commit);
}

test('the marker ref is read exactly: anything but one canonical marker blob is broken (claim 8)', async (t) => {
  const cases: [string, (toy: ReturnType<typeof repository>['toy']) => void][] = [
    ['a ref to a blob', (toy) => toy.run('update-ref', ref, hashObject(toy, markerOf()))],
    ['a ref to a tree', (toy) => toy.run('update-ref', ref, toy.feed('', 'mktree'))],
    ['a symbolic ref', (toy) => toy.run('symbolic-ref', ref, 'refs/heads/missing')],
    [
      'a symbolic ref to a ref whose object is missing',
      (toy) => {
        mkdirSync(join(toy.repository, '.git', 'refs', 'toy'), { recursive: true });
        writeFileSync(join(toy.repository, '.git', 'refs', 'toy', 'lost'), '1'.repeat(40) + '\n');
        toy.run('symbolic-ref', ref, 'refs/toy/lost');
      },
    ],
    [
      'two entries',
      (toy) => {
        const blob = hashObject(toy, markerOf());
        forge(toy, [`100644 blob ${blob}\tmarker`, `100644 blob ${blob}\tother`]);
      },
    ],
    ['another name', (toy) => forge(toy, [`100644 blob ${hashObject(toy, markerOf())}\tmarkers`])],
    [
      'an executable entry',
      (toy) => forge(toy, [`100755 blob ${hashObject(toy, markerOf())}\tmarker`]),
    ],
    ['an empty tree', (toy) => forge(toy, [])],
    [
      'bytes that are not canonical',
      (toy) => forge(toy, [`100644 blob ${hashObject(toy, markerOf() + '\n')}\tmarker`]),
    ],
    [
      'another record kind',
      (toy) =>
        forge(toy, [
          `100644 blob ${hashObject(toy, markerOf().replace('"kind":"marker"', '"kind":"step"'))}\tmarker`,
        ]),
    ],
    [
      'a byte-order mark',
      (toy) => forge(toy, [`100644 blob ${hashObject(toy, '﻿' + markerOf())}\tmarker`]),
    ],
    [
      'an unknown version',
      (toy) =>
        forge(toy, [
          `100644 blob ${hashObject(toy, markerOf().replace('"schemaVersion":1', '"schemaVersion":2'))}\tmarker`,
        ]),
    ],
  ];
  for (const [name, setUp] of cases) {
    const { toy, markers } = repository(t);
    setUp(toy);
    await assert.rejects(markers.read(), { code: 'marker_store_broken' }, name);
    await assert.rejects(
      markers.compareAndSet(null, markerOf()),
      { code: 'marker_store_broken' },
      name,
    );
  }
  // The twin: the same layout with one canonical marker blob reads.
  const { toy, markers } = repository(t);
  forge(toy, [`100644 blob ${hashObject(toy, markerOf())}\tmarker`]);
  assert.equal(await markers.read(), markerOf());
  // A ref name Git refuses, or outside refs/, is broken before anything is read.
  for (const bad of ['refs/temrax/../x', 'temrax/marker', 'refs/temrax/marker.lock']) {
    const store = gitMarkerStore({ repository: toy.repository, git: toy.git, ref: bad });
    await assert.rejects(store.read(), { code: 'marker_store_broken' }, bad);
  }
});

test('a loose marker ref Git cannot read is broken, never an absent marker', async (t) => {
  const { toy, markers } = repository(t);
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { dirname, join } = await import('node:path');
  const file = join(toy.repository, '.git', ...ref.split('/'));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, 'not an object id\n');
  await assert.rejects(markers.read(), { code: 'marker_store_broken' });
  await assert.rejects(markers.compareAndSet(null, markerOf()), { code: 'marker_store_broken' });
  // The twin: without the file the marker is absent.
  const { rmSync } = await import('node:fs');
  rmSync(file);
  assert.equal(await markers.read(), null);
});

test('anything at the marker ref path that Git does not list is broken: a folder, a link', async (t) => {
  const { toy, markers } = repository(t);
  const { mkdirSync, rmSync, symlinkSync, unlinkSync } = await import('node:fs');
  const { dirname, join } = await import('node:path');
  const file = join(toy.repository, '.git', ...ref.split('/'));
  mkdirSync(file, { recursive: true });
  await assert.rejects(markers.read(), { code: 'marker_store_broken' });
  rmSync(file, { recursive: true });
  // A link to a target that does not exist; where the platform refuses links, the folder case
  // above stands for it.
  mkdirSync(dirname(file), { recursive: true });
  let linked = true;
  try {
    symlinkSync(join(toy.repository, 'no-such-target'), file, 'file');
  } catch {
    linked = false;
  }
  if (linked) {
    await assert.rejects(markers.read(), { code: 'marker_store_broken' });
    await assert.rejects(markers.compareAndSet(null, markerOf()), { code: 'marker_store_broken' });
    // The link itself goes (rmSync leaves a dangling link in place on some Node versions).
    unlinkSync(file);
  }
  assert.equal(await markers.read(), null);
});

test('a ref another writer moves into place between listing and path check is read, never broken', async (t) => {
  const { toy, store } = repository(t);
  const winner = markerOf({ lastGreen: toy.run('rev-parse', 'HEAD') });
  // The interleaving forced: right after the first listing names no ref, another writer's
  // update-ref moves the first marker into place.
  let calls = 0;
  const racing = gitMarkerStore({
    ...store,
    afterListing: async () => {
      calls += 1;
      if (calls === 1) assert.equal(await gitMarkerStore(store).compareAndSet(null, winner), true);
    },
  });
  assert.equal(await racing.read(), winner);
  assert.equal(calls, 1);
  // The same interleaving inside a compare-and-set: a lost race, never a broken store.
  const other = repository(t);
  let first = true;
  const late = gitMarkerStore({
    ...other.store,
    afterListing: async () => {
      if (!first) return;
      first = false;
      assert.equal(await gitMarkerStore(other.store).compareAndSet(null, winner), true);
    },
  });
  assert.equal(await late.compareAndSet(null, markerOf({ revision: 2 })), false);
  assert.equal(await gitMarkerStore(other.store).read(), winner);
});

test('a file at the ref path that Git never lists stays broken over every reading', async (t) => {
  const { toy, store } = repository(t);
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { dirname, join } = await import('node:path');
  const file = join(toy.repository, '.git', ...ref.split('/'));
  // The twin of the race: a foreign file appears at the same point and does not go away.
  let calls = 0;
  const reading = gitMarkerStore({
    ...store,
    afterListing: async () => {
      calls += 1;
      if (calls === 1) {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, 'not an object id\n');
      }
    },
  });
  // The next reading's own check refuses the foreign file at once.
  await assert.rejects(reading.read(), { code: 'marker_store_broken' });
  assert.equal(calls, 1);
  await assert.rejects(reading.compareAndSet(null, markerOf()), { code: 'marker_store_broken' });
  // A folder at the path is skipped by every Git read: the disagreement persists over all readings.
  const folder = repository(t);
  const path = join(folder.toy.repository, '.git', ...ref.split('/'));
  let seen = 0;
  const persistent = gitMarkerStore({
    ...folder.store,
    afterListing: async () => {
      seen += 1;
      if (seen === 1) mkdirSync(path, { recursive: true });
    },
  });
  await assert.rejects(persistent.read(), { code: 'marker_store_broken' });
  assert.equal(seen, 3, 'it read again before it judged');
});
