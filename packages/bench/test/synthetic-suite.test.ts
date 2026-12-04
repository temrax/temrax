// The public synthetic suite (REQ-BENCH-005): the suite read exactly by `readSyntheticSuite` (its
// files, task documents, asset table and hand inventory), refused copies of it, and the plan the
// `python` stack adapter gives for it (claim 14: a plan without Playwright). Reads the suite in
// place; the refused copies live in the test's own folder. The real run through the installed
// adapter and the supervisor is the entry layer's test (`packages/cli/test/synthetic-suite.test.ts`).
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { copySyntheticSuite, readSyntheticSuite, SyntheticRefusal } from '@temrax/bench/synthetic';
import { pytestRunner } from '@temrax/runner-pytest';
import {
  parseStackRequest,
  stackRequestText,
  type StackOperation,
  type StackRequest,
} from '@temrax/schema/stack-protocol';
import { pythonStack } from '@temrax/stack-python';
import { basePlan } from '@temrax/verify';

const suite = fileURLToPath(new URL('../synthetic/', import.meta.url));
const tree = 'f'.repeat(40);

test('the suite holds three tasks, each with contract, initial state, reference and oracle', () => {
  const read = readSyntheticSuite(suite);
  assert.deepEqual(
    read.tasks.map((task) => task.id),
    ['pantry-ledger', 'tea-timer', 'trail-slug'],
  );
  for (const task of read.tasks) {
    // The contract is the agent's input; the documents' identifiers resolve to the task's folders.
    assert.ok(task.agent.input.length > 200);
    assert.deepEqual(task.folders, {
      initial: `${task.id}/initial`,
      reference: `${task.id}/reference`,
      oracle: `${task.id}/oracle`,
    });
  }
  assert.equal(read.files.length, 3 + 5 * read.tasks.length);
});

test('every hand-listed case is a test of its oracle file, and every test is listed', () => {
  const { tasks } = readSyntheticSuite(suite);
  for (const task of tasks) {
    const source = readFileSync(join(suite, task.oracle), 'utf8');
    // Test functions (top level or in the one test class) by name; parameterized ones with IDs.
    const functions = [...source.matchAll(/^( {4})?def (test_\w+)\(/gmu)].map((match) => ({
      name: match[2]!,
      inClass: match[1] !== undefined,
    }));
    const classes = [...source.matchAll(/^class (Test\w+):/gmu)].map((match) => match[1]!);
    assert.ok(classes.length <= 1, 'one test class at most per oracle file');
    const listed = new Set(task.cases.map((entry) => entry.replace(/\[[^\]]*\]$/u, '')));
    const named = new Set(
      functions.map(({ name, inClass }) => (inClass ? `${classes[0]}::${name}` : name)),
    );
    assert.deepEqual([...listed].sort(), [...named].sort(), task.oracle);
  }
  assert.equal(
    tasks.reduce((total, task) => total + task.cases.length, 0),
    47,
  );
});

/** A folder of the test's own with a canary file in it. */
function ownFolder(t: TestContext): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-synthetic-refused-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'canary.txt'), 'untouched');
  return root;
}

/**
 * A copy of the suite at `source` in the test's own folder, changed by `change`: the source is read
 * and accepted first, and only its listed files are copied, so no change can reach outside the copy.
 */
function changedCopy(t: TestContext, change: (copy: string) => void, source = suite) {
  const read = readSyntheticSuite(source);
  const root = ownFolder(t);
  const copy = join(root, 'suite');
  copySyntheticSuite(read, copy);
  change(copy);
  return { root, copy };
}
const refusal = (code: string) => (error: unknown) =>
  error instanceof SyntheticRefusal && error.code === code;
const editJson = (path: string, edit: (value: Record<string, any>) => void) => {
  const value = JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>;
  edit(value);
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
};

test('a copy of the suite with a link, an extra or a missing file is refused', (t) => {
  // An unchanged copy reads: the valid twin.
  assert.equal(readSyntheticSuite(changedCopy(t, () => {}).copy).tasks.length, 3);
  // A reference file replaced by a link to a file outside the suite.
  const linked = changedCopy(t, (copy) => {
    const file = join(copy, 'tea-timer', 'reference', 'tea_timer.py');
    unlinkSync(file);
    symlinkSync(join(copy, '..', 'canary.txt'), file, 'file');
  });
  assert.throws(() => readSyntheticSuite(linked.copy), refusal('not_regular'));
  // A folder link: the whole reference folder elsewhere.
  const folder = changedCopy(t, (copy) => {
    rmSync(join(copy, 'trail-slug', 'reference'), { recursive: true });
    symlinkSync(
      join(copy, 'trail-slug', 'initial'),
      join(copy, 'trail-slug', 'reference'),
      'junction',
    );
  });
  assert.throws(() => readSyntheticSuite(folder.copy), refusal('not_regular'));
  const extra = changedCopy(t, (copy) => writeFileSync(join(copy, 'tea-timer', 'notes.txt'), 'x'));
  assert.throws(() => readSyntheticSuite(extra.copy), refusal('unexpected_files'));
  const missing = changedCopy(t, (copy) => unlinkSync(join(copy, 'pyproject.toml')));
  assert.throws(() => readSyntheticSuite(missing.copy), refusal('unexpected_files'));
  assert.throws(() => readSyntheticSuite(join(extra.root, 'absent')), refusal('not_regular'));
});

test('a source suite with a link is refused before anything is copied or changed', (t) => {
  // The inventory of a source suite links to a valid inventory outside it.
  const { root, copy: source } = changedCopy(t, (copy) => {
    const outside = join(copy, '..', 'outside-inventory.json');
    writeFileSync(outside, readFileSync(join(copy, 'inventory.json')));
    unlinkSync(join(copy, 'inventory.json'));
    symlinkSync(outside, join(copy, 'inventory.json'), 'file');
  });
  const before = readFileSync(join(root, 'outside-inventory.json'), 'utf8');
  assert.throws(
    () =>
      changedCopy(
        t,
        (copy) => editJson(join(copy, 'inventory.json'), (v) => (v['stack'] = 'node')),
        source,
      ),
    refusal('not_regular'),
  );
  assert.equal(readFileSync(join(root, 'outside-inventory.json'), 'utf8'), before);
});

test('a suite root that is a link is refused, with or without a trailing separator', (t) => {
  const { root, copy } = changedCopy(t, () => {});
  const link = join(root, 'linked-suite');
  symlinkSync(copy, link, 'junction');
  for (const path of [link, link + sep, link + '/'])
    assert.throws(() => readSyntheticSuite(path), refusal('not_regular'), path);
  // The valid twin: the same folder named directly, with a trailing separator too.
  assert.equal(readSyntheticSuite(copy + sep).root, copy);
});

test('a copy holds the suite’s files with the reference or the initial state in place', (t) => {
  const read = readSyntheticSuite(suite);
  const root = ownFolder(t);
  copySyntheticSuite(read, join(root, 'reference'));
  assert.deepEqual(readSyntheticSuite(join(root, 'reference')).files, read.files);
  copySyntheticSuite(read, join(root, 'initial'), 'initial');
  for (const task of read.tasks) {
    const module = task.id.replaceAll('-', '_');
    assert.equal(
      readFileSync(join(root, 'initial', task.folders.reference, `${module}.py`), 'utf8'),
      readFileSync(join(suite, task.folders.initial, `${module}.py`), 'utf8'),
    );
    assert.throws(() => readFileSync(join(root, 'initial', task.folders.initial, `${module}.py`)));
  }
  // An existing destination is never written into.
  assert.throws(() => copySyntheticSuite(read, join(root, 'reference')));
});

test('an inventory or task document out of its form, or an unresolved asset, is refused', (t) => {
  const inventory = (copy: string) => join(copy, 'inventory.json');
  const cases: [string, (copy: string) => void][] = [
    // A task identifier that climbs out of the suite: refused before any path is used.
    [
      'invalid_inventory',
      (copy) => editJson(inventory(copy), (v) => (v['tasks'][0].id = '../../victim')),
    ],
    [
      'invalid_inventory',
      (copy) =>
        editJson(inventory(copy), (v) => (v['tasks'][1].oracle = 'tea-timer/oracle/other.py')),
    ],
    [
      'invalid_inventory',
      (copy) => editJson(inventory(copy), (v) => v['tasks'][2].cases.push('test_x; rm')),
    ],
    [
      'invalid_inventory',
      (copy) => editJson(inventory(copy), (v) => v['tasks'][2].cases.push(v['tasks'][2].cases[0])),
    ],
    ['invalid_inventory', (copy) => editJson(inventory(copy), (v) => (v['extra'] = true))],
    ['invalid_inventory', (copy) => editJson(inventory(copy), (v) => (v['stack'] = 'node'))],
    [
      'invalid_inventory',
      (copy) => editJson(inventory(copy), (v) => (v['tasks'] = v['tasks'].slice(0, 2))),
    ],
    ['invalid_inventory', (copy) => writeFileSync(inventory(copy), '{')],
    // The asset table: another task's folder, a folder of the wrong part, an unused asset.
    [
      'unresolved_asset',
      (copy) =>
        editJson(
          inventory(copy),
          (v) => (v['assets']['tea-timer-reference'] = 'trail-slug/reference'),
        ),
    ],
    [
      'unresolved_asset',
      (copy) =>
        editJson(
          inventory(copy),
          (v) => (v['assets']['tea-timer-reference'] = 'tea-timer/initial'),
        ),
    ],
    [
      'unresolved_asset',
      (copy) =>
        editJson(inventory(copy), (v) => (v['assets']['tea-timer-spare'] = 'tea-timer/oracle')),
    ],
    [
      'unresolved_asset',
      (copy) =>
        editJson(
          join(copy, 'tea-timer', 'agent.json'),
          (v) => (v['initialState'] = 'tea-timer-reference'),
        ),
    ],
    // Documents the suite format refuses, or another task's.
    [
      'invalid_task',
      (copy) =>
        editJson(join(copy, 'tea-timer', 'assessment.json'), (v) => (v['id'] = 'trail-slug')),
    ],
    [
      'invalid_task',
      (copy) => editJson(join(copy, 'tea-timer', 'agent.json'), (v) => (v['schemaVersion'] = 2)),
    ],
  ];
  for (const [code, change] of cases) {
    const { root, copy } = changedCopy(t, change);
    assert.throws(() => readSyntheticSuite(copy), refusal(code), code);
    assert.equal(readFileSync(join(root, 'canary.txt'), 'utf8'), 'untouched');
  }
});

function ask<K extends StackOperation>(
  operation: K,
  input: Extract<StackRequest, { operation: K }>['input'],
) {
  const stack = pythonStack({ root: suite, runners: [pytestRunner({ root: suite })] });
  const request = parseStackRequest(stackRequestText<K>(operation, tree, input as never));
  const answer = stack.answer(request as Extract<StackRequest, { operation: K }>);
  if (answer.outcome !== 'answered') return assert.fail(`${operation} refused`);
  return answer.output;
}

test('the plan of the suite on the second stack holds no Playwright and no capture step', () => {
  const { tasks } = readSyntheticSuite(suite);
  const described = ask('describe', {});
  assert.deepEqual(described.runners, [{ runner: 'pytest', runnerVersion: 1 }]);
  assert.deepEqual(described.fixed, []);
  const changed = ['tea-timer/reference/tea_timer.py'];
  const affected = ask('affected', { changed });
  assert.deepEqual(affected.groups, [
    { group: 'pytest', members: tasks.map((task) => task.oracle).sort() },
  ]);
  const { steps } = ask('steps', { groups: affected.groups });
  const plan = basePlan({
    base: '0'.repeat(40),
    configuration: { digest: '1'.repeat(64), unknownPolicy: 'broad' },
    adapter: { name: described.adapter, version: described.adapterVersion },
    changed,
    unknown: affected.unknown,
    groups: [{ group: 'pytest', steps: steps.map((entry) => entry.step) }],
  });
  assert.equal(plan.selection, 'complete');
  assert.deepEqual(
    plan.steps.map((step) => [
      step.class,
      step.runner,
      step.testKind,
      step.needs.capture,
      step.command.tool,
    ]),
    [['test', 'pytest', 'pytest', false, 'python']],
  );
  assert.ok(!JSON.stringify(plan).toLowerCase().includes('playwright'));
});
