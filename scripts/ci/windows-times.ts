// Refresh one platform's weights from saved job logs. The original Windows command still works.
//
//   node scripts/ci/windows-times.ts [--platform linux|windows] <log> ...
//   node scripts/ci/windows-times.ts --check [--platform linux|windows]
//
// Every part prints one line per test file (scripts/ci/test-file-times-reporter.ts), measured from
// the test runner's own events that name the file: `TEMRAX_FILE_TIME {"file":…,"ms":…}`. A saved
// log of a part holds each file of the part once. A file's weight is the median of its lines over
// all the logs given: pass the logs of all parts of each of three full runs and a file is measured
// three times. The weight of a file is never guessed: a file of the suite without a line, or with a time
// of 0, stops the tool with the file named, and nothing is written.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { MARKER } from './test-file-times-reporter.ts';
import { TIMES_FILE, isSuiteFile, readTimes, type Platform } from './test-parts.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
/** The measurements a file should rest on; fewer are named in the output. */
export const WANTED_RUNS = 3;
/** The log importer accepts at most ten minutes per file on either platform. */
export const MAX_FILE_MS = 600_000;

/** A repository-relative path with forward slashes, as the reporter writes it. */
function isRelativePath(file: string): boolean {
  return (
    file !== '' &&
    !file.includes('\\') &&
    !/^[a-zA-Z]:/.test(file) &&
    !path.posix.isAbsolute(file) &&
    path.posix.normalize(file) === file &&
    !file.startsWith('../')
  );
}

/**
 * The measured time of each file in one job log, in milliseconds. A line that carries the marker is
 * read exactly or refused: nothing is skipped, so a damaged record cannot drop a measurement.
 */
export function measurementsFromLog(log: string): Map<string, number> {
  const measured = new Map<string, number>();
  for (const [at, line] of log.split('\n').entries()) {
    const start = line.indexOf(MARKER);
    if (start < 0) continue;
    const where = `line ${at + 1}`;
    const rest = /^ (\{.*\})$/.exec(line.slice(start + MARKER.length).trimEnd());
    let value: unknown;
    try {
      value = JSON.parse(rest?.[1] ?? '');
    } catch {
      throw new Error(`${where}: ${MARKER} is not followed by one space and a JSON object`);
    }
    const { file, ms } = value as { file?: unknown; ms?: unknown };
    if (typeof file !== 'string' || !isRelativePath(file))
      throw new Error(`${where}: ${MARKER} needs a relative path with forward slashes`);
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0 || ms > MAX_FILE_MS)
      throw new Error(`${where}: ${MARKER} needs a time from 0 to ${MAX_FILE_MS} ms for ${file}`);
    if (measured.has(file)) throw new Error(`${where}: ${file} is measured twice in one log`);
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

/** Suite files missing a positive weight in `times`, sorted by path. */
export function missingWeights(
  suite: readonly string[],
  times: Readonly<Record<string, number>> | undefined,
): string[] {
  return suite
    .filter((file) => !times || !Object.hasOwn(times, file) || !(times[file]! > 0))
    .sort();
}

/** The share of files without a weight from which the parts are no longer balanced by measurements. */
const MOST_MISSING = 0.05;

/** What to do when too many suite files have no weight; `undefined` while the table is good enough. */
export function outdatedTable(
  platform: Platform,
  suite: readonly string[],
  times: Readonly<Record<string, number>> | undefined,
): string | undefined {
  const missing = missingWeights(suite, times).length;
  if (missing <= suite.length * MOST_MISSING) return undefined;
  return `${missing} of ${suite.length} ${platform} test files have no weight in ${TIMES_FILE[platform]}, so the parts run unevenly. Refresh the table with scripts/ci/windows-times.ts --platform ${platform}.`;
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
  let check = false;
  let platform = 'windows';
  while (names[0] === '--check' || names[0] === '--platform') {
    const flag = names.shift();
    if (flag === '--check') check = true;
    else platform = names.shift() ?? '';
  }
  if (
    (platform !== 'linux' && platform !== 'windows') ||
    (check ? names.length > 0 : names.length === 0)
  )
    throw new Error(
      'usage: node scripts/ci/windows-times.ts [--check] [--platform linux|windows] [<log> ...]',
    );
  const suite = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' })
    .split('\0')
    .filter((file) => isSuiteFile(platform, file));
  if (check) {
    const times = readTimes(readFileSync(path.join(ROOT, TIMES_FILE[platform]), 'utf8'));
    const missing = missingWeights(suite, times);
    if (missing.length > 0) {
      process.stderr.write(
        `${missing.length} ${platform} test file(s) without a weight in ${TIMES_FILE[platform]}:\n${missing.join('\n')}\n`,
      );
      process.exitCode = 1;
      return;
    }
    process.stdout.write(`all ${suite.length} ${platform} test files have weights\n`);
    return;
  }
  const measured = medianTimes(names.map((file) => readFileSync(file, 'utf8')));
  const times = weightsFor(suite, measured);
  writeFileSync(path.join(ROOT, TIMES_FILE[platform]), `${JSON.stringify(times, null, 2)}\n`);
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
