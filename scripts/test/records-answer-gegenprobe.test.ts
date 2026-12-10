// Counter-test of the launcher's reading of the records command's answer, with an oracle written
// from the design note alone (vcs-github, "The launcher of the own gate", step 6). The last line of
// the output (the text after the last line end, one final line end not counted) is read exactly:
// exit 0, `checked`, and exactly the five record refs of the pre-push hook's list in order (or the
// four besides the approvals ref, the answer of a pinned command from before that ref), each with
// an object ID or `null`, and no other field in a tip. A refusal is `records_refused` with its
// code in exactly two forms: exit 1 with `subcommand: records`, `outcome: refused` and a `reason`
// whose `code` is an identifier; or exit 3 with the command line's refusal line (`command: gate`,
// no `subcommand`, a `refusal` code). Anything else is `answer_unreadable`.
//
// The note names `outcome` for the refusal and the CLI guide names the tips `tips`, so a checked
// line is `outcome: checked` with `tips`. Each line carries its `exit`, as every CLI line does.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, test, type TestContext } from 'node:test';

import { PUBLISHED_REFS, readRecordsAnswer, type RecordsRun } from '../pinned-gate.ts';

// ---- The oracle, from the documentation alone ----

/** The five record refs of the pre-push hook's list, in its order. */
const RECORD_REFS: readonly string[] = [
  'refs/temrax/approvals',
  'refs/temrax/choices',
  'refs/temrax/contracts',
  'refs/temrax/results',
  'refs/temrax/verdicts',
];
/** The four an earlier pinned command answers: all but the approvals ref, in the same order. */
const EARLIER_REFS: readonly string[] = RECORD_REFS.filter(
  (ref) => ref !== 'refs/temrax/approvals',
);
const COMMAND = 'gate';
const SUBCOMMAND = 'records';
const CHECKED = 'checked';
const REFUSED = 'refused';
const CHECKED_EXIT = 0;
const RECORDS_REFUSAL_EXIT = 1;
const COMMAND_LINE_REFUSAL_EXIT = 3;
/** A Git object ID: SHA-1 or SHA-256, in Git's lowercase hex. */
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
/** An identifier in the CLI's code form: lowercase words joined by `_`. */
const IDENTIFIER = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/u;

interface Tip {
  readonly ref: string;
  readonly commit: string | null;
}

type Answer =
  | { readonly tips: readonly Tip[] }
  | { readonly code: 'records_refused'; readonly reason: string }
  | { readonly code: 'answer_unreadable' };

const UNREADABLE: Answer = { code: 'answer_unreadable' };

/** The text after the last line end, one final line end not counted. */
function lastLine(text: string): string {
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  return body.slice(body.lastIndexOf('\n') + 1);
}

function endOfString(text: string, start: number): number {
  let index = start + 1;
  while (index < text.length) {
    if (text[index] === '\\') index += 2;
    else if (text[index] === '"') return index;
    else index += 1;
  }
  return -1;
}

/** Whether any object of the JSON text names one key twice; JSON.parse keeps only the last. */
function hasDoubledKey(text: string): boolean {
  const open: { readonly keys: Set<string> | null; expectKey: boolean }[] = [];
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    const top = open.at(-1);
    if (char === '"') {
      const end = endOfString(text, index);
      if (end < 0) return false;
      if (top?.keys && top.expectKey) {
        const key = JSON.parse(text.slice(index, end + 1)) as string;
        if (top.keys.has(key)) return true;
        top.keys.add(key);
        top.expectKey = false;
      }
      index = end + 1;
      continue;
    }
    if (char === '{') open.push({ keys: new Set(), expectKey: true });
    else if (char === '[') open.push({ keys: null, expectKey: false });
    else if (char === '}' || char === ']') open.pop();
    else if (char === ',' && top?.keys) top.expectKey = true;
    index += 1;
  }
  return false;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && IDENTIFIER.test(value);
}

/** Exactly the five refs (or the earlier four) in order, each `{ ref, commit }` with an object ID or null. */
function readTips(value: unknown): Answer {
  if (!Array.isArray(value)) return UNREADABLE;
  const refs =
    value.length === RECORD_REFS.length
      ? RECORD_REFS
      : value.length === EARLIER_REFS.length
        ? EARLIER_REFS
        : null;
  if (refs === null) return UNREADABLE;
  const tips: Tip[] = [];
  for (const [index, tip] of value.entries()) {
    if (!isObject(tip)) return UNREADABLE;
    const keys = Object.keys(tip).sort();
    if (keys.length !== 2 || keys[0] !== 'commit' || keys[1] !== 'ref') return UNREADABLE;
    const ref = refs[index];
    if (ref === undefined || tip['ref'] !== ref) return UNREADABLE;
    const commit = tip['commit'];
    if (commit !== null && (typeof commit !== 'string' || !OBJECT_ID.test(commit))) {
      return UNREADABLE;
    }
    tips.push({ ref, commit });
  }
  return { tips };
}

/** The records form: `checked` at exit 0, or a refusal with a `reason` code at exit 1. */
function readRecordsLine(answer: Record<string, unknown>, exit: number | null): Answer {
  if (answer['outcome'] === CHECKED) {
    return exit === CHECKED_EXIT ? readTips(answer['tips']) : UNREADABLE;
  }
  if (answer['outcome'] !== REFUSED || exit !== RECORDS_REFUSAL_EXIT) return UNREADABLE;
  const reason = answer['reason'];
  const code = isObject(reason) ? reason['code'] : undefined;
  return isIdentifier(code) ? { code: 'records_refused', reason: code } : UNREADABLE;
}

/** The command line's refusal line: no subcommand and a `refusal` code at exit 3. */
function readCommandLineRefusal(answer: Record<string, unknown>, exit: number | null): Answer {
  const refusal = answer['refusal'];
  return exit === COMMAND_LINE_REFUSAL_EXIT && isIdentifier(refusal)
    ? { code: 'records_refused', reason: refusal }
    : UNREADABLE;
}

/** The answer step 6 expects for a run's text and exit. */
function expectedAnswer(run: RecordsRun): Answer {
  const line = lastLine(run.text);
  if (hasDoubledKey(line)) return UNREADABLE;
  let answer: unknown;
  try {
    answer = JSON.parse(line);
  } catch {
    return UNREADABLE;
  }
  if (!isObject(answer) || answer['command'] !== COMMAND) return UNREADABLE;
  // A line that names an exit names the command's own; one that disagrees is not read exactly.
  if ('exit' in answer && answer['exit'] !== run.exit) return UNREADABLE;
  if (!('subcommand' in answer)) return readCommandLineRefusal(answer, run.exit);
  return answer['subcommand'] === SUBCOMMAND ? readRecordsLine(answer, run.exit) : UNREADABLE;
}

// ---- The launcher's answer ----

/** What the launcher answered: tips, or the thrown code and, for a refusal, its reason. */
type Observed =
  | { readonly tips: readonly Tip[] }
  | { readonly code: unknown; readonly reason?: unknown }
  | { readonly thrown: unknown };

function actualAnswer(run: RecordsRun): Observed {
  try {
    return { tips: readRecordsAnswer(run).map(({ ref, commit }) => ({ ref, commit })) };
  } catch (error) {
    const { code, reason } = error as { code?: unknown; reason?: unknown };
    if (code === 'records_refused') return { code, reason };
    if (code === 'answer_unreadable') return { code };
    return { thrown: error };
  }
}

// ---- Answer lines ----

function objectId(seed: string, length: 40 | 64 = 40): string {
  return createHash(length === 40 ? 'sha1' : 'sha256')
    .update(seed)
    .digest('hex');
}

const TIPS: readonly Tip[] = RECORD_REFS.map((ref, index) => ({
  ref,
  commit: index === 1 ? null : objectId(ref),
}));

function line(fields: Readonly<Record<string, unknown>>): string {
  return `${JSON.stringify(fields)}\n`;
}

function checkedFields(tips: readonly unknown[] = TIPS): Record<string, unknown> {
  return { command: COMMAND, subcommand: SUBCOMMAND, exit: 0, outcome: CHECKED, tips };
}

/** `store_refused` names the ref and the store's own reason beside its code. */
const STORE_REASON = { code: 'store_refused', ref: 'refs/temrax/verdicts', detail: 'store_broken' };

function recordsRefusal(reason: unknown, exit = RECORDS_REFUSAL_EXIT): Record<string, unknown> {
  return { command: COMMAND, subcommand: SUBCOMMAND, exit, outcome: REFUSED, reason };
}

function commandLineRefusal(
  refusal: unknown,
  exit = COMMAND_LINE_REFUSAL_EXIT,
): Record<string, unknown> {
  return { command: COMMAND, exit, refusal };
}

function run(fields: Readonly<Record<string, unknown>>, exit: number | null): RecordsRun {
  return { exit, text: line(fields) };
}

function replaced(text: string, from: string, to: string): string {
  const parts = text.split(from);
  assert.equal(parts.length, 2, `exactly one ${from} in ${text}`);
  return parts.join(to);
}

function tipsWith(index: number, tip: unknown): unknown[] {
  return TIPS.map((entry, at) => (at === index ? tip : entry));
}

// ---- Cases: each fault beside its twin ----

interface Pair {
  readonly name: string;
  readonly fault: RecordsRun;
  readonly twin: RecordsRun;
}

const CHECKED_TEXT = line(checkedFields());
const OK: RecordsRun = { exit: 0, text: CHECKED_TEXT };
const RECORDS_REFUSED = run(recordsRefusal(STORE_REASON), RECORDS_REFUSAL_EXIT);
const COMMAND_LINE_REFUSED = run(commandLineRefusal('invalid_option'), COMMAND_LINE_REFUSAL_EXIT);
const EMPTY_STORES = RECORD_REFS.map((ref) => ({ ref, commit: null }));

const EXIT_PAIRS: readonly Pair[] = [
  { name: 'the checked answer at exit 1', fault: { exit: 1, text: CHECKED_TEXT }, twin: OK },
  { name: 'the checked answer with no exit', fault: { exit: null, text: CHECKED_TEXT }, twin: OK },
  {
    name: "the checked line's exit 1 against the process's exit 0",
    fault: run({ ...checkedFields(), exit: 1 }, 0),
    twin: OK,
  },
  ...[0, 2, 3].map((exit) => ({
    name: `the records refusal at exit ${exit}`,
    fault: run(recordsRefusal(STORE_REASON, exit), exit),
    twin: RECORDS_REFUSED,
  })),
  {
    name: "the records refusal whose line exit is not the process's",
    fault: run(recordsRefusal(STORE_REASON, 2), RECORDS_REFUSAL_EXIT),
    twin: RECORDS_REFUSED,
  },
  ...[0, 1, 2].map((exit) => ({
    name: `the command line's refusal at exit ${exit}`,
    fault: run(commandLineRefusal('invalid_option', exit), exit),
    twin: COMMAND_LINE_REFUSED,
  })),
];

const REFUSAL_PAIRS: readonly Pair[] = [
  {
    name: 'a records refusal without a reason',
    fault: run(recordsRefusal(undefined), RECORDS_REFUSAL_EXIT),
    twin: RECORDS_REFUSED,
  },
  {
    name: 'a records refusal whose reason is a bare code',
    fault: run(recordsRefusal('store_refused'), RECORDS_REFUSAL_EXIT),
    twin: RECORDS_REFUSED,
  },
  {
    name: 'a records refusal whose code is free text',
    fault: run(recordsRefusal({ code: 'Choice conflict.' }), RECORDS_REFUSAL_EXIT),
    twin: run(recordsRefusal({ code: 'choice_conflict' }), RECORDS_REFUSAL_EXIT),
  },
  {
    name: 'a records refusal whose code is a number',
    fault: run(recordsRefusal({ code: 7 }), RECORDS_REFUSAL_EXIT),
    twin: run(recordsRefusal({ code: 'git_failed' }), RECORDS_REFUSAL_EXIT),
  },
  {
    name: "a records refusal naming the ref and the store's reason, without its code",
    fault: run(
      recordsRefusal({ ref: STORE_REASON.ref, detail: STORE_REASON.detail }),
      RECORDS_REFUSAL_EXIT,
    ),
    twin: RECORDS_REFUSED,
  },
  {
    name: 'a records refusal of another subcommand',
    fault: run({ ...recordsRefusal(STORE_REASON), subcommand: 'accept' }, RECORDS_REFUSAL_EXIT),
    twin: RECORDS_REFUSED,
  },
  {
    name: 'a records refusal with another outcome',
    fault: run({ ...recordsRefusal(STORE_REASON), outcome: 'blocked' }, RECORDS_REFUSAL_EXIT),
    twin: RECORDS_REFUSED,
  },
  {
    name: 'a records refusal without its subcommand',
    fault: run({ ...recordsRefusal(STORE_REASON), subcommand: undefined }, RECORDS_REFUSAL_EXIT),
    twin: RECORDS_REFUSED,
  },
  {
    name: 'a records refusal of another command',
    fault: run({ ...recordsRefusal(STORE_REASON), command: 'review' }, RECORDS_REFUSAL_EXIT),
    twin: RECORDS_REFUSED,
  },
  {
    name: "the command line's refusal with a subcommand",
    fault: run(
      { ...commandLineRefusal('invalid_option'), subcommand: SUBCOMMAND },
      COMMAND_LINE_REFUSAL_EXIT,
    ),
    twin: COMMAND_LINE_REFUSED,
  },
  {
    name: "the command line's refusal of another command",
    fault: run(
      { ...commandLineRefusal('invalid_option'), command: 'review' },
      COMMAND_LINE_REFUSAL_EXIT,
    ),
    twin: COMMAND_LINE_REFUSED,
  },
  {
    name: "the command line's refusal without its code",
    fault: run(commandLineRefusal(undefined), COMMAND_LINE_REFUSAL_EXIT),
    twin: COMMAND_LINE_REFUSED,
  },
  {
    name: "the command line's refusal whose code is free text",
    fault: run(commandLineRefusal('Invalid option.'), COMMAND_LINE_REFUSAL_EXIT),
    twin: run(commandLineRefusal('base_missing'), COMMAND_LINE_REFUSAL_EXIT),
  },
  {
    name: "the command line's refusal with its code as a records reason",
    fault: run(
      { command: COMMAND, exit: COMMAND_LINE_REFUSAL_EXIT, reason: { code: 'invalid_option' } },
      COMMAND_LINE_REFUSAL_EXIT,
    ),
    twin: COMMAND_LINE_REFUSED,
  },
];

const TIP_PAIRS: readonly Pair[] = [
  {
    name: 'three refs, the verdicts missing',
    fault: run(checkedFields(TIPS.slice(0, 3)), 0),
    twin: OK,
  },
  {
    name: 'five refs, the reports added',
    fault: run(checkedFields([...TIPS, { ref: 'refs/temrax/reports', commit: null }]), 0),
    twin: OK,
  },
  {
    name: 'a ref outside the list in place of the results',
    fault: run(checkedFields(tipsWith(2, { ref: 'refs/temrax/acceptances', commit: null })), 0),
    twin: OK,
  },
  {
    name: 'a ref whose name ends like the verdicts',
    fault: run(checkedFields(tipsWith(3, { ref: 'refs/heads/temrax/verdicts', commit: null })), 0),
    twin: OK,
  },
  { name: 'the refs reordered', fault: run(checkedFields([...TIPS].reverse()), 0), twin: OK },
  {
    name: 'one ref twice in place of another',
    fault: run(checkedFields(tipsWith(1, TIPS[0])), 0),
    twin: OK,
  },
  {
    name: 'a commit that is a branch name',
    fault: run(checkedFields(tipsWith(0, { ref: RECORD_REFS[0], commit: 'main' })), 0),
    twin: OK,
  },
  {
    name: 'a commit of 39 hex digits',
    fault: run(
      checkedFields(tipsWith(0, { ref: RECORD_REFS[0], commit: objectId('x').slice(1) })),
      0,
    ),
    twin: run(checkedFields(tipsWith(0, { ref: RECORD_REFS[0], commit: objectId('x', 64) })), 0),
  },
  {
    name: 'a commit with an algorithm prefix',
    fault: run(
      checkedFields(tipsWith(2, { ref: RECORD_REFS[2], commit: `sha1:${objectId('y')}` })),
      0,
    ),
    twin: run(checkedFields(tipsWith(2, { ref: RECORD_REFS[2], commit: objectId('y') })), 0),
  },
  {
    name: 'an empty commit in place of null',
    fault: run(checkedFields(tipsWith(1, { ref: RECORD_REFS[1], commit: '' })), 0),
    twin: OK,
  },
  {
    name: 'a count inside a tip, against the counts beside the tips',
    fault: run(checkedFields(tipsWith(0, { ...TIPS[0], count: 1 })), 0),
    twin: run(
      {
        ...checkedFields(),
        choice: { pullRequest: 7, head: objectId('head'), contract: objectId('contract', 64) },
        counts: Object.fromEntries(RECORD_REFS.map((ref) => [ref, 1])),
      },
      0,
    ),
  },
  {
    name: 'a tip without its commit',
    fault: run(checkedFields(tipsWith(1, { ref: RECORD_REFS[1] })), 0),
    twin: OK,
  },
  {
    name: 'every store empty, and a tip list that is no list',
    fault: run({ ...checkedFields(), tips: { list: EMPTY_STORES } }, 0),
    twin: run(checkedFields(EMPTY_STORES), 0),
  },
  { name: 'no tips', fault: run({ ...checkedFields(), tips: undefined }, 0), twin: OK },
];

const TEXT_PAIRS: readonly Pair[] = [
  {
    name: 'a doubled outcome key, the first one a refusal',
    fault: {
      exit: 0,
      text: replaced(
        CHECKED_TEXT,
        '"outcome":"checked"',
        '"outcome":"refused","outcome":"checked"',
      ),
    },
    twin: OK,
  },
  {
    name: 'a doubled ref key in a tip',
    fault: {
      exit: 0,
      text: replaced(
        CHECKED_TEXT,
        `{"ref":"${RECORD_REFS[0]}"`,
        `{"ref":"refs/temrax/reports","ref":"${RECORD_REFS[0]}"`,
      ),
    },
    twin: OK,
  },
  { name: 'a line that is not JSON', fault: { exit: 0, text: `${CHECKED}\n` }, twin: OK },
  { name: 'an empty text', fault: { exit: 0, text: '' }, twin: OK },
  { name: 'a JSON list', fault: { exit: 0, text: `[${CHECKED_TEXT.trimEnd()}]\n` }, twin: OK },
  {
    name: 'a checked answer of another command',
    fault: run({ ...checkedFields(), command: 'review' }, 0),
    twin: OK,
  },
  {
    name: 'a checked answer of another subcommand',
    fault: run({ ...checkedFields(), subcommand: 'accept' }, 0),
    twin: OK,
  },
  {
    name: 'a checked answer without its subcommand',
    fault: run({ ...checkedFields(), subcommand: undefined }, 0),
    twin: OK,
  },
  { name: 'another outcome', fault: run({ ...checkedFields(), outcome: 'Checked' }, 0), twin: OK },
  {
    name: 'the answer followed by another line',
    fault: { exit: 0, text: `${CHECKED_TEXT}{"progress":1}\n` },
    twin: { exit: 0, text: `{"progress":1}\n${CHECKED_TEXT}` },
  },
  {
    name: 'the answer before a line that is not JSON, neither with a final line end',
    fault: { exit: 0, text: `${CHECKED_TEXT}not an answer` },
    twin: { exit: 0, text: `not an answer\n${CHECKED_TEXT.trimEnd()}` },
  },
  {
    name: 'the answer followed by an empty line',
    fault: { exit: 0, text: `${CHECKED_TEXT}\n` },
    twin: OK,
  },
];

/** An earlier pin's answer: the four refs besides the approvals ref. */
const EARLIER_TIPS = TIPS.filter((tip) => tip.ref !== 'refs/temrax/approvals');
const EARLIER_PAIRS: readonly Pair[] = [
  {
    name: 'the approvals ref after the others, five tips',
    fault: run(checkedFields([...EARLIER_TIPS, TIPS[0]]), 0),
    twin: run(checkedFields(EARLIER_TIPS), 0),
  },
  {
    name: 'four tips that leave out another ref than the approvals ref',
    fault: run(checkedFields(TIPS.filter((tip) => tip.ref !== 'refs/temrax/results')), 0),
    twin: run(checkedFields(EARLIER_TIPS), 0),
  },
  {
    name: 'three tips',
    fault: run(checkedFields(EARLIER_TIPS.slice(1)), 0),
    twin: OK,
  },
];

const PAIRS: readonly Pair[] = [
  ...EXIT_PAIRS,
  ...REFUSAL_PAIRS,
  ...TIP_PAIRS,
  ...TEXT_PAIRS,
  ...EARLIER_PAIRS,
];

/** Lines step 6 leaves open: the real answer is reported, not judged. */
const PROBES: readonly { readonly name: string; readonly run: RecordsRun }[] = [
  {
    name: 'a checked line that names no exit',
    run: run({ ...checkedFields(), exit: undefined }, 0),
  },
  {
    name: "the command line's refusal line that names no exit",
    run: run(
      { ...commandLineRefusal('invalid_option'), exit: undefined },
      COMMAND_LINE_REFUSAL_EXIT,
    ),
  },
  {
    name: 'the checked answer with a CRLF line end',
    run: { exit: 0, text: `${CHECKED_TEXT.trimEnd()}\r\n` },
  },
];

function describeAnswer(answer: Answer | Observed): string {
  if ('tips' in answer) return 'tips';
  if ('thrown' in answer) return `thrown ${String(answer.thrown)}`;
  return 'reason' in answer
    ? `${String(answer.code)} ${String(answer.reason)}`
    : String(answer.code);
}

test('the launcher lists the five record refs in the hook order', () => {
  assert.deepEqual(PUBLISHED_REFS, RECORD_REFS);
});

describe('records answer: each fault beside its twin', () => {
  for (const pair of PAIRS) {
    test(`fault: ${pair.name}`, () => {
      const expected = expectedAnswer(pair.fault);
      assert.notDeepEqual(expected, expectedAnswer(pair.twin), 'the twin must differ');
      assert.deepEqual(actualAnswer(pair.fault), expected);
    });
    test(`twin: ${pair.name}`, () => {
      const expected = expectedAnswer(pair.twin);
      assert.notDeepEqual(expected, UNREADABLE, 'the twin must be readable');
      assert.deepEqual(actualAnswer(pair.twin), expected);
    });
  }
});

describe('records answer: lines step 6 leaves open, reported only', () => {
  for (const probe of PROBES) {
    test(probe.name, (t: TestContext) => {
      const oracle = describeAnswer(expectedAnswer(probe.run));
      t.diagnostic(`oracle: ${oracle}; launcher: ${describeAnswer(actualAnswer(probe.run))}`);
    });
  }
});
