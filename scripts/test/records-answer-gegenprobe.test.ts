// Counter-test of the launcher's reading of the records command's answer, with an oracle written
// from the design note alone (vcs-github, "The launcher of the own gate", step 6): the last line is
// read exactly; exit 0, `checked`, and exactly the four record refs of the pre-push hook's list in
// order, each with an object ID or `null`, answer the tips; a refusal of the command is
// `records_refused` with its reason code; anything else is `answer_unreadable`.
//
// The note names what the line holds but not its key names. The CLI guide gives every answer line
// `command`, `subcommand` and `exit`; the published records note names the tips `{ ref, commit }`.
// The key that carries `checked`, the key of the tips list, and the refusal's key, reason shape and
// exit are found once, below, as the first candidate form whose plain checked answer and plain
// refusal the launcher reads; every expectation after that comes from the oracle alone.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, test, type TestContext } from 'node:test';

import { PUBLISHED_REFS, readRecordsAnswer, type RecordsRun } from '../pinned-gate.ts';

// ---- The oracle, from the documentation alone ----

/** The four record refs of the pre-push hook's list, in its order. */
const RECORD_REFS: readonly string[] = [
  'refs/temrax/choices',
  'refs/temrax/contracts',
  'refs/temrax/results',
  'refs/temrax/verdicts',
];
const COMMAND = 'gate';
const SUBCOMMAND = 'records';
const CHECKED = 'checked';
/** A Git object ID: SHA-1 or SHA-256, in Git's lowercase hex. */
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
/** A reason code in the CLI's form: lowercase words joined by `_`. */
const REASON_CODE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/u;

interface Tip {
  readonly ref: string;
  readonly commit: string | null;
}

type Answer =
  | { readonly tips: readonly Tip[] }
  | { readonly code: 'records_refused'; readonly reason: string }
  | { readonly code: 'answer_unreadable' };

const UNREADABLE: Answer = { code: 'answer_unreadable' };

/** The key names the line uses, and how it carries a reason code; the note leaves them open. */
interface AnswerForm {
  readonly outcomeKey: string;
  readonly tipsKey: string;
  readonly withExit: boolean;
  readonly refusedValue: string;
  readonly reasonKey: string;
  /** The reason code as the value itself, or as the `code` of an object. */
  readonly reasonShape: 'text' | 'object';
  readonly refusedExit: number;
}

/** The last line of the text; a final line end closes the line before it. */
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

/** Exactly the four refs in order, each `{ ref, commit }` with an object ID or null. */
function readTips(value: unknown): Answer {
  if (!Array.isArray(value) || value.length !== RECORD_REFS.length) return UNREADABLE;
  const tips: Tip[] = [];
  for (const [index, tip] of value.entries()) {
    if (!isObject(tip)) return UNREADABLE;
    const keys = Object.keys(tip).sort();
    if (keys.length !== 2 || keys[0] !== 'commit' || keys[1] !== 'ref') return UNREADABLE;
    const ref = RECORD_REFS[index];
    if (ref === undefined || tip['ref'] !== ref) return UNREADABLE;
    const commit = tip['commit'];
    if (commit !== null && (typeof commit !== 'string' || !OBJECT_ID.test(commit))) {
      return UNREADABLE;
    }
    tips.push({ ref, commit });
  }
  return { tips };
}

/** The answer step 6 expects for a run's text and exit. */
function expectedAnswer(run: RecordsRun, form: AnswerForm): Answer {
  const line = lastLine(run.text);
  if (hasDoubledKey(line)) return UNREADABLE;
  let answer: unknown;
  try {
    answer = JSON.parse(line);
  } catch {
    return UNREADABLE;
  }
  if (!isObject(answer) || answer['command'] !== COMMAND || answer['subcommand'] !== SUBCOMMAND) {
    return UNREADABLE;
  }
  // The line reports the command's own exit; one that disagrees is not its answer.
  if (form.withExit && answer['exit'] !== run.exit) return UNREADABLE;
  const outcome = answer[form.outcomeKey];
  if (outcome === CHECKED) return run.exit === 0 ? readTips(answer[form.tipsKey]) : UNREADABLE;
  // A refusal carries its reason code; a refusal without one is not read as a refusal.
  const reason = reasonCodeOf(answer[form.reasonKey], form);
  const isRefusal = outcome === form.refusedValue && run.exit !== null && run.exit !== 0;
  return isRefusal && reason !== undefined ? { code: 'records_refused', reason } : UNREADABLE;
}

function reasonCodeOf(value: unknown, form: AnswerForm): string | undefined {
  const code = form.reasonShape === 'text' ? value : isObject(value) ? value['code'] : undefined;
  return typeof code === 'string' && REASON_CODE.test(code) ? code : undefined;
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

const TIPS: readonly Tip[] = [
  { ref: RECORD_REFS[0] ?? '', commit: objectId('choices') },
  { ref: RECORD_REFS[1] ?? '', commit: null },
  { ref: RECORD_REFS[2] ?? '', commit: objectId('results') },
  { ref: RECORD_REFS[3] ?? '', commit: objectId('verdicts') },
];

function line(fields: Readonly<Record<string, unknown>>): string {
  return `${JSON.stringify(fields)}\n`;
}

function checkedFields(form: AnswerForm, tips: readonly unknown[]): Record<string, unknown> {
  return {
    command: COMMAND,
    subcommand: SUBCOMMAND,
    ...(form.withExit ? { exit: 0 } : {}),
    [form.outcomeKey]: CHECKED,
    [form.tipsKey]: tips,
  };
}

/** A refusal line's fields; `reason` is the raw value, absent when undefined. */
function refusedFields(form: AnswerForm, reason: unknown, exit: number): Record<string, unknown> {
  return {
    command: COMMAND,
    subcommand: SUBCOMMAND,
    ...(form.withExit ? { exit } : {}),
    [form.outcomeKey]: form.refusedValue,
    [form.reasonKey]: reason,
  };
}

/** A reason in the form's shape. */
function reasonValue(form: AnswerForm, code: string): unknown {
  return form.reasonShape === 'text' ? code : { code };
}

function isReadAs(run: RecordsRun, expected: Answer): boolean {
  try {
    assert.deepEqual(actualAnswer(run), expected);
    return true;
  } catch {
    return false;
  }
}

/** Finds the key names among the CLI's usual ones: the first form whose plain answers read. */
function findAnswerForm(): AnswerForm | undefined {
  for (const withExit of [true, false]) {
    for (const outcomeKey of ['status', 'outcome', 'state', 'answer']) {
      for (const tipsKey of ['tips', 'refs', 'records']) {
        const checked = { outcomeKey, tipsKey, withExit };
        const unused = { refusedValue: '', reasonKey: '', reasonShape: 'text' as const };
        const text = line(checkedFields({ ...checked, ...unused, refusedExit: 0 }, TIPS));
        if (!isReadAs({ exit: 0, text }, { tips: TIPS })) continue;
        for (const refusedValue of ['refused', 'blocked']) {
          for (const reasonKey of ['reason', 'code', 'cause']) {
            for (const reasonShape of ['text', 'object'] as const) {
              for (const refusedExit of [3, 2, 1]) {
                const form = { ...checked, refusedValue, reasonKey, reasonShape, refusedExit };
                const reason = reasonValue(form, 'store_refused');
                const refused = line(refusedFields(form, reason, refusedExit));
                const expected: Answer = { code: 'records_refused', reason: 'store_refused' };
                if (isReadAs({ exit: refusedExit, text: refused }, expected)) return form;
              }
            }
          }
        }
      }
    }
  }
  return undefined;
}

const FOUND_FORM = findAnswerForm();

// ---- Cases: each fault beside its twin ----

interface Pair {
  readonly name: string;
  readonly fault: RecordsRun;
  readonly twin: RecordsRun;
}

function withTips(form: AnswerForm, tips: readonly unknown[]): string {
  return line(checkedFields(form, tips));
}

function replaced(text: string, from: string, to: string): string {
  const parts = text.split(from);
  assert.equal(parts.length, 2, `exactly one ${from} in ${text}`);
  return parts.join(to);
}

function pairsFor(form: AnswerForm): Pair[] {
  const checked = withTips(form, TIPS);
  const ok: RecordsRun = { exit: 0, text: checked };
  const refusal = (reason: unknown, exit = form.refusedExit): string =>
    line(refusedFields(form, reason, exit));
  const tipAt = (index: number, tip: unknown): unknown[] =>
    TIPS.map((entry, at) => (at === index ? tip : entry));
  const outcomeEntry = `"${form.outcomeKey}":"${CHECKED}"`;
  const emptyStores = RECORD_REFS.map((ref) => ({ ref, commit: null }));
  const pairs: Pair[] = [
    { name: 'the checked answer with exit 1', fault: { exit: 1, text: checked }, twin: ok },
    { name: 'the checked answer with no exit', fault: { exit: null, text: checked }, twin: ok },
    {
      name: 'a refusal without a reason',
      fault: { exit: form.refusedExit, text: refusal(undefined) },
      twin: { exit: form.refusedExit, text: refusal(reasonValue(form, 'store_refused')) },
    },
    {
      name: 'a refusal whose reason is free text',
      fault: { exit: form.refusedExit, text: refusal(reasonValue(form, 'Choice conflict.')) },
      twin: { exit: form.refusedExit, text: refusal(reasonValue(form, 'choice_conflict')) },
    },
    {
      name: 'a refusal with exit 0',
      fault: { exit: 0, text: refusal(reasonValue(form, 'git_failed'), 0) },
      twin: { exit: form.refusedExit, text: refusal(reasonValue(form, 'git_failed')) },
    },
    {
      name: 'three refs, the verdicts missing',
      fault: { exit: 0, text: withTips(form, TIPS.slice(0, 3)) },
      twin: ok,
    },
    {
      name: 'five refs, the reports added',
      fault: {
        exit: 0,
        text: withTips(form, [...TIPS, { ref: 'refs/temrax/reports', commit: null }]),
      },
      twin: ok,
    },
    {
      name: 'a ref outside the list in place of the results',
      fault: {
        exit: 0,
        text: withTips(form, tipAt(2, { ref: 'refs/temrax/acceptances', commit: null })),
      },
      twin: ok,
    },
    {
      name: 'a ref whose name ends like the verdicts',
      fault: {
        exit: 0,
        text: withTips(form, tipAt(3, { ref: 'refs/heads/temrax/verdicts', commit: null })),
      },
      twin: ok,
    },
    {
      name: 'the refs reordered',
      fault: { exit: 0, text: withTips(form, [...TIPS].reverse()) },
      twin: ok,
    },
    {
      name: 'one ref twice in place of another',
      fault: { exit: 0, text: withTips(form, tipAt(1, TIPS[0])) },
      twin: ok,
    },
    {
      name: 'a commit that is a branch name',
      fault: { exit: 0, text: withTips(form, tipAt(0, { ref: RECORD_REFS[0], commit: 'main' })) },
      twin: ok,
    },
    {
      name: 'a commit of 39 hex digits',
      fault: {
        exit: 0,
        text: withTips(form, tipAt(0, { ref: RECORD_REFS[0], commit: objectId('x').slice(1) })),
      },
      twin: {
        exit: 0,
        text: withTips(form, tipAt(0, { ref: RECORD_REFS[0], commit: objectId('x', 64) })),
      },
    },
    {
      name: 'a commit with an algorithm prefix',
      fault: {
        exit: 0,
        text: withTips(form, tipAt(2, { ref: RECORD_REFS[2], commit: `sha1:${objectId('y')}` })),
      },
      twin: {
        exit: 0,
        text: withTips(form, tipAt(2, { ref: RECORD_REFS[2], commit: objectId('y') })),
      },
    },
    {
      name: 'an empty commit in place of null',
      fault: { exit: 0, text: withTips(form, tipAt(1, { ref: RECORD_REFS[1], commit: '' })) },
      twin: ok,
    },
    {
      name: 'a tip with another field',
      fault: {
        exit: 0,
        text: withTips(form, tipAt(0, { ...TIPS[0], records: 1 })),
      },
      twin: ok,
    },
    {
      name: 'a tip without its commit',
      fault: { exit: 0, text: withTips(form, tipAt(1, { ref: RECORD_REFS[1] })) },
      twin: ok,
    },
    {
      name: 'every store empty, and a tip list that is no list',
      fault: {
        exit: 0,
        text: line({ ...checkedFields(form, []), [form.tipsKey]: { list: emptyStores } }),
      },
      twin: { exit: 0, text: withTips(form, emptyStores) },
    },
    {
      name: 'a doubled outcome key, the first one a refusal',
      fault: {
        exit: 0,
        text: replaced(
          checked,
          outcomeEntry,
          `"${form.outcomeKey}":"${form.refusedValue}",${outcomeEntry}`,
        ),
      },
      twin: ok,
    },
    {
      name: 'a doubled ref key in a tip',
      fault: {
        exit: 0,
        text: replaced(
          checked,
          `{"ref":"${RECORD_REFS[0]}"`,
          `{"ref":"refs/temrax/reports","ref":"${RECORD_REFS[0]}"`,
        ),
      },
      twin: ok,
    },
    { name: 'a line that is not JSON', fault: { exit: 0, text: `${CHECKED}\n` }, twin: ok },
    { name: 'an empty text', fault: { exit: 0, text: '' }, twin: ok },
    { name: 'a JSON list', fault: { exit: 0, text: `[${checked.trimEnd()}]\n` }, twin: ok },
    {
      name: 'another command',
      fault: { exit: 0, text: line({ ...checkedFields(form, TIPS), command: 'review' }) },
      twin: ok,
    },
    {
      name: 'another subcommand',
      fault: { exit: 0, text: line({ ...checkedFields(form, TIPS), subcommand: 'accept' }) },
      twin: ok,
    },
    {
      name: 'no subcommand',
      fault: { exit: 0, text: line({ ...checkedFields(form, TIPS), subcommand: undefined }) },
      twin: ok,
    },
    {
      name: 'another outcome',
      fault: {
        exit: 0,
        text: line({ ...checkedFields(form, TIPS), [form.outcomeKey]: 'Checked' }),
      },
      twin: ok,
    },
    {
      name: 'the answer followed by another line',
      fault: { exit: 0, text: `${checked}{"progress":1}\n` },
      twin: { exit: 0, text: `{"progress":1}\n${checked}` },
    },
    {
      name: 'the answer after a line that is not JSON, without a final line end',
      fault: { exit: 0, text: `${checked.trimEnd()}\nnot an answer` },
      twin: { exit: 0, text: `not an answer\n${checked.trimEnd()}` },
    },
  ];
  if (form.withExit) {
    pairs.push(
      {
        name: "the line's exit 1 against the process's exit 0",
        fault: { exit: 0, text: line({ ...checkedFields(form, TIPS), exit: 1 }) },
        twin: ok,
      },
      {
        name: "a refusal whose line exit is not the process's",
        fault: {
          exit: form.refusedExit,
          text: refusal(reasonValue(form, 'stores_moved'), form.refusedExit + 1),
        },
        twin: { exit: form.refusedExit, text: refusal(reasonValue(form, 'stores_moved')) },
      },
    );
  }
  if (form.reasonShape === 'object') {
    // `store_refused` names the ref and the store's own reason beside its code.
    const details = { ref: RECORD_REFS[3], reason: 'store_broken' };
    pairs.push({
      name: "a refusal naming the ref and the store's reason, without its code",
      fault: { exit: form.refusedExit, text: refusal(details) },
      twin: { exit: form.refusedExit, text: refusal({ code: 'store_refused', ...details }) },
    });
  }
  return pairs;
}

/** Lines the note leaves open: the real answer is reported, not judged. */
function probesFor(form: AnswerForm): { readonly name: string; readonly run: RecordsRun }[] {
  const checked = withTips(form, TIPS);
  return [
    {
      name: 'the checked answer with another top-level field',
      run: { exit: 0, text: line({ ...checkedFields(form, TIPS), repository: 'owner/name' }) },
    },
    {
      name: 'the checked answer followed by an empty line',
      run: { exit: 0, text: `${checked}\n` },
    },
    {
      name: 'the checked answer with a CRLF line end',
      run: { exit: 0, text: `${checked.trimEnd()}\r\n` },
    },
    // The note names no exit for a refusal; the CLI guide's table has 1, 2 and 3.
    ...[1, 2, 3]
      .filter((exit) => exit !== form.refusedExit)
      .map((exit) => ({
        name: `a refusal with exit ${exit}`,
        run: {
          exit,
          text: line(refusedFields(form, reasonValue(form, 'configuration_unsupported'), exit)),
        },
      })),
  ];
}

function describeAnswer(answer: Answer | Observed): string {
  if ('tips' in answer) return 'tips';
  if ('thrown' in answer) return `thrown ${String(answer.thrown)}`;
  return 'reason' in answer
    ? `${String(answer.code)} ${String(answer.reason)}`
    : String(answer.code);
}

test('the launcher lists the four record refs in the hook order', () => {
  assert.deepEqual(PUBLISHED_REFS, RECORD_REFS);
});

test('the answer form is one of the CLI forms', (t: TestContext) => {
  assert.ok(FOUND_FORM, 'no candidate form reads a plain checked answer and a plain refusal');
  t.diagnostic(`form: ${JSON.stringify(FOUND_FORM)}`);
});

describe('records answer: each fault beside its twin', () => {
  const form = FOUND_FORM;
  if (form === undefined) return;
  for (const pair of pairsFor(form)) {
    test(`fault: ${pair.name}`, () => {
      const expected = expectedAnswer(pair.fault, form);
      assert.notDeepEqual(expected, expectedAnswer(pair.twin, form), 'the twin must differ');
      assert.deepEqual(actualAnswer(pair.fault), expected);
    });
    test(`twin: ${pair.name}`, () => {
      const expected = expectedAnswer(pair.twin, form);
      assert.notDeepEqual(expected, UNREADABLE, 'the twin must be readable');
      assert.deepEqual(actualAnswer(pair.twin), expected);
    });
  }
});

describe('records answer: lines the note leaves open, reported only', () => {
  const form = FOUND_FORM;
  if (form === undefined) return;
  for (const probe of probesFor(form)) {
    test(probe.name, (t: TestContext) => {
      const oracle = describeAnswer(expectedAnswer(probe.run, form));
      t.diagnostic(`oracle: ${oracle}; launcher: ${describeAnswer(actualAnswer(probe.run))}`);
    });
  }
});
