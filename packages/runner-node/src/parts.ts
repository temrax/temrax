// The Linux calculation from scripts/ci/test-parts.ts. The installed runner has no
// dependency on repository scripts. A parity test compares both planners.
const UNKNOWN_MS = 30_000;
export const TEST_CONCURRENCY = 3;
const SLACK = 1.05;
type Weight = (file: string) => number;

function byName(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The predicted end of a part, in milliseconds. */
function predictedEnd(files: readonly string[], weight: Weight): number {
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
function readTimes(text: string | undefined): Readonly<Record<string, number>> | undefined {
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
function testParts(files: readonly string[], times: Readonly<Record<string, number>>): string[][] {
  const unique = [...new Set(files)].sort(byName);
  if (unique.length === 0) return [];
  const weight: Weight = (file) => (Object.hasOwn(times, file) ? times[file]! : UNKNOWN_MS);
  const candidates = Array.from({ length: Math.min(8, unique.length) }, (_, at) =>
    balance(unique, at + 1, weight),
  );
  const ends = candidates.map((parts) =>
    Math.max(...parts.map((part) => predictedEnd(part, weight))),
  );
  const best = Math.min(...ends);
  return candidates[ends.findIndex((end) => end <= best * SLACK)]!;
}

/** No usable measurements leave the entire step together. */
export function nodeTestParts(files: readonly string[], text: string | undefined) {
  const times = readTimes(text);
  if (!times) return { lists: [files], slowestMs: null };
  const lists = testParts(files, times);
  const slowestMs = Math.max(
    ...lists.map((list) =>
      predictedEnd(list, (file) => (Object.hasOwn(times, file) ? times[file]! : UNKNOWN_MS)),
    ),
  );
  return Number.isFinite(slowestMs)
    ? { lists, slowestMs: Math.ceil(slowestMs) }
    : { lists: [files], slowestMs: null };
}
