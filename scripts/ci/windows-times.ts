// Per-file times of the Windows package tests, read from saved job logs of `windows-test` parts.
// Writes scripts/ci/windows-times.json, the weights of scripts/ci/windows-parts.ts.
//
//   node scripts/ci/windows-times.ts <log> ...
//
// Every part prints one line per test file (scripts/ci/test-file-times-reporter.ts), measured from
// the test runner's own events that name the file: `TEMRAX_FILE_TIME {"file":…,"ms":…}`. A saved
// log of a part holds each file of the part once. A file's weight is the median of its lines over
// all the logs given: pass the eight logs of each of three full runs and a file is measured three
// times. The weight of a file is never guessed: a file of the suite without a line, or with a time
// of 0, stops the tool with the file named, and nothing is written.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { MARKER } from './test-file-times-reporter.ts';
import { PACKAGE_TEST } from './windows-parts.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
export const TIMES_FILE = 'scripts/ci/windows-times.json';
/** The measurements a file should rest on; fewer are named in the output. */
export const WANTED_RUNS = 3;
const FILE_LINE = new RegExp(`(?:^|\\s)${MARKER} (.*?)\\s*$`);

/** The measured time of each file in one job log, in milliseconds. */
export function measurementsFromLog(log: string): Map<string, number> {
  const measured = new Map<string, number>();
  for (const [at, line] of log.split('\n').entries()) {
    const match = FILE_LINE.exec(line);
    if (match === null) continue;
    let value: unknown;
    try {
      value = JSON.parse(match[1] ?? '');
    } catch {
      throw new Error(`line ${at + 1}: ${MARKER} is not followed by JSON`);
    }
    const { file, ms } = (value ?? {}) as { file?: unknown; ms?: unknown };
    if (typeof file !== 'string' || typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0)
      throw new Error(`line ${at + 1}: ${MARKER} needs a file name and a time of 0 or more`);
    if (measured.has(file)) throw new Error(`line ${at + 1}: ${file} is measured twice in one log`);
    measured.set(file, ms);
  }
  return measured;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** For each file, the median of its measurements over the logs and how many there were. */
export function medianTimes(
  logs: readonly string[],
): Map<string, { readonly ms: number; readonly runs: number }> {
  const all = new Map<string, number[]>();
  for (const log of logs)
    for (const [file, ms] of measurementsFromLog(log))
      all.set(file, [...(all.get(file) ?? []), ms]);
  return new Map(
    [...all.entries()].map(([file, values]) => [file, { ms: median(values), runs: values.length }]),
  );
}

/** The weights of the suite's files, sorted by path; throws naming every file without a weight. */
export function weightsFor(
  suite: readonly string[],
  measured: ReadonlyMap<string, { readonly ms: number; readonly runs: number }>,
): Record<string, number> {
  const unmeasured = suite.filter((file) => !((measured.get(file)?.ms ?? 0) > 0)).sort();
  if (unmeasured.length > 0)
    throw new Error(`no measured time above 0 for ${unmeasured.join(', ')}`);
  return Object.fromEntries(
    [...suite]
      .sort()
      .map((file) => [file, Math.max(1, Math.round(measured.get(file)!.ms))] as const),
  );
}

function main(): void {
  const names = process.argv.slice(2);
  if (names.length === 0) throw new Error('usage: node scripts/ci/windows-times.ts <log> ...');
  const suite = execFileSync('git', ['ls-files', '-z', 'packages'], { cwd: ROOT, encoding: 'utf8' })
    .split('\0')
    .filter((file) => PACKAGE_TEST.test(file));
  const measured = medianTimes(names.map((file) => readFileSync(file, 'utf8')));
  const times = weightsFor(suite, measured);
  writeFileSync(path.join(ROOT, TIMES_FILE), `${JSON.stringify(times, null, 2)}\n`);
  const few = suite.filter((file) => measured.get(file)!.runs < WANTED_RUNS);
  const gone = [...measured.keys()].filter((file) => !suite.includes(file));
  process.stdout.write(
    `${suite.length} test files measured, ${gone.length} measured files left out (not in the suite)\n`,
  );
  for (const file of few)
    process.stdout.write(
      `fewer than ${WANTED_RUNS} measurements: ${file} (${measured.get(file)!.runs})\n`,
    );
}

if (import.meta.main) main();
