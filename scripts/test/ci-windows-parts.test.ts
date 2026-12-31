// The Windows parts of the plan (scripts/ci/test-parts.ts) and the per-file times they are
// balanced by (scripts/ci/windows-times.ts). The partition is checked by an oracle written here: a
// count of every file over the parts, independent of the balancer.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import {
  MAX_MERGE_GROUP_WINDOWS_PARTS,
  MAX_PARTS,
  UNKNOWN_MS,
  isSuiteFile,
  maxPartsFor,
  mergeGroupWindowsParts,
  partitionProblem,
  predictedEnd,
  readTimes,
  testParts,
} from '../ci/test-parts.ts';
import reporter, { MARKER, fileTimeLines } from '../ci/test-file-times-reporter.ts';
import {
  measurementsFromLog,
  medianTimes,
  missingWeights,
  outdatedTable,
  weightsFor,
} from '../ci/windows-times.ts';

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
    const parts = testParts('windows', files, times);
    assert.ok(parts.length >= 1 && parts.length <= MAX_PARTS.windows, `seed ${seed}`);
    assertPartition(parts, files);
    assert.equal(
      partitionProblem('windows', parts, [...new Set(files)]),
      undefined,
      `seed ${seed}`,
    );
  }
});

test('parts: deterministic, whatever the order of the files', () => {
  const { files, times } = fileSet(7);
  const once = testParts('windows', files, times);
  assert.deepEqual(testParts('windows', [...files].reverse(), times), once);
  assert.deepEqual(testParts('windows', [...files, ...files], times), once);
});

test('parts: a small set gets one part; long files go to different parts', () => {
  const small = ['packages/a/test/a.test.ts', 'packages/b/test/b.test.ts'];
  assert.deepEqual(testParts('windows', small, { [small[0]!]: 500, [small[1]!]: 700 }), [small]);
  const long = Array.from({ length: 4 }, (_, at) => `packages/a/test/long-${at}.test.ts`);
  const short = Array.from({ length: 20 }, (_, at) => `packages/a/test/short-${at}.test.ts`);
  const times = Object.fromEntries([
    ...long.map((file) => [file, 300_000]),
    ...short.map((file) => [file, 1_000]),
  ]);
  const parts = testParts('windows', [...long, ...short], times);
  const partsWithLong = parts.filter((part) => part.some((file) => file.includes('long')));
  assert.ok(partsWithLong.length >= 2, 'the long files are spread');
  assertPartition(parts, [...long, ...short]);
});

test('parts: equal files get as many parts as shorten the longest one, and 36 at most', () => {
  const planned = (size: number) => {
    const files = Array.from({ length: size }, (_, at) => `packages/a/test/equal-${at}.test.ts`);
    const parts = testParts('windows', files, Object.fromEntries(files.map((name) => [name, 1e5])));
    assertPartition(parts, files);
    return parts.length;
  };
  // Three files run at once. With 23 parts one of them would hold four and take twice as long.
  assert.equal(planned(72), 24);
  assert.equal(planned(75), 25);
  assert.equal(planned(108), 36);
  // A limit of 37 would give these 37 parts.
  assert.ok(planned(111) <= 36);
});

test('parts: unknown files weigh UNKNOWN_MS and are placed like any other', () => {
  const files = Array.from({ length: 30 }, (_, at) => `packages/a/test/new-${at}.test.ts`);
  const parts = testParts('windows', files, {});
  assertPartition(parts, files);
  const weight = () => UNKNOWN_MS;
  const ends = parts.map((part) => predictedEnd(part, weight));
  assert.ok(Math.max(...ends) - Math.min(...ends) <= UNKNOWN_MS, 'equal files spread evenly');
  assert.deepEqual(testParts('windows', [], {}), []);
});

test('parts: a slow last file in the other run must not wait behind three earlier ones', () => {
  const files = ['a', 'b', 'c', 'd'];
  const current = { a: 30, b: 10, c: 10, d: 10 };
  const earlier = { a: 100, b: 100, c: 100, d: 300 };
  // Three lanes. In one part d starts at 10 and ends at 40 in the normalized earlier run.
  // Separating any of a, b or c allows both runs to end at 30.
  assert.deepEqual(testParts('windows', files, current), [files]);
  const parts = testParts('windows', files, current, earlier);
  assertPartition(parts, files);
  assert.equal(parts.length, 2);
  assert.ok(parts.every((part) => part.length <= 3));
  assert.deepEqual(testParts('windows', [...files].reverse(), current, earlier), parts);
  assert.deepEqual(testParts('windows', files, current, { a: 10, b: 10, c: 10, d: 30 }), parts);
  assert.deepEqual(testParts('linux', files, current, earlier), [files]);
  // A one-second delay is within the old allowance, but both samples can finish at 30.
  const close = { a: 30, b: 1, c: 1, d: 1 };
  assert.equal(testParts('windows', files, close, { a: 1, b: 1, c: 1, d: 30 }).length, 2);
});

test('parts: missing historical times keep new tests and the single-run fallback', () => {
  const files = ['a', 'b', 'c', 'd'];
  const current = { a: 30, b: 10, c: 10, d: 10 };
  const expected = testParts('windows', files, current);
  const samples: Record<string, number>[] = [{}, { gone: 20 }, { b: 0 }, { a: 300, b: 100 }];
  for (const previous of samples) {
    assert.deepEqual(testParts('windows', files, current, previous), expected);
  }
});

test('parts: on the real suite and times, balanced parts end before the old shard and in time', () => {
  const files = execFileSync('git', ['ls-files', '-z', 'packages'], { cwd: ROOT, encoding: 'utf8' })
    .split('\0')
    .filter((file) => /^packages\/[^/]+\/test\/.+\.test\.ts$/.test(file));
  const times = readTimes(readFileSync(path.join(ROOT, 'scripts/ci/windows-times.json'), 'utf8'));
  assert.ok(times);
  const weight = (file: string) => (Object.hasOwn(times, file) ? times[file]! : UNKNOWN_MS);
  const parts = testParts('windows', files, times);
  assertPartition(parts, files);
  const balanced = Math.max(...parts.map((part) => predictedEnd(part, weight)));
  const sorted = [...files].sort();
  const shard = Array.from({ length: 8 }, (_, at) => sorted.filter((_, i) => i % 8 === at));
  const sharded = Math.max(...shard.map((part) => predictedEnd(part, weight)));
  assert.ok(balanced < sharded, `balanced ${balanced} ms, shard ${sharded} ms`);
  // Keep the seven-minute target even with a 15-minute job limit.
  assert.ok(balanced < 7 * 60_000, `predicted ${balanced} ms`);

  // Retain the single-sample guarantee and check the actual queue assignment on both runs.
  const previous = readTimes(
    readFileSync(path.join(ROOT, 'scripts/ci/windows-times-previous.json'), 'utf8'),
  );
  assert.ok(previous);
  const both = testParts('windows', files, times, previous);
  assertPartition(both, files);
  const shared = files.filter((file) => times[file]! > 0 && previous[file]! > 0);
  assert.ok(shared.length > 1);
  const sum = (sample: Readonly<Record<string, number>>) =>
    shared.reduce((total, file) => total + sample[file]!, 0);
  const scale = sum(times) / sum(previous);
  const earlier = (file: string) =>
    shared.includes(file) ? previous[file]! * scale : weight(file);
  for (const part of both) {
    assert.ok(predictedEnd(part, weight) < 7 * 60_000);
    assert.ok(predictedEnd(part, earlier) < 7 * 60_000);
  }
});

test('partition proof: duplicates, missing, foreign and empty parts are refused', () => {
  const suite = ['packages/a/test/a.test.ts', 'packages/a/test/b.test.ts'];
  assert.equal(partitionProblem('windows', [[suite[0]], [suite[1]]], suite), undefined);
  assert.match(
    partitionProblem('windows', [[suite[0], suite[1]], [suite[1]]], suite)!,
    /in parts 1 and 2/,
  );
  assert.match(partitionProblem('windows', [[suite[0]]], suite)!, /in no part/);
  // Only a pull request may name part of the suite, and still no file twice or from elsewhere.
  assert.equal(partitionProblem('windows', [[suite[0]]], suite, 'pull_request'), undefined);
  for (const event of ['merge_group', 'schedule', 'workflow_dispatch', ''])
    assert.match(partitionProblem('windows', [[suite[0]]], suite, event)!, /in no part/, event);
  assert.match(
    partitionProblem('windows', [[suite[0]], [suite[0]]], suite, 'pull_request')!,
    /in parts 1 and 2/,
  );
  assert.match(
    partitionProblem('windows', [['packages/a/test/c.test.ts']], suite, 'pull_request')!,
    /not a test file of the suite/,
  );
  assert.match(
    partitionProblem('windows', [suite, ['packages/a/test/c.test.ts']], suite)!,
    /not a test file of the suite/,
  );
  assert.match(partitionProblem('windows', [suite, []], suite)!, /empty/);
  assert.match(
    partitionProblem('windows', [['scripts/x.test.ts']], suite)!,
    /not a windows test file/,
  );
  assert.match(partitionProblem('windows', [], suite)!, /not a list/);
  assert.match(
    partitionProblem(
      'windows',
      Array.from({ length: MAX_PARTS.windows + 1 }, () => suite),
      suite,
    )!,
    /not a list/,
  );
  assert.match(partitionProblem('windows', '[]', suite)!, /not a list/);
});

test('parts: explicit merge-group count returns exact parts and refuses invalid counts or linux', () => {
  const equal = Array.from({ length: 108 }, (_, at) => `packages/a/test/equal-${at}.test.ts`);
  const times = Object.fromEntries(equal.map((name) => [name, 1e5]));
  // Default stops at 36; an explicit count of 42 spreads across all 42 parts.
  assert.equal(testParts('windows', equal, times).length, 36);
  const exact = testParts('windows', equal, times, undefined, 42);
  assert.equal(exact.length, 42);
  assertPartition(exact, equal);
  assert.equal(partitionProblem('windows', exact, equal, 'merge_group'), undefined);
  assert.match(partitionProblem('windows', exact, equal, 'pull_request')!, /not a list of 1 to 36/);
  // Fewer files than the requested count yields one file per part, never empty parts.
  const few = equal.slice(0, 5);
  assert.equal(testParts('windows', few, times, undefined, 42).length, 5);
  for (const bad of [0, -1, 1.5, Number.NaN, MAX_MERGE_GROUP_WINDOWS_PARTS + 1])
    assert.throws(() => testParts('windows', equal, times, undefined, bad), RangeError);
  assert.throws(() => testParts('linux', equal, times, undefined, 4), RangeError);

  assert.deepEqual(mergeGroupWindowsParts(undefined), {});
  assert.deepEqual(mergeGroupWindowsParts(''), {});
  assert.deepEqual(mergeGroupWindowsParts('48'), { count: 48 });
  assert.deepEqual(mergeGroupWindowsParts(String(MAX_MERGE_GROUP_WINDOWS_PARTS)), {
    count: MAX_MERGE_GROUP_WINDOWS_PARTS,
  });
  for (const bad of [
    '0',
    '-1',
    '42.5',
    ' 48',
    '48 ',
    'x',
    String(MAX_MERGE_GROUP_WINDOWS_PARTS + 1),
  ])
    assert.deepEqual(mergeGroupWindowsParts(bad), { ignored: bad }, bad);
});

test('partition proof: pull requests stay capped at 36; only merge_group allows up to MAX_MERGE_GROUP_WINDOWS_PARTS', () => {
  const overMerge = MAX_MERGE_GROUP_WINDOWS_PARTS + 1;
  const suite = Array.from({ length: overMerge }, (_, at) => `packages/a/test/${at}.test.ts`);
  const mostDefault = suite.slice(0, MAX_PARTS.windows);
  const overDefault = suite.slice(0, MAX_PARTS.windows + 1);
  const mostMerge = suite.slice(0, MAX_MERGE_GROUP_WINDOWS_PARTS);
  const single = (files: string[]) => files.map((file) => [file]);

  assert.equal(maxPartsFor('windows', 'pull_request'), MAX_PARTS.windows);
  assert.equal(maxPartsFor('windows', 'schedule'), MAX_PARTS.windows);
  assert.equal(maxPartsFor('windows', 'workflow_dispatch'), MAX_PARTS.windows);
  assert.equal(maxPartsFor('windows', 'merge_group'), MAX_MERGE_GROUP_WINDOWS_PARTS);
  assert.equal(maxPartsFor('linux', 'merge_group'), MAX_PARTS.linux);

  for (let count = 24; count <= MAX_PARTS.windows; count++) {
    const files = suite.slice(0, count);
    assert.equal(partitionProblem('windows', single(files), files, 'merge_group'), undefined);
    assert.equal(partitionProblem('windows', single(files), files, 'pull_request'), undefined);
  }
  // 37 parts are refused for pull_request, schedule, workflow_dispatch and empty,
  // and accepted for merge_group up to MAX_MERGE_GROUP_WINDOWS_PARTS.
  for (const event of ['pull_request', 'schedule', 'workflow_dispatch', ''])
    assert.equal(
      partitionProblem('windows', single(overDefault), overDefault, event),
      `the parts are not a list of 1 to ${MAX_PARTS.windows}`,
      event,
    );
  assert.equal(
    partitionProblem('windows', single(overDefault), overDefault, 'merge_group'),
    undefined,
  );
  assert.equal(partitionProblem('windows', single(mostMerge), mostMerge, 'merge_group'), undefined);
  assert.equal(
    partitionProblem('windows', single(suite), suite, 'merge_group'),
    `the parts are not a list of 1 to ${MAX_MERGE_GROUP_WINDOWS_PARTS}`,
  );
  assert.equal(
    partitionProblem('windows', single(mostDefault), overDefault, 'merge_group'),
    `${overDefault[MAX_PARTS.windows]} is in no part`,
  );
  const repeated = single(mostDefault).with(35, [mostDefault[35]!, mostDefault[0]!]);
  assert.equal(
    partitionProblem('windows', repeated, mostDefault, 'merge_group'),
    `${mostDefault[0]} is in parts 1 and 36`,
  );
});

test('runner: only a pull request part runs when the plan misses a test file of the checkout', () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'windows-parts-'));
  try {
    mkdirSync(path.join(folder, 'packages/a/test'), { recursive: true });
    for (const name of ['a', 'b'])
      writeFileSync(path.join(folder, `packages/a/test/${name}.test.ts`), '');
    const run = (event: string, names: readonly string[]) =>
      spawnSync(process.execPath, [path.join(ROOT, 'scripts/ci/windows-parts.ts'), 'part', '1'], {
        cwd: folder,
        encoding: 'utf8',
        env: {
          ...process.env,
          GITHUB_EVENT_NAME: event,
          WINDOWS_PARTS: JSON.stringify([names.map((name) => `packages/a/test/${name}.test.ts`)]),
        },
      });
    assert.equal(run('pull_request', ['a']).stdout, 'packages/a/test/a.test.ts\n');
    for (const event of ['merge_group', 'schedule', 'workflow_dispatch']) {
      const short = run(event, ['a']);
      assert.notEqual(short.status, 0, event);
      assert.match(short.stderr, /in no part/, event);
      assert.equal(run(event, ['a', 'b']).status, 0, event);
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('runner: windows-parts.ts accepts more than 36 parts only for merge_group', () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'windows-parts-cap-'));
  try {
    mkdirSync(path.join(folder, 'packages/a/test'), { recursive: true });
    const count = MAX_PARTS.windows + 1;
    const files = Array.from({ length: count }, (_, at) => `packages/a/test/f${at}.test.ts`);
    for (const file of files) writeFileSync(path.join(folder, file), '');
    const parts = JSON.stringify(files.map((file) => [file]));
    const run = (event: string) =>
      spawnSync(process.execPath, [path.join(ROOT, 'scripts/ci/windows-parts.ts'), 'part', '1'], {
        cwd: folder,
        encoding: 'utf8',
        env: { ...process.env, GITHUB_EVENT_NAME: event, WINDOWS_PARTS: parts },
      });
    assert.equal(run('merge_group').status, 0);
    for (const event of ['pull_request', 'schedule', 'workflow_dispatch']) {
      const res = run(event);
      assert.notEqual(res.status, 0, event);
      assert.match(res.stderr, /not a list of 1 to 36/, event);
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('times: unreadable or wrong entries count as unmeasured', () => {
  assert.equal(readTimes(undefined), undefined);
  assert.equal(readTimes('not json'), undefined);
  assert.equal(readTimes('[1]'), undefined);
  assert.deepEqual(readTimes('{"a": 1, "b": -1, "c": "2", "d": null}'), { a: 1 });
});

// ---- Per-file times: the reporter on the runner and the tool that reads its lines ---------------

/** A line as the job log of a part holds it: the job and step names, a timestamp, the line. */
function logLine(file: string, ms: number): string {
  return `windows-test (part 1 of 8)\tRun the package tests\t2026-12-07T09:00:00.1234567Z ${MARKER} ${JSON.stringify({ file, ms })}`;
}

const A = 'packages/a/test/a.test.ts';
const B = 'packages/b/test/b.test.ts';
const C = 'packages/c/test/c.test.ts';

test('times: the reporter writes one sorted line per file, and the tool reads it from a job log', () => {
  const lines = fileTimeLines(
    new Map([
      [B, 7.12345],
      [A, 1500],
    ]),
  );
  assert.deepEqual(lines, [
    `${MARKER} {"file":"${A}","ms":1500}\n`,
    `${MARKER} {"file":"${B}","ms":7.123}\n`,
  ]);
  const log = ['##[group]Run the package tests', '✔ a title (3ms)', ...lines, 'ℹ pass 1'].join(
    '\n',
  );
  assert.deepEqual(
    [...measurementsFromLog(log)],
    [
      [A, 1500],
      [B, 7.123],
    ],
  );
  assert.deepEqual([...measurementsFromLog(logLine(A, 12.5))], [[A, 12.5]]);
  assert.deepEqual([...measurementsFromLog('✔ no file line here (3ms)\n')], []);
});

/** What the reporter writes for a list of runner events. */
async function reported(events: readonly object[]): Promise<string[]> {
  const out: string[] = [];
  const source = (async function* () {
    yield* events as never[];
  })();
  for await (const line of reporter(source)) out.push(line);
  return out;
}

test('times: the reporter counts the completion of a file, whatever it is named, not the tests inside it', async () => {
  const file = path.join(process.cwd(), 'packages', 'a', 'test', 'a.test.ts');
  const event = (type: string, name: string, nesting: number, ms: number) => ({
    type,
    data: { name, file, nesting, details: { duration_ms: ms } },
  });
  const test1 = [event('test:complete', 'a title', 0, 40), event('test:pass', 'a title', 0, 40)];
  const noise = [
    event('test:complete', 'inside', 1, 10),
    { type: 'test:diagnostic', data: { name: 'a.test.ts', file, nesting: 0 } },
    { type: 'test:complete', data: { name: 'x', nesting: 0, details: { duration_ms: 5 } } },
  ];
  const want = [`${MARKER} {"file":"${A}","ms":900}\n`];
  // The runner names the file's event after the argument it was started with: the bare name, a
  // relative path with either separator, or the absolute path.
  for (const name of [
    'a.test.ts',
    'packages/a/test/a.test.ts',
    'packages\\a\\test\\a.test.ts',
    file,
  ])
    assert.deepEqual(
      await reported([...test1, ...noise, event('test:complete', name, 0, 900)]),
      want,
    );
  // A test or suite titled like its file completes with a result, so it is not the file; the order
  // of the events does not matter, and a failing top-level test is a test too.
  const same = [
    event('test:complete', 'a.test.ts', 0, 120),
    event('test:pass', 'a.test.ts', 0, 120),
  ];
  const failed = [event('test:complete', 'x', 0, 7), event('test:fail', 'x', 0, 7)];
  const fileEvent = event('test:complete', 'packages/a/test/a.test.ts', 0, 900);
  assert.deepEqual(await reported([...same, ...failed, ...test1, fileEvent]), want);
  assert.deepEqual(await reported([fileEvent, ...failed, ...test1, ...same]), want);
  assert.deepEqual(
    await reported([event('test:pass', 'a.test.ts', 0, 120), ...same, fileEvent]),
    want,
  );
  assert.deepEqual(await reported([...test1, ...noise]), [], 'no file event, no line');
});

test('times: a damaged, aliased or doubled file line is refused, never skipped or guessed', () => {
  const refused = (line: string, expected: RegExp) =>
    assert.throws(() => measurementsFromLog(`${line}\n`), expected, line);
  // A record that is cut off, or has anything but one space before the JSON, is no record.
  refused(`${MARKER} not json`, /line 1: .*one space and a JSON object/);
  refused(`${MARKER} {"file":"${A}","ms":12`, /one space and a JSON object/);
  refused(`${MARKER}\t{"file":"${A}","ms":12}`, /one space and a JSON object/);
  refused(`${MARKER}{"file":"${A}","ms":12}`, /one space and a JSON object/);
  refused(MARKER, /one space and a JSON object/);
  refused(`${MARKER} {"file":"${A}"}`, /needs a time/);
  refused(`${MARKER} {"file":"${A}","ms":-1}`, /needs a time/);
  refused(`${MARKER} {"file":"${A}","ms":"5"}`, /needs a time/);
  refused(`${MARKER} {"file":"${A}","ms":1e308}`, /needs a time from 0 to 600000 ms/);
  refused(`${MARKER} {"file":"${A}","ms":600000.5}`, /needs a time/);
  // The path is the one form the reporter writes: relative, forward slashes, nothing to resolve.
  for (const file of [
    7,
    '',
    'packages\\a\\test\\a.test.ts',
    'C:/work/packages/a/test/a.test.ts',
    '/work/packages/a/test/a.test.ts',
    '../packages/a/test/a.test.ts',
    'packages/./a/test/a.test.ts',
    'packages//a/test/a.test.ts',
  ])
    refused(`${MARKER} ${JSON.stringify({ file, ms: 1 })}`, /relative path with forward slashes/);
  assert.deepEqual([...measurementsFromLog(logLine(A, 600_000))], [[A, 600_000]]);
  assert.throws(
    () => measurementsFromLog([logLine(A, 1), logLine(A, 2)].join('\n')),
    /line 2: .* measured twice in one log/,
  );
  // One damaged line in a log refuses the whole log, however many good lines surround it.
  assert.throws(
    () =>
      medianTimes([[logLine(A, 1), `${MARKER} {"file":"${B}","ms":`, logLine(C, 1)].join('\n')]),
    /line 2/,
  );
});

test('times: the weight of a file is the median over the logs, taken per file', () => {
  const logs = [
    [logLine(A, 100), logLine(B, 5000), logLine(C, 40)].join('\n'),
    [logLine(A, 900), logLine(B, 4000)].join('\n'),
    [logLine(A, 300), logLine(B, 6000), logLine(C, 60)].join('\n'),
    [logLine(A, 500)].join('\n'),
  ];
  const measured = medianTimes(logs);
  // Four measurements of A: the mean of the two middle ones. Three of B: the middle one.
  assert.deepEqual(measured.get(A), { ms: 400, runs: 4 });
  assert.deepEqual(measured.get(B), { ms: 5000, runs: 3 });
  // Two of C: the mean of both; a file is not measured in a log that does not name it.
  assert.deepEqual(measured.get(C), { ms: 50, runs: 2 });
  // One slow outlier does not move the weight.
  assert.equal(
    medianTimes([logLine(A, 10), logLine(A, 11), logLine(A, 90_000)]).get(A)!.ms,
    11,
    'a median, not a mean',
  );
  assert.deepEqual(weightsFor([C, A, B], measured), { [A]: 400, [B]: 5000, [C]: 50 });
});

test('times: a file without a measured weight is refused with its name, nothing is guessed', () => {
  const measured = medianTimes([[logLine(A, 100), logLine(B, 0)].join('\n')]);
  assert.throws(
    () => weightsFor([A, B, C], measured),
    (error: Error) => {
      assert.match(error.message, /packages\/b\/test\/b\.test\.ts/, 'a measured 0 is no weight');
      assert.match(error.message, /packages\/c\/test\/c\.test\.ts/, 'no line is no weight');
      assert.doesNotMatch(error.message, /packages\/a\//);
      return true;
    },
  );
  // A time below one millisecond is still a weight, and is never rounded to nothing.
  assert.deepEqual(weightsFor([A], medianTimes([logLine(A, 0.2)])), { [A]: 1 });
  // A measured file the suite no longer has is left out.
  assert.deepEqual(weightsFor([A], medianTimes([[logLine(A, 3), logLine(B, 9)].join('\n')])), {
    [A]: 3,
  });
});

test('times: missingWeights names unweighted or zero-weighted suite files and returns [] when covered', () => {
  assert.deepEqual(missingWeights([C, A, B], { [A]: 100, [B]: 0 }), [B, C]);
  assert.deepEqual(missingWeights([A, B], undefined), [A, B]);
  assert.deepEqual(missingWeights([C, A, B], { [A]: 100, [B]: 1, [C]: 50 }), []);
  // Inherited Object.prototype keys never mask a missing weight.
  assert.deepEqual(missingWeights(['toString'], {}), ['toString']);
});

test('times: a table is out of date once more than one file in twenty has no weight', () => {
  const suite = Array.from({ length: 40 }, (_, at) => `packages/a/test/${at}.test.ts`);
  const without = (count: number) =>
    Object.fromEntries(suite.slice(count).map((file) => [file, 100]));
  assert.equal(outdatedTable('windows', suite, without(0)), undefined);
  assert.equal(outdatedTable('windows', suite, without(2)), undefined);
  assert.match(
    outdatedTable('linux', suite, without(3))!,
    /^3 of 40 linux test files have no weight in scripts\/ci\/linux-times\.json, .* --platform linux\.$/,
  );
  assert.match(outdatedTable('windows', suite, undefined)!, /^40 of 40 windows/);
});

test('times: the real weights file gives every file a weight above 0', (t) => {
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
  for (const [platform, file] of [
    ['windows', 'scripts/ci/windows-times.json'],
    ['linux', 'scripts/ci/linux-times.json'],
  ] as const) {
    const times = readTimes(readFileSync(path.join(ROOT, file), 'utf8'));
    assert.ok(times, file);
    assert.ok(Object.keys(times).length > 0, file);
    for (const [entry, ms] of Object.entries(times))
      assert.ok(ms > 0, `${file}: ${entry} weighs ${ms}`);
    const suite = tracked.filter((entry) => isSuiteFile(platform, entry));
    const missing = missingWeights(suite, times);
    if (missing.length > 0)
      t.diagnostic(`${file} missing weights (${missing.length}): ${missing.join(', ')}`);
    // GitHub shows this line on the page of the run. A new test file never fails a change for it.
    const outdated = outdatedTable(platform, suite, times);
    if (outdated !== undefined && process.env.GITHUB_ACTIONS === 'true')
      process.stdout.write(`\n::warning title=Test weights are out of date::${outdated}\n`);
  }
});

test('times: the reporter names each file from the test runner events, and a failing test stays visible', () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'times-reporter-'));
  try {
    const wait = 'const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));';
    mkdirSync(path.join(folder, 'sub'));
    // A top-level test titled like its own file, and a suite: the file is still counted once.
    writeFileSync(
      path.join(folder, 'same.test.ts'),
      [
        "import { describe, test } from 'node:test';",
        wait,
        "test('first', () => wait(120));",
        "test('same.test.ts', () => wait(100));",
        "describe('suite', () => { test('inside', () => wait(100)); });",
      ].join('\n'),
    );
    writeFileSync(
      path.join(folder, 'sub', 'failing.test.ts'),
      "import { test } from 'node:test';\ntest('this one fails', () => { throw new Error('planted'); });\n",
    );
    // The way ci.yml starts a part: repository-relative paths, from the repository's folder (here
    // the temporary folder), both reporters on stdout, without the context variable of a
    // surrounding test run.
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const reporterUrl = pathToFileURL(
      path.join(ROOT, 'scripts', 'ci', 'test-file-times-reporter.ts'),
    ).href;
    const run = spawnSync(
      process.execPath,
      [
        '--test',
        '--test-concurrency=2',
        '--test-reporter=spec',
        '--test-reporter-destination=stdout',
        `--test-reporter=${reporterUrl}`,
        '--test-reporter-destination=stdout',
        path.join('sub', 'failing.test.ts'),
        'same.test.ts',
      ],
      { cwd: folder, env, encoding: 'utf8' },
    );
    assert.notEqual(run.status, 0, 'the failing test fails the run');
    assert.match(run.stdout, /✖ this one fails/, 'the spec output shows the failure');
    assert.match(run.stdout, /✔ first \(/, 'and the readable result lines');
    const measured = measurementsFromLog(run.stdout);
    assert.deepEqual([...measured.keys()].sort(), ['same.test.ts', 'sub/failing.test.ts']);
    // The wall time of the whole file: the three entries add up once (320 ms and the start-up).
    const same = measured.get('same.test.ts')!;
    assert.ok(same >= 300 && same < 3000, `${same} ms`);
    assert.ok(measured.get('sub/failing.test.ts')! > 0);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
