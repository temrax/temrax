// The parts of `windows-test-part`: the package test files balanced over runners by measured time.
//
//   node scripts/ci/windows-parts.ts part <n>
//
// Environment: WINDOWS_PARTS (the plan's JSON list of parts). On the runner, before part <n> runs,
// it proves the partition on the checkout it runs on: every package test file is in exactly one
// part, and every listed file is a package test file. Then it prints the files of part <n>, one
// per line, for `node --test`.
//
// The balance. A file weighs its measured time (scripts/ci/windows-times.json, read from the logs
// of earlier runs by scripts/ci/windows-times.ts), or UNKNOWN_MS when it has none: a new file is
// placed like any other, deterministically. A part runs its files as `node --test` does, in sorted
// order, TEST_CONCURRENCY at a time: ci.yml passes exactly this value as `--test-concurrency`, so
// the model and the run agree (Node's default follows the runner's processors). Two fit the measured
// part times best, since many tests start processes of their own. Files go longest first to the
// part whose predicted end stays
// earliest, ties to the lower part. The part count is the smallest one from 1 to MAX_PARTS whose
// predicted end is within SLACK of the best count, so a small set gets few parts and the whole
// suite as many as still shorten the run (the longest file bounds every count from below).
import { globSync } from 'node:fs';

/** The parts the plan may give; the job's limit of 10 minutes holds the slowest part. */
export const MAX_PARTS = 8;
/** The weight of a test file with no measured time: above most measured files. */
export const UNKNOWN_MS = 30_000;
/** The test files a Windows part runs at once: `--test-concurrency` in ci.yml. */
export const TEST_CONCURRENCY = 2;
const SLACK = 1.05;
const SUITE_PATTERN = 'packages/*/test/**/*.test.ts';
export const PACKAGE_TEST = /^packages\/[^/]+\/test\/.+\.test\.ts$/;

type Weight = (file: string) => number;

function byName(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The predicted end of a part, in milliseconds. */
export function predictedEnd(files: readonly string[], weight: Weight): number {
  const lanes = Array.from({ length: TEST_CONCURRENCY }, () => 0);
  for (const file of [...files].sort(byName)) {
    let earliest = 0;
    for (let at = 1; at < lanes.length; at++) if (lanes[at]! < lanes[earliest]!) earliest = at;
    lanes[earliest]! += weight(file);
  }
  return Math.max(...lanes);
}

function balance(files: readonly string[], count: number, weight: Weight): string[][] {
  const parts: string[][] = Array.from({ length: count }, () => []);
  const order = [...files].sort((a, b) => weight(b) - weight(a) || byName(a, b));
  for (const file of order) {
    let best = 0;
    let bestEnd = Infinity;
    for (let at = 0; at < count; at++) {
      const end = predictedEnd([...parts[at]!, file], weight);
      if (end < bestEnd) {
        bestEnd = end;
        best = at;
      }
    }
    parts[best]!.push(file);
  }
  return parts.filter((part) => part.length > 0).map((part) => part.sort(byName));
}

/** The weights of the measured files; anything unreadable counts as unmeasured. */
export function readTimes(text: string | undefined): Readonly<Record<string, number>> {
  if (text === undefined) return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return {};
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, number] =>
        typeof entry[1] === 'number' && Number.isFinite(entry[1]) && entry[1] >= 0,
    ),
  );
}

/** The parts for a set of package test files: each file in exactly one part, none empty. */
export function windowsParts(
  files: readonly string[],
  times: Readonly<Record<string, number>>,
): string[][] {
  const unique = [...new Set(files)].sort(byName);
  if (unique.length === 0) return [];
  const weight: Weight = (file) => (Object.hasOwn(times, file) ? times[file]! : UNKNOWN_MS);
  const candidates = Array.from({ length: Math.min(MAX_PARTS, unique.length) }, (_, at) =>
    balance(unique, at + 1, weight),
  );
  const ends = candidates.map((parts) =>
    Math.max(...parts.map((part) => predictedEnd(part, weight))),
  );
  const best = Math.min(...ends);
  return candidates[ends.findIndex((end) => end <= best * SLACK)]!;
}

/** Why a list of parts is not a partition of the suite's files, or undefined when it is. */
export function partitionProblem(parts: unknown, suite: readonly string[]): string | undefined {
  if (!Array.isArray(parts) || parts.length === 0 || parts.length > MAX_PARTS)
    return `the parts are not a list of 1 to ${MAX_PARTS}`;
  const partOf = new Map<string, number>();
  for (const [at, part] of parts.entries()) {
    if (!Array.isArray(part) || part.length === 0) return `part ${at + 1} is empty or unreadable`;
    for (const file of part) {
      if (typeof file !== 'string' || !PACKAGE_TEST.test(file))
        return `part ${at + 1} names something that is not a package test file`;
      const earlier = partOf.get(file);
      if (earlier !== undefined) return `${file} is in parts ${earlier} and ${at + 1}`;
      partOf.set(file, at + 1);
    }
  }
  const expected = new Set(suite);
  for (const file of partOf.keys())
    if (!expected.has(file)) return `${file} is not a test file of the suite`;
  for (const file of expected) if (!partOf.has(file)) return `${file} is in no part`;
  return undefined;
}

function main(): void {
  const [command, number] = process.argv.slice(2);
  const part = Number(number);
  if (command !== 'part' || !Number.isSafeInteger(part) || part < 1)
    throw new Error('usage: node scripts/ci/windows-parts.ts part <n>');
  const parts: unknown = JSON.parse(process.env.WINDOWS_PARTS ?? '');
  const suite = globSync(SUITE_PATTERN)
    .map((file) => file.replaceAll('\\', '/'))
    .sort(byName);
  const problem = partitionProblem(parts, suite);
  if (problem !== undefined) throw new Error(`the Windows parts are not a partition: ${problem}`);
  const own = (parts as string[][])[part - 1];
  if (own === undefined) throw new Error(`there is no part ${part}`);
  process.stdout.write(`${own.join('\n')}\n`);
}

if (import.meta.main) main();
