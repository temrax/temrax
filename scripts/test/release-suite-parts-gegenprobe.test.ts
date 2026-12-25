// An independently written counter-test for the packed suite in parts. Every expected answer
// below was derived from the order, not from the code:
//
// 1. On each Node line (24.12 with Node 24.12.0, 26 with Node 26.13.1) the job `suite` of both
//    release workflows runs in exactly four parts: eight matrix entries, none missing, none
//    doubled, no fifth.
// 2. Each job runs `node scripts/release.ts suite --from "$RUNNER_TEMP/release" --part
//    "$SUITE_PART/4"`, and its step gives SUITE_PART the part of its matrix entry.
// 3. `publish` needs build, suite and windows-install; release.yml has no condition and no
//    continue-on-error; the suite job is the same, line for line, in both workflows.
// 4. The checkers refuse a workflow that breaks 1, 2 or 3.
// 5. Dealing: longest file first, each to the part that is lightest so far; ties go to the lower
//    part and to the earlier name; each part comes back sorted by name; the input order does not
//    matter; every file is in exactly one part; an unmeasured file has one fixed positive weight.
// 6. `suitePartsProblem` answers undefined exactly when the parts hold the given files, each
//    once, and no part is empty.
// 7. `parsePart` takes `<k>/<n>` with 1 <= k <= n <= 16; `parseArguments` takes the suite verb
//    with `--from <dir>` and `--part <digits>/<digits>` in either order and nothing else.
//
// A case the code disagrees with stays as it is. Every file name and time here is invented,
// except in the last test, which reads the real tree.
import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkCandidateWorkflow,
  checkReleaseWorkflow,
  sharedJobProblems,
} from '../release-workflows.ts';
import { parseArguments, parsePart, suiteParts, suitePartsProblem } from '../release.ts';

const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));
const releaseYml = readFileSync(join(repositoryRoot, '.github/workflows/release.yml'), 'utf8');
const candidateYml = readFileSync(
  join(repositoryRoot, '.github/workflows/release-candidate.yml'),
  'utf8',
);

// ---- Rule 5: an oracle of its own ----

type Times = Readonly<Record<string, number>>;

/** Name order by code units: the plain reading of "the earlier name". */
const earlier = (left: string, right: string): boolean => left < right;

/**
 * The dealing, written from the sentence of the order. It never sorts by weight: each round it
 * looks for the heaviest file that is left (the earlier name on a tie) and puts it into the
 * lightest part (the lower one on a tie).
 */
function dealByTheOrder(
  files: readonly string[],
  count: number,
  times: Times,
  unmeasured: number,
): string[][] {
  const weigh = (file: string): number => (Object.hasOwn(times, file) ? times[file]! : unmeasured);
  const left = [...files];
  const parts: string[][] = [];
  const sums: number[] = [];
  for (let index = 0; index < count; index++) {
    parts.push([]);
    sums.push(0);
  }
  while (left.length > 0) {
    let pick = 0;
    for (let index = 1; index < left.length; index++) {
      const heavier = weigh(left[index]!) > weigh(left[pick]!);
      const sameWeight = weigh(left[index]!) === weigh(left[pick]!);
      if (heavier || (sameWeight && earlier(left[index]!, left[pick]!))) pick = index;
    }
    const file = left.splice(pick, 1)[0]!;
    let target = 0;
    for (let index = 1; index < count; index++) if (sums[index]! < sums[target]!) target = index;
    parts[target]!.push(file);
    sums[target] = sums[target]! + weigh(file);
  }
  return parts.map((part) => sortedByName(part));
}

function sortedByName(names: readonly string[]): string[] {
  const result: string[] = [];
  for (const name of names) {
    let at = 0;
    while (at < result.length && earlier(result[at]!, name)) at++;
    result.splice(at, 0, name);
  }
  return result;
}

/** Counts every dealt file; the answer names what is not "each given file exactly once". */
function countingProblems(parts: readonly (readonly string[])[], files: readonly string[]) {
  const seen = new Map<string, number>();
  for (const part of parts) for (const file of part) seen.set(file, (seen.get(file) ?? 0) + 1);
  const problems: string[] = [];
  for (const file of files) {
    const times = seen.get(file) ?? 0;
    if (times !== 1) problems.push(`${file} is dealt ${times} times`);
  }
  const given = new Set(files);
  for (const file of seen.keys()) if (!given.has(file)) problems.push(`${file} was not given`);
  return problems;
}

/**
 * The order leaves the weight of an unmeasured file open ("a fixed positive weight"). This probe
 * measures it through three files in two parts, `a` unmeasured and `b`, `c` measured alike with
 * w. The order gives each possible relation its own answer:
 *
 * - U > w: a first, to part 1; b to part 2; c to part 2 (w < U): [a] [b, c].
 * - U = w: a, b, c by name: a to 1, b to 2, c to 1 (tie, lower part): [a, c] [b].
 * - U < w: b to 1, c to 2, a to 1 (tie, lower part): [a, b] [c].
 *
 * Any other answer breaks the order for every U.
 */
function relationToUnmeasured(weight: number): 'above' | 'equal' | 'below' {
  const answer = JSON.stringify(suiteParts(['a', 'b', 'c'], 2, { b: weight, c: weight }));
  if (answer === JSON.stringify([['a'], ['b', 'c']])) return 'above';
  if (answer === JSON.stringify([['a', 'c'], ['b']])) return 'equal';
  if (answer === JSON.stringify([['a', 'b'], ['c']])) return 'below';
  throw new Error(`no positive unmeasured weight explains ${answer} for w = ${weight}`);
}

function measureUnmeasured(): number {
  let low = 1;
  let high = 2 ** 40;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const relation = relationToUnmeasured(middle);
    if (relation === 'equal') return middle;
    if (relation === 'above') low = middle + 1;
    else high = middle - 1;
  }
  // Not a whole number: it lies strictly between two neighbours.
  return high + 0.5;
}

/** A seeded generator (mulberry32): the same cases on every run. */
function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

const below = (random: () => number, limit: number): number => Math.floor(random() * limit);

function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const result = [...items];
  for (let index = result.length - 1; index > 0; index--) {
    const other = below(random, index + 1);
    const kept = result[index]!;
    result[index] = result[other]!;
    result[other] = kept;
  }
  return result;
}

// Few distinct weights, so that most cases hold ties between files and between parts.
const WEIGHTS = [1, 1, 2, 2, 3, 5, 5, 8, 13, 100, 250, 250, 1000, 60000];
const WORDS = ['alpha', 'beta', 'gamma', 'delta', 'omega', 'a', 'b', 'zz'];

interface GeneratedCase {
  readonly files: string[];
  readonly count: number;
  readonly times: Record<string, number>;
}

function generatedCase(seed: number): GeneratedCase {
  const random = generator(seed);
  const wanted = 1 + below(random, 60);
  const count = 1 + below(random, 8);
  const kind = seed % 10; // 0: nothing measured, 1: one weight for all, else mixed
  const names = new Set<string>();
  while (names.size < wanted) {
    const word = WORDS[below(random, WORDS.length)]!;
    names.add(`packages/p${below(random, 5)}/test/${word}-${below(random, 40)}.test.ts`);
  }
  const files = [...names];
  const times: Record<string, number> = {};
  const single = WEIGHTS[below(random, WEIGHTS.length)]!;
  for (const file of files) {
    if (kind === 0) continue;
    if (kind === 1) times[file] = single;
    else if (random() >= 0.2) times[file] = WEIGHTS[below(random, WEIGHTS.length)]!;
  }
  // Times of files that are not dealt must change nothing.
  times['packages/elsewhere/test/not-dealt.test.ts'] = 999999;
  return { files, count, times };
}

const GENERATED = 240;

test(`dealing: ${GENERATED} generated cases match the oracle written from the order`, () => {
  const unmeasured = measureUnmeasured();
  assert.ok(unmeasured > 0, 'an unmeasured file has a positive weight');
  for (let seed = 1; seed <= GENERATED; seed++) {
    const { files, count, times } = generatedCase(seed);
    const random = generator(seed + 100000);
    const expected = dealByTheOrder(files, count, times, unmeasured);
    for (const given of [shuffled(files, random), shuffled(files, random), sortedByName(files)]) {
      const dealt = suiteParts(given, count, times);
      assert.deepEqual(
        dealt,
        expected,
        `seed ${seed}: ${files.length} files into ${count} parts, unmeasured ${unmeasured}`,
      );
    }
  }
});

test(`dealing: in ${GENERATED} generated cases every file is in exactly one part`, () => {
  for (let seed = 1; seed <= GENERATED; seed++) {
    const { files, count, times } = generatedCase(seed);
    const dealt = suiteParts(shuffled(files, generator(seed + 200000)), count, times);
    assert.equal(dealt.length, count, `seed ${seed}: the number of parts`);
    assert.deepEqual(countingProblems(dealt, files), [], `seed ${seed}`);
    for (const part of dealt)
      for (let index = 1; index < part.length; index++)
        assert.ok(earlier(part[index - 1]!, part[index]!), `seed ${seed}: a part is not sorted`);
    // With at least as many files as parts, the lightest part is empty until each part has one.
    if (files.length >= count)
      assert.ok(
        dealt.every((part) => part.length > 0),
        `seed ${seed}: an empty part with ${files.length} files in ${count} parts`,
      );
  }
});

interface HandCase {
  readonly why: string;
  readonly files: readonly string[];
  readonly count: number;
  readonly times: Record<string, number>;
  readonly expected: readonly (readonly string[])[];
}

const handCases: HandCase[] = [
  {
    // All weigh the same unknown U > 0, so the order is by name. a to 1 (all empty, lower part);
    // b to 2 (0 < U); c: U against U, tie, to 1; d: 2U against U, to 2; e: 2U against 2U, to 1.
    // With a weight of zero everything would land in part 1.
    why: 'nothing measured: the files go round by name',
    files: ['a', 'b', 'c', 'd', 'e'],
    count: 2,
    times: {},
    expected: [
      ['a', 'c', 'e'],
      ['b', 'd'],
    ],
  },
  {
    // Order b9, d7, a5, c3. b to 1 (9, 0); d to 2 (9, 7); a to 2 (9, 12); c to 1 (12, 12).
    why: 'distinct weights in two parts',
    files: ['a', 'b', 'c', 'd'],
    count: 2,
    times: { a: 5, b: 9, c: 3, d: 7 },
    expected: [
      ['b', 'c'],
      ['a', 'd'],
    ],
  },
  {
    // The same files given backwards: the answer may not change.
    why: 'the same files in another order',
    files: ['d', 'c', 'b', 'a'],
    count: 2,
    times: { a: 5, b: 9, c: 3, d: 7 },
    expected: [
      ['b', 'c'],
      ['a', 'd'],
    ],
  },
  {
    // a, b, c tie at 4 and go by name to parts 1, 2, 3; d (2) meets 4, 4, 4 and takes part 1.
    why: 'a tie between files and then between all parts',
    files: ['c', 'd', 'a', 'b'],
    count: 3,
    times: { a: 4, b: 4, c: 4, d: 2 },
    expected: [['a', 'd'], ['b'], ['c']],
  },
  {
    // Order x10, y6, z6, v4, w4 (y before z, v before w by name). x to 1 (10, 0); y to 2
    // (10, 6); z to 2 (10, 12); v to 1 (14, 12); w to 2 (14, 16).
    why: 'two pairs of equal files in two parts',
    files: ['v', 'w', 'x', 'y', 'z'],
    count: 2,
    times: { v: 4, w: 4, x: 10, y: 6, z: 6 },
    expected: [
      ['v', 'x'],
      ['w', 'y', 'z'],
    ],
  },
  {
    // a8 to 1, b7 to 2, c6 to 3 (8, 7, 6); d5 to 3 (8, 7, 11); e4 to 2 (8, 11, 11); f3 to 1
    // (11, 11, 11); g2 meets a tie of all three and takes part 1.
    why: 'seven falling weights in three parts end in a tie of all parts',
    files: ['g', 'f', 'e', 'd', 'c', 'b', 'a'],
    count: 3,
    times: { a: 8, b: 7, c: 6, d: 5, e: 4, f: 3, g: 2 },
    expected: [
      ['a', 'f', 'g'],
      ['b', 'e'],
      ['c', 'd'],
    ],
  },
  {
    // b (2) first to part 1, a (1) to part 2; nothing is left for parts 3 and 4.
    why: 'fewer files than parts leaves the upper parts empty',
    files: ['a', 'b'],
    count: 4,
    times: { a: 1, b: 2 },
    expected: [['b'], ['a'], [], []],
  },
  {
    // One part takes everything and returns it by name, whatever the weights.
    why: 'one part holds every file, sorted by name',
    files: ['m', 'k', 'l'],
    count: 1,
    times: { k: 1, l: 50, m: 7 },
    expected: [['k', 'l', 'm']],
  },
  {
    // Both are unmeasured and weigh alike; the time of a file that is not dealt counts nowhere.
    why: 'a time for a file that is not given changes nothing',
    files: ['b', 'a'],
    count: 2,
    times: { z: 100 },
    expected: [['a'], ['b']],
  },
  {
    // Both weigh 3. "The earlier name" is read as code-unit order, where B comes before a.
    why: 'an upper-case name is earlier than a lower-case one (code units)',
    files: ['a', 'B'],
    count: 2,
    times: { a: 3, B: 3 },
    expected: [['B'], ['a']],
  },
  {
    // Order a9, b3, c3, d3. a to 1 (9, 0); b, c, d all to 2 (3, 6, 9 stay at or below 9, and
    // only a strictly lighter part or the lower one on a tie wins: b 0 < 9, c 3 < 9, d 6 < 9).
    why: 'one long file keeps its part to itself',
    files: ['a', 'b', 'c', 'd'],
    count: 2,
    times: { a: 9, b: 3, c: 3, d: 3 },
    expected: [['a'], ['b', 'c', 'd']],
  },
];

for (const row of handCases) {
  test(`dealing by hand: ${row.why}`, () => {
    assert.deepEqual(suiteParts(row.files, row.count, row.times), row.expected);
  });
}

// ---- Rule 6: the parts are the files, each once, and none is empty ----

interface ProblemRow {
  readonly why: string;
  readonly parts: readonly (readonly string[])[];
  readonly files: readonly string[];
  readonly accepted: boolean;
}

const problemRows: ProblemRow[] = [
  {
    why: 'three files in two parts',
    parts: [['a', 'b'], ['c']],
    files: ['a', 'b', 'c'],
    accepted: true,
  },
  {
    why: 'the files named in another order',
    parts: [['a', 'b'], ['c']],
    files: ['c', 'a', 'b'],
    accepted: true,
  },
  {
    why: 'one part with everything',
    parts: [['a', 'b', 'c']],
    files: ['a', 'b', 'c'],
    accepted: true,
  },
  {
    why: 'a file twice in one part',
    parts: [['a', 'a', 'b'], ['c']],
    files: ['a', 'b', 'c'],
    accepted: false,
  },
  {
    why: 'a file in two parts',
    parts: [
      ['a', 'b'],
      ['a', 'c'],
    ],
    files: ['a', 'b', 'c'],
    accepted: false,
  },
  {
    why: 'a file twice in place of another',
    parts: [['a', 'a'], ['c']],
    files: ['a', 'b', 'c'],
    accepted: false,
  },
  { why: 'a file missing', parts: [['a'], ['c']], files: ['a', 'b', 'c'], accepted: false },
  {
    why: 'the twin: the same parts for the two files',
    parts: [['a'], ['c']],
    files: ['a', 'c'],
    accepted: true,
  },
  {
    why: 'a file that was not given, in addition',
    parts: [
      ['a', 'b'],
      ['c', 'x'],
    ],
    files: ['a', 'b', 'c'],
    accepted: false,
  },
  {
    why: 'a file that was not given, in place of one',
    parts: [['a', 'b'], ['x']],
    files: ['a', 'b', 'c'],
    accepted: false,
  },
  {
    why: 'the twin: the foreign file is given',
    parts: [['a', 'b'], ['x']],
    files: ['a', 'b', 'x'],
    accepted: true,
  },
  {
    why: 'an empty last part',
    parts: [['a', 'b', 'c'], []],
    files: ['a', 'b', 'c'],
    accepted: false,
  },
  {
    why: 'an empty first part',
    parts: [[], ['a', 'b', 'c']],
    files: ['a', 'b', 'c'],
    accepted: false,
  },
  {
    why: 'an empty part in the middle',
    parts: [['a'], [], ['b', 'c']],
    files: ['a', 'b', 'c'],
    accepted: false,
  },
  {
    why: 'the twin: the middle part holds a file',
    parts: [['a'], ['b'], ['c']],
    files: ['a', 'b', 'c'],
    accepted: true,
  },
  { why: 'no part at all for one file', parts: [], files: ['a'], accepted: false },
  {
    why: 'four empty parts for one missing file',
    parts: [[], [], [], []],
    files: ['a'],
    accepted: false,
  },
];

for (const row of problemRows) {
  test(`parts problem: ${row.why} is ${row.accepted ? 'no problem' : 'a problem'}`, () => {
    const answer = suitePartsProblem(row.parts, row.files);
    if (row.accepted) assert.equal(answer, undefined);
    else assert.equal(typeof answer, 'string', `answered ${JSON.stringify(answer)}`);
  });
}

test('parts problem: a dealing of fewer files than parts is a problem, one of enough is none', () => {
  const few = ['a', 'b', 'c'];
  assert.equal(typeof suitePartsProblem(suiteParts(few, 4, {}), few), 'string');
  const enough = ['a', 'b', 'c', 'd'];
  assert.equal(suitePartsProblem(suiteParts(enough, 4, {}), enough), undefined);
});

// ---- Rule 7: the part and the arguments ----

interface PartRow {
  readonly text: string;
  readonly expected?: { part: number; of: number };
}

const partRows: PartRow[] = [
  { text: '1/1', expected: { part: 1, of: 1 } },
  { text: '1/4', expected: { part: 1, of: 4 } },
  { text: '4/4', expected: { part: 4, of: 4 } },
  { text: '9/10', expected: { part: 9, of: 10 } },
  { text: '10/10', expected: { part: 10, of: 10 } },
  { text: '1/16', expected: { part: 1, of: 16 } },
  { text: '16/16', expected: { part: 16, of: 16 } },
  { text: '0/4' }, // twin 1/4
  { text: '5/4' }, // twin 4/4
  { text: '11/10' }, // twin 10/10
  { text: '1/17' }, // twin 1/16
  { text: '17/17' }, // twin 16/16
  { text: '1/0' }, // twin 1/1
  { text: '0/0' },
  { text: '4/1' }, // twin 1/4
  { text: '' },
  { text: '1' },
  { text: '4' },
  { text: '1/' },
  { text: '/4' },
  { text: '/' },
  { text: '1/4/4' },
  { text: '1//4' },
  { text: ' 1/4' },
  { text: '1/4 ' },
  { text: '1 /4' },
  { text: '1/4\n' },
  { text: '-1/4' },
  { text: '+1/4' },
  { text: '1.0/4' },
  { text: '1/4.0' },
  { text: '1e0/4' },
  { text: '0x1/4' },
  { text: 'a/4' },
  { text: '1/b' },
  { text: '1\\4' },
  { text: '1:4' },
  { text: '$SUITE_PART/4' },
  { text: '/4' },
  { text: '100/1000' },
];

for (const row of partRows) {
  const outcome = row.expected === undefined ? 'refused' : 'accepted';
  test(`part: ${JSON.stringify(row.text)} is ${outcome}`, () => {
    if (row.expected === undefined) assert.throws(() => parsePart(row.text));
    else assert.deepEqual(parsePart(row.text), row.expected);
  });
}

interface ArgumentRow {
  readonly why: string;
  readonly args: readonly string[];
  readonly accepted: boolean;
}

const argumentRows: ArgumentRow[] = [
  { why: 'from, then part', args: ['suite', '--from', 'out', '--part', '2/4'], accepted: true },
  { why: 'part, then from', args: ['suite', '--part', '2/4', '--from', 'out'], accepted: true },
  { why: 'two-digit numbers', args: ['suite', '--from', 'out', '--part', '10/16'], accepted: true },
  { why: 'no part', args: ['suite', '--from', 'out'], accepted: false },
  {
    why: 'the part option without a value',
    args: ['suite', '--from', 'out', '--part'],
    accepted: false,
  },
  {
    why: 'the part twice',
    args: ['suite', '--from', 'out', '--part', '2/4', '--part', '3/4'],
    accepted: false,
  },
  {
    why: 'the same part twice',
    args: ['suite', '--part', '2/4', '--from', 'out', '--part', '2/4'],
    accepted: false,
  },
  { why: 'a part of letters', args: ['suite', '--from', 'out', '--part', 'x/4'], accepted: false },
  {
    why: 'a part without a count',
    args: ['suite', '--from', 'out', '--part', '2'],
    accepted: false,
  },
  {
    why: 'a part with an empty number',
    args: ['suite', '--from', 'out', '--part', '/4'],
    accepted: false,
  },
  {
    why: 'a part with a sign',
    args: ['suite', '--from', 'out', '--part', '-2/4'],
    accepted: false,
  },
  {
    why: 'a part with a space',
    args: ['suite', '--from', 'out', '--part', '2/4 '],
    accepted: false,
  },
  {
    why: 'a part of three numbers',
    args: ['suite', '--from', 'out', '--part', '2/4/4'],
    accepted: false,
  },
  {
    why: 'an unexpanded variable as part',
    args: ['suite', '--from', 'out', '--part', '$SUITE_PART/4'],
    accepted: false,
  },
  {
    why: 'an extra argument at the end',
    args: ['suite', '--from', 'out', '--part', '2/4', 'more'],
    accepted: false,
  },
  {
    why: 'an extra argument at the start',
    args: ['suite', 'more', '--from', 'out', '--part', '2/4'],
    accepted: false,
  },
  {
    why: 'an extra option',
    args: ['suite', '--from', 'out', '--part', '2/4', '--dry-run'],
    accepted: false,
  },
];

for (const row of argumentRows) {
  test(`arguments: ${row.why} is ${row.accepted ? 'accepted' : 'refused'}`, () => {
    if (!row.accepted) {
      assert.throws(
        () => parseArguments(row.args),
        (error: unknown) => error instanceof Error && error.message.startsWith('Usage'),
      );
      return;
    }
    const invocation = parseArguments(row.args);
    assert.equal(invocation.verb, 'suite');
    assert.equal(invocation.directory, 'out');
    assert.equal(invocation.part, row.args[row.args.indexOf('--part') + 1]);
  });
}

// ---- Rules 1 to 3 read from the workflow texts ----

const LINES = [
  { line: '24.12', node: '24.12.0' },
  { line: '26', node: '26.13.1' },
] as const;
const PART_NUMBERS = [1, 2, 3, 4] as const;
const MATRIX_PART = '${{ matrix.part }}';
const NAME_LINE = `    name: suite (\${{ matrix.line }}, part ${MATRIX_PART} of 4)`;
const COMMAND =
  'node scripts/release.ts suite --from "$RUNNER_TEMP/release" --part "$SUITE_PART/4"';
const RUN_LINE = `        run: ${COMMAND}`;
const ENV_LINE = `          SUITE_PART: ${MATRIX_PART}`;
const STEP_LINE = '      - name: Run the suite against the packed packages';
const PUBLISH_NEEDS = '    needs: [build, suite, windows-install]';

const entryText = (line: string, node: string, part: number | string): string =>
  `          - line: '${line}'\n            node: ${node}\n            part: ${part}\n`;

/** The lines of one job, without the blank and comment lines that lead to the next job. */
function jobBlock(text: string, job: string): string[] {
  const lines = text.split('\n');
  const start = lines.indexOf(`  ${job}:`);
  assert.notEqual(start, -1, `job ${job} not found`);
  assert.equal(lines.lastIndexOf(`  ${job}:`), start, `job ${job} is there twice`);
  let end = start + 1;
  while (end < lines.length && !/^ {2}[A-Za-z0-9_-]+:\s*$/.test(lines[end]!)) end++;
  while (end > start + 1 && /^( {2}#.*|\s*)$/.test(lines[end - 1]!)) end--;
  return lines.slice(start, end);
}

interface MatrixEntry {
  readonly line: string;
  readonly node: string;
  readonly part: string;
}

/** The matrix of the suite job: nothing but entries of the three keys, in this order. */
function suiteMatrix(block: readonly string[]): MatrixEntry[] {
  const start = block.indexOf('        include:');
  const end = block.indexOf('    steps:');
  assert.ok(start !== -1 && end > start, 'the suite job has no include matrix before its steps');
  assert.equal(block[start - 1], '      matrix:');
  const rows = block.slice(start + 1, end);
  assert.equal(rows.length % 3, 0, 'the matrix holds lines beyond line, node and part');
  const entries: MatrixEntry[] = [];
  for (let index = 0; index < rows.length; index += 3) {
    const line = /^ {10}- line: '([^']+)'$/.exec(rows[index]!);
    const node = /^ {12}node: (\S+)$/.exec(rows[index + 1]!);
    const part = /^ {12}part: (\S+)$/.exec(rows[index + 2]!);
    assert.ok(line !== null && node !== null && part !== null, `matrix entry at row ${index}`);
    entries.push({ line: line[1]!, node: node[1]!, part: part[1]! });
  }
  return entries;
}

const expectedMatrix: string[] = [];
for (const { line, node } of LINES)
  for (const part of PART_NUMBERS) expectedMatrix.push(`${line} ${node} ${part}`);

const workflows = [
  { file: 'release.yml', text: releaseYml, check: checkReleaseWorkflow },
  { file: 'release-candidate.yml', text: candidateYml, check: checkCandidateWorkflow },
] as const;

for (const workflow of workflows) {
  test(`${workflow.file}: the suite matrix names exactly the eight parts`, () => {
    const entries = suiteMatrix(jobBlock(workflow.text, 'suite'));
    assert.equal(entries.length, 8);
    assert.deepEqual(
      sortedByName(entries.map((entry) => `${entry.line} ${entry.node} ${entry.part}`)),
      sortedByName(expectedMatrix),
    );
  });

  test(`${workflow.file}: the suite step runs its own part of four`, () => {
    const block = jobBlock(workflow.text, 'suite');
    assert.equal(block[0], '  suite:');
    assert.ok(block.includes(NAME_LINE), 'the job name');
    const commands = block.filter(
      (line) => line.includes('release.ts') && !line.trimStart().startsWith('#'),
    );
    assert.deepEqual(commands, [RUN_LINE]);
    const run = block.indexOf(RUN_LINE);
    let step = run;
    while (step > 0 && !block[step]!.startsWith('      - ')) step--;
    assert.equal(block[step], STEP_LINE);
    assert.equal(run, block.length - 1, 'the suite command is the last line of the job');
    assert.deepEqual(block.slice(step + 1, run), ['        shell: bash', '        env:', ENV_LINE]);
    assert.equal(block.filter((line) => line.includes('SUITE_PART')).length, 2);
    assert.equal(block.filter((line) => /continue-on-error|^\s*(- )?if\s*:/.test(line)).length, 0);
    assert.equal(block.filter((line) => line.includes('--part')).length, 1);
  });

  test(`${workflow.file}: its checker accepts the committed text`, () => {
    assert.deepEqual(workflow.check(workflow.text), []);
  });
}

test('release.yml: publish needs build, suite and windows-install, and nothing is conditional', () => {
  const publish = jobBlock(releaseYml, 'publish');
  assert.deepEqual(
    publish.filter((line) => /^\s*needs\s*:/.test(line)),
    [PUBLISH_NEEDS],
  );
  const lines = releaseYml.split('\n');
  assert.deepEqual(
    lines.filter((line) => /^\s*(- )?if\s*:/.test(line)),
    [],
  );
  assert.deepEqual(
    lines.filter((line) => line.includes('continue-on-error')),
    [],
  );
});

test('both workflows: the suite job is the same, line for line', () => {
  assert.deepEqual(jobBlock(candidateYml, 'suite'), jobBlock(releaseYml, 'suite'));
  assert.deepEqual(sharedJobProblems(releaseYml, candidateYml), []);
});

// ---- Rule 4: mutants of the workflow texts ----

/** Replaces the one occurrence of the anchor; a missing or repeated anchor fails the case. */
function mutate(text: string, from: string, to: string): string {
  const first = text.indexOf(from);
  assert.notEqual(first, -1, `anchor missing: ${JSON.stringify(from)}`);
  assert.equal(text.indexOf(from, first + 1), -1, `anchor not unique: ${JSON.stringify(from)}`);
  const mutant = text.slice(0, first) + to + text.slice(first + from.length);
  assert.notEqual(mutant, text, 'the mutation changed nothing');
  return mutant;
}

interface Mutant {
  readonly why: string;
  readonly from: string;
  readonly to: string;
}

const first = LINES[0];
const second = LINES[1];
// Unique to the suite job: build has other needs or none, windows-install another runner.
const SUITE_HEAD = '    needs: build\n    runs-on: ubuntu-latest\n    timeout-minutes: 15\n';
const LAST_ENTRY = entryText(second.line, second.node, 4);
const MATRIX_HEAD = `      matrix:\n        include:\n${entryText(first.line, first.node, 1)}`;

/** Mutants that break rule 1 or 2 inside the suite job: each file's own checker must refuse. */
const suiteMutants: Mutant[] = [];
for (const { line, node } of LINES)
  for (const part of PART_NUMBERS) {
    const entry = entryText(line, node, part);
    suiteMutants.push({ why: `part ${part} of line ${line} removed`, from: entry, to: '' });
    suiteMutants.push({
      why: `part ${part} of line ${line} doubled`,
      from: entry,
      to: entry + entry,
    });
  }
for (const { line, node } of LINES) {
  const last = entryText(line, node, 4);
  suiteMutants.push({
    why: `a part 5 on line ${line}`,
    from: last,
    to: last + entryText(line, node, 5),
  });
}
suiteMutants.push(
  {
    why: 'part 2 of line 24.12 renumbered 3',
    from: entryText(first.line, first.node, 2),
    to: entryText(first.line, first.node, 3),
  },
  {
    why: 'part 4 of line 26 renumbered 5',
    from: entryText(second.line, second.node, 4),
    to: entryText(second.line, second.node, 5),
  },
  {
    why: 'part 1 of line 26 renumbered 0',
    from: entryText(second.line, second.node, 1),
    to: entryText(second.line, second.node, 0),
  },
  {
    why: 'part 3 of line 24.12 moved to line 26',
    from: entryText(first.line, first.node, 3),
    to: entryText(second.line, second.node, 3),
  },
  {
    why: 'part 2 of line 26 labelled line 24.12',
    from: entryText(second.line, second.node, 2),
    to: entryText(first.line, second.node, 2),
  },
  {
    why: 'part 2 of line 24.12 on Node 24.12.1',
    from: entryText(first.line, first.node, 2),
    to: entryText(first.line, '24.12.1', 2),
  },
  {
    why: 'part 3 of line 26 on Node 26.13.0',
    from: entryText(second.line, second.node, 3),
    to: entryText(second.line, '26.13.0', 3),
  },
  {
    why: 'part 1 of line 24.12 on the Node of line 26',
    from: entryText(first.line, first.node, 1),
    to: entryText(first.line, second.node, 1),
  },
  // A matrix key beside `include` makes a base combination. An include entry whose values do
  // not contradict it is merged into it instead of making a job of its own, and a later entry
  // may overwrite what an earlier one added: with `part: [1]`, part 1 of line 26 replaces part 1
  // of line 24.12, and seven jobs run instead of eight.
  {
    why: 'a matrix key before the entries merges two of them into one job',
    from: MATRIX_HEAD,
    to: `      matrix:\n        part: [1]\n${MATRIX_HEAD.slice('      matrix:\n'.length)}`,
  },
  {
    why: 'a matrix key after the entries merges two of them into one job',
    from: LAST_ENTRY,
    to: `${LAST_ENTRY}        part: [1]\n`,
  },
  {
    why: 'the job name says of 5',
    from: `${NAME_LINE}\n`,
    to: `${NAME_LINE.replace('of 4', 'of 5')}\n`,
  },
  {
    why: 'the job name says of 3',
    from: `${NAME_LINE}\n`,
    to: `${NAME_LINE.replace('of 4', 'of 3')}\n`,
  },
  {
    why: 'the command runs the fixed part "1/4"',
    from: '--part "$SUITE_PART/4"',
    to: '--part "1/4"',
  },
  { why: 'the command runs the fixed part 4/4', from: '--part "$SUITE_PART/4"', to: '--part 4/4' },
  {
    why: 'the command takes the part from the matrix expression',
    from: '--part "$SUITE_PART/4"',
    to: `--part "${MATRIX_PART}/4"`,
  },
  { why: 'the command counts 5 parts', from: '"$SUITE_PART/4"', to: '"$SUITE_PART/5"' },
  { why: 'the command counts 3 parts', from: '"$SUITE_PART/4"', to: '"$SUITE_PART/3"' },
  { why: 'the command counts 1 part', from: '"$SUITE_PART/4"', to: '"$SUITE_PART/1"' },
  {
    why: 'the command counts as many parts as its own',
    from: '"$SUITE_PART/4"',
    to: '"$SUITE_PART/$SUITE_PART"',
  },
  { why: 'the command has no part', from: ' --part "$SUITE_PART/4"', to: '' },
  {
    why: 'the command sets its own part first',
    from: RUN_LINE,
    to: RUN_LINE.replace('run: ', 'run: SUITE_PART=1 '),
  },
  { why: 'the command may fail', from: `${RUN_LINE}\n`, to: `${RUN_LINE} || true\n` },
  { why: 'SUITE_PART is the fixed 1', from: `${ENV_LINE}\n`, to: '          SUITE_PART: 1\n' },
  { why: "SUITE_PART is the fixed '2'", from: `${ENV_LINE}\n`, to: "          SUITE_PART: '2'\n" },
  {
    why: 'SUITE_PART is the line, not the part',
    from: `${ENV_LINE}\n`,
    to: '          SUITE_PART: ${{ matrix.line }}\n',
  },
  { why: 'SUITE_PART is not set', from: `        env:\n${ENV_LINE}\n`, to: '' },
);

/** Mutants that break rule 3 inside the suite job. */
const guardMutants: Mutant[] = [
  {
    why: 'continue-on-error on the suite job',
    from: SUITE_HEAD,
    to: `${SUITE_HEAD}    continue-on-error: true\n`,
  },
  {
    why: 'continue-on-error on the suite step',
    from: `${STEP_LINE}\n`,
    to: `${STEP_LINE}\n        continue-on-error: true\n`,
  },
  {
    why: 'a condition on the suite step',
    from: `${STEP_LINE}\n`,
    to: `${STEP_LINE}\n        if: matrix.part != 4\n`,
  },
  {
    why: 'a condition on the suite job',
    from: SUITE_HEAD,
    to: `${SUITE_HEAD}    if: github.event_name == 'workflow_dispatch'\n`,
  },
];

for (const workflow of workflows)
  for (const mutant of suiteMutants) {
    test(`${workflow.file} mutant: ${mutant.why} is refused`, () => {
      const text = mutate(workflow.text, mutant.from, mutant.to);
      assert.notDeepEqual(workflow.check(text), []);
    });
  }

for (const mutant of guardMutants) {
  test(`release.yml mutant: ${mutant.why} is refused`, () => {
    assert.notDeepEqual(checkReleaseWorkflow(mutate(releaseYml, mutant.from, mutant.to)), []);
  });

  // Rule 3 names release.yml for conditions and continue-on-error. In the candidate the same
  // edit makes the suite job differ from release.yml, which the shared-jobs check must refuse.
  test(`release-candidate.yml mutant: ${mutant.why} is refused as a difference`, (t) => {
    const text = mutate(candidateYml, mutant.from, mutant.to);
    assert.notDeepEqual(sharedJobProblems(releaseYml, text), []);
    t.diagnostic(
      `the candidate checker alone names ${checkCandidateWorkflow(text).length} problems`,
    );
  });
}

const needsMutants: Mutant[] = [
  {
    why: 'publish does not need suite',
    from: PUBLISH_NEEDS,
    to: '    needs: [build, windows-install]',
  },
  {
    why: 'publish does not need windows-install',
    from: PUBLISH_NEEDS,
    to: '    needs: [build, suite]',
  },
  {
    why: 'publish does not need build',
    from: PUBLISH_NEEDS,
    to: '    needs: [suite, windows-install]',
  },
  { why: 'publish needs only build', from: PUBLISH_NEEDS, to: '    needs: build' },
  { why: 'publish needs nothing', from: `${PUBLISH_NEEDS}\n`, to: '' },
];

for (const mutant of needsMutants) {
  test(`release.yml mutant: ${mutant.why} is refused`, () => {
    assert.notDeepEqual(checkReleaseWorkflow(mutate(releaseYml, mutant.from, mutant.to)), []);
  });
}

const differenceMutants: Mutant[] = [
  { why: 'another timeout', from: SUITE_HEAD, to: SUITE_HEAD.replace('15', '16') },
  { why: 'one part fewer', from: LAST_ENTRY, to: '' },
  { why: 'another count in the command', from: '"$SUITE_PART/4"', to: '"$SUITE_PART/5"' },
  { why: 'fail-fast', from: '      fail-fast: false\n', to: '      fail-fast: true\n' },
];

for (const mutant of differenceMutants) {
  test(`shared jobs: ${mutant.why} in the suite job of one file only is refused`, () => {
    const candidate = mutate(candidateYml, mutant.from, mutant.to);
    assert.notDeepEqual(sharedJobProblems(releaseYml, candidate), []);
    const release = mutate(releaseYml, mutant.from, mutant.to);
    assert.notDeepEqual(sharedJobProblems(release, candidateYml), []);
  });
}

// ---- The real tree ----

test('the real tree: four parts hold every test file of the packages exactly once', () => {
  const files = globSync('packages/*/test/**/*.test.ts', { cwd: repositoryRoot }).map((file) =>
    file.replaceAll('\\', '/'),
  );
  assert.ok(files.length >= 4, `only ${files.length} test files found`);
  assert.equal(new Set(files).size, files.length, 'the glob named a file twice');
  const times = JSON.parse(
    readFileSync(join(repositoryRoot, 'scripts/ci/linux-times.json'), 'utf8'),
  ) as Record<string, number>;
  const parts = suiteParts(files, 4, times);
  assert.equal(parts.length, 4);
  let dealt = 0;
  for (const part of parts) {
    assert.ok(part.length > 0, 'a part is empty');
    dealt += part.length;
  }
  assert.equal(dealt, files.length);
  assert.deepEqual(countingProblems(parts, files), []);
  assert.equal(suitePartsProblem(parts, files), undefined);
  // The same dealing by the oracle, and from the files in reverse.
  assert.deepEqual(parts, dealByTheOrder(files, 4, times, measureUnmeasured()));
  assert.deepEqual(suiteParts([...files].reverse(), 4, times), parts);
});
