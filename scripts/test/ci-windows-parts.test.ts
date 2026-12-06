// The Windows parts of the plan (scripts/ci/windows-parts.ts) and the per-file times they are
// balanced by (scripts/ci/windows-times.ts). The partition is checked by an oracle written here: a
// count of every file over the parts, independent of the balancer.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import {
  MAX_PARTS,
  UNKNOWN_MS,
  partitionProblem,
  predictedEnd,
  readTimes,
  windowsParts,
} from '../ci/windows-parts.ts';
import { declarationsOf, timesFromLogs } from '../ci/windows-times.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

/** The oracle: every file of the set exactly once over the parts, and no part empty. */
function assertPartition(parts: readonly (readonly string[])[], files: readonly string[]): void {
  const count = new Map<string, number>();
  for (const part of parts) {
    assert.ok(part.length > 0, 'no part is empty');
    for (const file of part) count.set(file, (count.get(file) ?? 0) + 1);
  }
  assert.deepEqual([...count.keys()].sort(), [...new Set(files)].sort(), 'every file, no other');
  for (const [file, times] of count) assert.equal(times, 1, `${file} is in exactly one part`);
}

/** A seeded generator, so a failing case can be replayed. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}

function fileSet(seed: number): { files: string[]; times: Record<string, number> } {
  const next = random(seed);
  const size = 1 + Math.floor(next() * 220);
  const files = Array.from(
    { length: size },
    (_, at) => `packages/p${Math.floor(next() * 20)}/test/f${at}.test.ts`,
  );
  const times: Record<string, number> = {};
  for (const file of files) if (next() < 0.9) times[file] = Math.floor(next() ** 4 * 300_000);
  return { files, times };
}

test('parts: every file lands in exactly one part, for many random sets', () => {
  for (let seed = 1; seed <= 60; seed++) {
    const { files, times } = fileSet(seed);
    const parts = windowsParts(files, times);
    assert.ok(parts.length >= 1 && parts.length <= MAX_PARTS, `seed ${seed}`);
    assertPartition(parts, files);
    assert.equal(partitionProblem(parts, [...new Set(files)]), undefined, `seed ${seed}`);
  }
});

test('parts: deterministic, whatever the order of the files', () => {
  const { files, times } = fileSet(7);
  const once = windowsParts(files, times);
  assert.deepEqual(windowsParts([...files].reverse(), times), once);
  assert.deepEqual(windowsParts([...files, ...files], times), once);
});

test('parts: a small set gets one part; long files go to different parts', () => {
  const small = ['packages/a/test/a.test.ts', 'packages/b/test/b.test.ts'];
  assert.deepEqual(windowsParts(small, { [small[0]!]: 500, [small[1]!]: 700 }), [small]);
  const long = Array.from({ length: 4 }, (_, at) => `packages/a/test/long-${at}.test.ts`);
  const short = Array.from({ length: 20 }, (_, at) => `packages/a/test/short-${at}.test.ts`);
  const times = Object.fromEntries([
    ...long.map((file) => [file, 300_000]),
    ...short.map((file) => [file, 1_000]),
  ]);
  const parts = windowsParts([...long, ...short], times);
  const partsWithLong = parts.filter((part) => part.some((file) => file.includes('long')));
  assert.ok(partsWithLong.length >= 2, 'the long files are spread');
  assertPartition(parts, [...long, ...short]);
});

test('parts: unknown files weigh UNKNOWN_MS and are placed like any other', () => {
  const files = Array.from({ length: 30 }, (_, at) => `packages/a/test/new-${at}.test.ts`);
  const parts = windowsParts(files, {});
  assertPartition(parts, files);
  const weight = () => UNKNOWN_MS;
  const ends = parts.map((part) => predictedEnd(part, weight));
  assert.ok(Math.max(...ends) - Math.min(...ends) <= UNKNOWN_MS, 'equal files spread evenly');
  assert.deepEqual(windowsParts([], {}), []);
});

test('parts: on the real suite and times, balanced parts end before the old shard and in time', () => {
  const files = execFileSync('git', ['ls-files', '-z', 'packages'], { cwd: ROOT, encoding: 'utf8' })
    .split('\0')
    .filter((file) => /^packages\/[^/]+\/test\/.+\.test\.ts$/.test(file));
  const times = readTimes(readFileSync(path.join(ROOT, 'scripts/ci/windows-times.json'), 'utf8'));
  const weight = (file: string) => (Object.hasOwn(times, file) ? times[file]! : UNKNOWN_MS);
  const parts = windowsParts(files, times);
  assertPartition(parts, files);
  const balanced = Math.max(...parts.map((part) => predictedEnd(part, weight)));
  const sorted = [...files].sort();
  const shard = Array.from({ length: 8 }, (_, at) => sorted.filter((_, i) => i % 8 === at));
  const sharded = Math.max(...shard.map((part) => predictedEnd(part, weight)));
  assert.ok(balanced < sharded, `balanced ${balanced} ms, shard ${sharded} ms`);
  // The job limit is 10 minutes; setup takes about one.
  assert.ok(balanced < 7 * 60_000, `predicted ${balanced} ms`);
});

test('partition proof: duplicates, missing, foreign and empty parts are refused', () => {
  const suite = ['packages/a/test/a.test.ts', 'packages/a/test/b.test.ts'];
  assert.equal(partitionProblem([[suite[0]], [suite[1]]], suite), undefined);
  assert.match(partitionProblem([[suite[0], suite[1]], [suite[1]]], suite)!, /in parts 1 and 2/);
  assert.match(partitionProblem([[suite[0]]], suite)!, /in no part/);
  assert.match(
    partitionProblem([suite, ['packages/a/test/c.test.ts']], suite)!,
    /not a test file of the suite/,
  );
  assert.match(partitionProblem([suite, []], suite)!, /empty/);
  assert.match(partitionProblem([['scripts/x.test.ts']], suite)!, /not a package test file/);
  assert.match(partitionProblem([], suite)!, /not a list/);
  assert.match(
    partitionProblem(
      Array.from({ length: 9 }, () => suite),
      suite,
    )!,
    /not a list/,
  );
  assert.match(partitionProblem('[]', suite)!, /not a list/);
});

test('times: unreadable or wrong entries count as unmeasured', () => {
  assert.deepEqual(readTimes(undefined), {});
  assert.deepEqual(readTimes('not json'), {});
  assert.deepEqual(readTimes('[1]'), {});
  assert.deepEqual(readTimes('{"a": 1, "b": -1, "c": "2", "d": null}'), { a: 1 });
});

test('times: log lines are summed per file, by literal and template titles, ambiguous ones left out', () => {
  const sources: Record<string, string> = {
    'packages/a/test/a.test.ts':
      "test('reads a file', () => {});\ntest(`case ${name} ends`, () => {});",
    'packages/b/test/b.test.ts': "test('shared title', () => {});",
    'packages/c/test/c.test.ts': "test('shared title', () => {});",
  };
  const declarations = declarationsOf(Object.keys(sources), (file) => sources[file]!);
  const log = [
    '2026-12-06T15:52:29.7Z ✔ reads a file (1200.5ms)',
    '2026-12-06T15:52:30.7Z ✔ case slow ends (300.25ms)',
    '2026-12-06T15:52:31.7Z ✖ case fast ends (10ms)',
    '2026-12-06T15:52:31.8Z ✔ shared title (99ms)',
    '2026-12-06T15:52:31.9Z   ✔ a subtest is not counted (5ms)',
    '2026-12-06T15:52:32.0Z ✔ no file declares this (7ms)',
  ].join('\n');
  assert.deepEqual(timesFromLogs([log], declarations), { 'packages/a/test/a.test.ts': 1511 });
});
