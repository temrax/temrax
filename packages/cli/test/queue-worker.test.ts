import assert from 'node:assert/strict';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { identifyStep } from '@temrax/core/evidence';
import { nodePartStep, nodeRunner, nodeTestCommand } from '@temrax/runner-node';
import { basePlan, executionParts } from '@temrax/verify';
import { BASE } from '../../verify/test/support/history.ts';
import { testStep, toyProfile } from '../../verify/test/support/world.ts';
import { partReportArguments, partRules } from '../src/queue-parts.ts';
import { reportArguments } from '../src/verify-reports.ts';

const members = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'];
const report = '.temrax/reports/node.xml';
const source = identifyStep(
  testStep('a', {
    runner: 'node',
    testKind: 'node',
    members,
    outputs: [report],
    command: nodeTestCommand(members, report),
  }),
);
const files = members.slice(0, 8);
const part = nodePartStep(source, files, 2)!;
const runner = nodeRunner({ root: '.' });

test('a large Node part carries a portable ceiling and refuses a different limit', () => {
  assert.deepEqual(part.command.args, [
    '--test',
    '--test-concurrency=5',
    '--test-reporter=junit',
    '--test-reporter-destination=.temrax/reports/node-part-2.xml',
    '--',
    ...files,
  ]);
  assert.equal(runner.qualify(part).outcome, 'qualified');
  const args = [...part.command.args];
  args[1] = '--test-concurrency=7';
  const changed = { ...part, command: { ...part.command, args } };
  assert.equal(runner.qualify(changed).outcome, 'blocked');
});

function obligation(step: typeof part) {
  return {
    step,
    qualification: runner.qualify(step),
    report: { path: step.outputs[0]!, stdout: false },
  };
}

test('a worker can lower the limit without changing the plan, files or private reporter', () => {
  const root = join('private', 'run 1');
  const expected = nodePartStep(source, files, 2);
  for (const [cores, lanes] of [
    [1, 1],
    [2, 1],
    [4, 3],
    [8, 5],
    [64, 5],
  ] as const) {
    assert.deepEqual(partReportArguments(root, obligation(part), cores), [
      '--test',
      '--test-concurrency=' + lanes,
      '--test-reporter=junit',
      '--test-reporter-destination=' + join(root, '.temrax', 'reports', 'node-part-2.xml'),
      '--',
      ...files,
    ]);
    assert.deepEqual(part, expected);
  }
  const small = nodePartStep(source, files.slice(0, 2), 1)!;
  assert.equal(partReportArguments(root, obligation(small), 8)?.[1], '--test-concurrency=3');
  assert.equal(
    partReportArguments(root, obligation(part))?.[1],
    '--test-concurrency=' + Math.min(5, Math.max(1, Math.floor(availableParallelism() * 0.75))),
  );
});

test('dispatch cannot turn a modified part command into a valid one', () => {
  const original = obligation(part);
  for (const value of ['3', '7', '5x']) {
    const args = [...part.command.args];
    args[1] = '--test-concurrency=' + value;
    const changed = { ...part, command: { ...part.command, args } };
    assert.equal(partReportArguments('.', { ...original, step: changed }, 4), null);
  }
  assert.equal(partReportArguments('.', { ...original, report: null }, 8), null);
  assert.equal(partReportArguments('.', obligation(source), 8), null);
  assert.deepEqual(reportArguments('.', obligation(source)), [
    '--test',
    '--test-reporter=junit',
    '--test-reporter-destination=' + join('.temrax', 'reports', 'node.xml'),
    '--',
    ...members,
  ]);
});

test('splitting preserves the selected files once, including across different worker sizes', () => {
  const original = basePlan({
    base: BASE,
    configuration: { digest: toyProfile, unknownPolicy: 'broad' },
    adapter: { name: 'node', version: 1 },
    changed: [],
    unknown: [],
    groups: [{ group: 'suite', steps: [source] }],
  });
  const split = (last: string[]) => executionParts(original, [source.id], [files, last], partRules);
  const approved = split(['i'])!;
  assert.deepEqual(approved.execution.steps.flatMap((step) => step.members).sort(), members);
  for (const step of approved.execution.steps) {
    assert.ok(partReportArguments('.', obligation(step), 4));
    assert.ok(partReportArguments('.', obligation(step), 8));
  }
  assert.deepEqual(split(['i']), approved);
  assert.equal(split(['h', 'i']), null);
  assert.equal(split(['h']), null);
  assert.equal(executionParts(original, [source.id], [files.slice(0, 7), ['i']], partRules), null);
});
