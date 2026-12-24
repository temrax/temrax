// Linux and Windows use the same balance, with their own measurements and part limits.
// Files go longest first to the part whose predicted end stays earliest, ties to the lower
// part. Run files in sorted order at the concurrency ci.yml gives Node. Choose the smallest
// count within five percent of the best end, since the longest file bounds every count.

export type Platform = 'linux' | 'windows';
export const MAX_PARTS = { linux: 8, windows: 24 } as const;
export const TIMES_FILE = {
  linux: 'scripts/ci/linux-times.json',
  windows: 'scripts/ci/windows-times.json',
} as const;
/** The weight of a test file with no measured time: above most measured files. */
export const UNKNOWN_MS = 30_000;
/** The test files a part runs at once: `--test-concurrency` in ci.yml. */
export const TEST_CONCURRENCY = 3;
const SLACK = 1.05;
export const PACKAGE_TEST = /^packages\/[^/]+\/test\/.+\.test\.ts$/;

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
  times: Readonly<Record<string, number>>,
): string[][] {
  const unique = [...new Set(files)].sort(byName);
  if (unique.length === 0) return [];
  const weight: Weight = (file) => (Object.hasOwn(times, file) ? times[file]! : UNKNOWN_MS);
  const candidates = Array.from({ length: Math.min(MAX_PARTS[platform], unique.length) }, (_, at) =>
    balance(unique, at + 1, weight),
  );
  const ends = candidates.map((parts) =>
    Math.max(...parts.map((part) => predictedEnd(part, weight))),
  );
  const best = Math.min(...ends);
  return candidates[ends.findIndex((end) => end <= best * SLACK)]!;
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
  if (!Array.isArray(parts) || parts.length === 0 || parts.length > MAX_PARTS[platform])
    return `the parts are not a list of 1 to ${MAX_PARTS[platform]}`;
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
