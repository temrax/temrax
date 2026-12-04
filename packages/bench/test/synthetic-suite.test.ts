// The public synthetic suite (REQ-BENCH-005): its inventory against the suite's own files and task
// documents, and the plan the `python` stack adapter gives for it (claim 14: a plan without
// Playwright). Reads the suite in place and writes nothing; the real run through the installed
// adapter and the supervisor is the entry layer's test (`packages/cli/test/synthetic-suite.test.ts`).
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { pytestRunner } from '@temrax/runner-pytest';
import {
  parseStackRequest,
  stackRequestText,
  type StackOperation,
  type StackRequest,
} from '@temrax/schema/stack-protocol';
import { validateTask } from '@temrax/suite-format';
import { pythonStack } from '@temrax/stack-python';
import { basePlan } from '@temrax/verify';

const suite = fileURLToPath(new URL('../synthetic/', import.meta.url));
const tree = 'f'.repeat(40);

interface InventoryTask {
  readonly id: string;
  readonly oracle: string;
  readonly cases: readonly string[];
}

/** The hand-written case inventory, read exactly: its keys, its forms, no case twice. */
function readInventory(): readonly InventoryTask[] {
  const document: unknown = JSON.parse(readFileSync(join(suite, 'inventory.json'), 'utf8'));
  assert.ok(typeof document === 'object' && document !== null && !Array.isArray(document));
  assert.deepEqual(Object.keys(document).sort(), [
    'runner',
    'schemaVersion',
    'stack',
    'suite',
    'tasks',
  ]);
  const { schemaVersion, suite: name, stack, runner, tasks } = document as Record<string, unknown>;
  assert.deepEqual([schemaVersion, name, stack, runner], [1, 'synthetic', 'python', 'pytest']);
  assert.ok(Array.isArray(tasks));
  for (const task of tasks as unknown[]) {
    assert.ok(typeof task === 'object' && task !== null);
    assert.deepEqual(Object.keys(task).sort(), ['cases', 'id', 'oracle']);
    const { id, oracle, cases } = task as Record<string, unknown>;
    assert.ok(typeof id === 'string' && /^[a-z][a-z0-9-]*$/u.test(id));
    assert.ok(typeof oracle === 'string');
    assert.ok(Array.isArray(cases) && cases.length > 0);
    assert.ok(
      cases.every((entry) => typeof entry === 'string' && /^[A-Za-z_][\w:[\]-]*$/u.test(entry)),
    );
    assert.equal(new Set(cases).size, cases.length);
  }
  return tasks as InventoryTask[];
}

/** Every file of the suite, as POSIX paths below the suite folder, sorted. */
function suiteFiles(): string[] {
  return readdirSync(suite, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(suite, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .sort();
}

test('the suite holds three to five tasks, each with contract, initial state, reference and oracle', () => {
  const tasks = readInventory();
  assert.ok(tasks.length >= 3 && tasks.length <= 5);
  assert.deepEqual(
    tasks.map((task) => task.id),
    ['pantry-ledger', 'tea-timer', 'trail-slug'],
  );
  const expected = ['README.md', 'inventory.json', 'pyproject.toml'];
  for (const task of tasks) {
    const { agent, assessment } = validateTask(
      readFileSync(join(suite, task.id, 'agent.json'), 'utf8'),
      readFileSync(join(suite, task.id, 'assessment.json'), 'utf8'),
    );
    // The contract is the agent's input; the documents name the folders of the task.
    assert.equal(agent.id, task.id);
    assert.equal(agent.kind, 'SHIP');
    assert.equal(agent.initialState, `${task.id}-initial`);
    assert.ok(agent.input.length > 200);
    assert.ok(assessment.kind === 'SHIP');
    assert.equal(assessment.reference, `${task.id}-reference`);
    assert.ok(assessment.oracle.mode === 'quality');
    assert.equal(assessment.oracle.check, `${task.id}-oracle`);
    const module = task.id.replaceAll('-', '_');
    assert.equal(task.oracle, `${task.id}/oracle/test_${module}.py`);
    expected.push(
      `${task.id}/agent.json`,
      `${task.id}/assessment.json`,
      `${task.id}/initial/${module}.py`,
      `${task.id}/oracle/test_${module}.py`,
      `${task.id}/reference/${module}.py`,
    );
  }
  // Nothing else is part of the suite: no link, no other file.
  assert.deepEqual(suiteFiles(), expected.sort());
});

test('every hand-listed case is a test of its oracle file, and every test is listed', () => {
  for (const task of readInventory()) {
    const source = readFileSync(join(suite, task.oracle), 'utf8');
    // Test functions (top level or in a test class) by name; parameterized ones with their IDs.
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
    readInventory().reduce((total, task) => total + task.cases.length, 0),
    47,
  );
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
  const described = ask('describe', {});
  assert.deepEqual(described.runners, [{ runner: 'pytest', runnerVersion: 1 }]);
  assert.deepEqual(described.fixed, []);
  const changed = ['tea-timer/reference/tea_timer.py'];
  const affected = ask('affected', { changed });
  assert.deepEqual(affected.groups, [
    {
      group: 'pytest',
      members: readInventory()
        .map((task) => task.oracle)
        .sort(),
    },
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
