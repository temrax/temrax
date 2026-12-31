// Linux and Windows use the same balance, with their own measurements and part limits.
// Files go longest first to the part whose predicted end stays earliest, ties to the lower
// part. Run files in sorted order at the concurrency ci.yml gives Node. With two samples,
// minimize the worse normalized finish. With one sample keep the five percent allowance.

export type Platform = 'linux' | 'windows';
export const MAX_PARTS = { linux: 12, windows: 36 } as const;
/** Upper bound for an explicit full-suite Windows part count in a merge group. */
export const MAX_MERGE_GROUP_WINDOWS_PARTS = 60;
export const TIMES_FILE = {
  linux: 'scripts/ci/linux-times.json',
  windows: 'scripts/ci/windows-times.json',
} as const;
export const PREVIOUS_WINDOWS_TIMES = 'scripts/ci/windows-times-previous.json';
/** The weight of a test file with no measured time: above most measured files. */
export const UNKNOWN_MS = 30_000;
/** The test files a part runs at once: `--test-concurrency` in ci.yml. */
export const TEST_CONCURRENCY = 3;
const SLACK = 1.05;
export const PACKAGE_TEST = /^packages\/[^/]+\/test\/.+\.test\.ts$/;

/** The part ceiling for a platform and event: only a merge group may exceed MAX_PARTS.windows. */
export function maxPartsFor(platform: Platform, event?: string): number {
  return platform === 'windows' && event === 'merge_group'
    ? MAX_MERGE_GROUP_WINDOWS_PARTS
    : MAX_PARTS[platform];
}

/**
 * Parses an optional explicit full-suite Windows part count for a merge group. An invalid value
 * stops nothing: it returns `ignored` so the planner falls back to the ordinary plan and notes it.
 */
export function mergeGroupWindowsParts(variable: string | undefined): {
  readonly count?: number;
  readonly ignored?: string;
} {
  if (variable === undefined || variable === '') return {};
  if (/^[1-9]\d*$/.test(variable)) {
    const count = Number(variable);
    if (Number.isSafeInteger(count) && count >= 1 && count <= MAX_MERGE_GROUP_WINDOWS_PARTS)
      return { count };
  }
  return { ignored: variable };
}

/** The four patterns of the workspace test script, matched against tracked paths. */
export function isRunnableTest(file: string): boolean {
  return (
    /^test\/[^/]+\.test\.mjs$/.test(file) ||
    PACKAGE_TEST.test(file) ||
    /^(?:\.githooks|scripts)\/test\/.+\.test\.ts$/.test(file)
  );
}

export function isSuiteFile(platform: Platform, file: string): boolean {
  return platform === 'linux' ? isRunnableTest(file) : PACKAGE_TEST.test(file);
}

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

type Times = Readonly<Record<string, number>>;
type Finish = (files: readonly string[]) => number;

// Compare the two runs at the same machine speed, using only files measured in both.
// For a new file, use its current time in both estimates. Missing data never alters membership.
function forecast(files: readonly string[], times: Times, previous?: Times) {
  const current: Weight = (file) => (Object.hasOwn(times, file) ? times[file]! : UNKNOWN_MS);
  const single: Finish = (part) => predictedEnd(part, current);
  const fallback = { finish: single, slack: SLACK };
  if (!previous) return fallback;

  let now = 0;
  let then = 0;
  const shared = new Set<string>();
  for (const file of files) {
    if (!Object.hasOwn(times, file) || !Object.hasOwn(previous, file)) continue;
    if (times[file]! <= 0 || previous[file]! <= 0) continue;
    shared.add(file);
    now += times[file]!;
    then += previous[file]!;
  }
  const scale = now / then;
  if (shared.size < 2 || !Number.isFinite(scale) || scale <= 0) return fallback;
  const earlier: Weight = (file) => (shared.has(file) ? previous[file]! * scale : current(file));
  const finish: Finish = (part) => Math.max(single(part), predictedEnd(part, earlier));
  return { finish, slack: 1 };
}

function balance(
  order: readonly string[],
  count: number,
  finish: Finish,
  exact = false,
): string[][] {
  const parts: string[][] = Array.from({ length: count }, () => []);
  for (const file of order) {
    let best = 0;
    let bestEnd = Infinity;
    for (let at = 0; at < count; at++) {
      const end = finish([...parts[at]!, file]);
      if (end < bestEnd || (exact && end === bestEnd && parts[at]!.length < parts[best]!.length)) {
        bestEnd = end;
        best = at;
      }
    }
    parts[best]!.push(file);
  }
  return parts.filter((part) => part.length > 0).map((part) => part.sort(byName));
}

/** The weights of the measured files; a missing or damaged table has no weights. */
export function readTimes(text: string | undefined): Readonly<Record<string, number>> | undefined {
  if (text === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const times = Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, number] =>
        typeof entry[1] === 'number' && Number.isFinite(entry[1]) && entry[1] >= 0,
    ),
  );
  return Object.keys(times).length === 0 ? undefined : times;
}

/** The parts for a set of test files: each file in exactly one part, none empty. */
export function testParts(
  platform: Platform,
  files: readonly string[],
  times: Times,
  previousWindows?: Times,
  exactParts?: number,
  most: number = MAX_PARTS[platform],
): string[][] {
  if (exactParts !== undefined) {
    if (platform !== 'windows')
      throw new RangeError('exactParts is supported only for windows full merge groups');
    if (
      !Number.isSafeInteger(exactParts) ||
      exactParts < 1 ||
      exactParts > MAX_MERGE_GROUP_WINDOWS_PARTS
    )
      throw new RangeError(
        `exactParts must be an integer from 1 to ${MAX_MERGE_GROUP_WINDOWS_PARTS}`,
      );
  }
  const unique = [...new Set(files)].sort(byName);
  if (unique.length === 0) return [];
  const { finish, slack } = forecast(
    unique,
    times,
    platform === 'windows' ? previousWindows : undefined,
  );
  const lengths = new Map(unique.map((file) => [file, finish([file])]));
  const order = unique.sort((a, b) => lengths.get(b)! - lengths.get(a)! || byName(a, b));
  if (exactParts !== undefined)
    return balance(order, Math.min(exactParts, unique.length), finish, true);
  const candidates = Array.from({ length: Math.min(most, unique.length) }, (_, at) =>
    balance(order, at + 1, finish),
  );
  const ends = candidates.map((parts) => Math.max(...parts.map(finish)));
  const best = Math.min(...ends);
  return candidates[ends.findIndex((end) => end <= best * slack)]!;
}

/**
 * Why a list of parts is not a partition of the suite's files, or undefined when it is. The parts of
 * a pull request hold the selected files only: each once and in the suite, but not all of it.
 */
export function partitionProblem(
  platform: Platform,
  parts: unknown,
  suite: readonly string[],
  event?: string,
): string | undefined {
  const limit = maxPartsFor(platform, event);
  if (!Array.isArray(parts) || parts.length === 0 || parts.length > limit)
    return `the parts are not a list of 1 to ${limit}`;
  const partOf = new Map<string, number>();
  for (const [at, part] of parts.entries()) {
    if (!Array.isArray(part) || part.length === 0) return `part ${at + 1} is empty or unreadable`;
    for (const file of part) {
      if (typeof file !== 'string' || !isSuiteFile(platform, file))
        return `part ${at + 1} names something that is not a ${platform} test file`;
      const earlier = partOf.get(file);
      if (earlier !== undefined) return `${file} is in parts ${earlier} and ${at + 1}`;
      partOf.set(file, at + 1);
    }
  }
  const expected = new Set(suite);
  for (const file of partOf.keys())
    if (!expected.has(file)) return `${file} is not a test file of the suite`;
  if (event !== 'pull_request')
    for (const file of expected) if (!partOf.has(file)) return `${file} is in no part`;
  return undefined;
}
