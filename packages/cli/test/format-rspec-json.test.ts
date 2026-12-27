// RSpec native JSON report reader (`packages/cli/src/commands/formats/rspec-json.ts`): real
// RSpec 3.13.7 fixtures (green, failures, syntax/load errors outside examples, pending, empty),
// command adapter verdicts, and fail-closed refusals for malformed JSON or contradicting totals.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { reportReader } from '../src/commands/formats/index.ts';
import { rspecJson } from '../src/commands/formats/rspec-json.ts';
import { UnreadableReport } from '../src/commands/formats/types.ts';
import { expectedReports, judgeReports } from '../src/commands/judge.ts';
import { command, runOnce, type ToolPlan } from './support/test-command.ts';

const saved = join(import.meta.dirname, 'fixtures', 'reports', 'ruby');
const readFixture = (name: string) => rspecJson(readFileSync(join(saved, name)));
const fixtureText = (name: string) => readFileSync(join(saved, name), 'utf8');
const asBytes = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8');
const plan = (value: ToolPlan) => ({ 'plan.json': JSON.stringify(value) });

function judgeRspec(bytes: Uint8Array) {
  const path = '{reports}/rspec.json';
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return judgeReports(
    {
      schemaVersion: 1,
      kind: 'command-reports',
      command: 'rspec',
      refusal: null,
      problems: [],
      exit: 0,
      process: { runner: 1, parent: 1, command: 1, startedAt: 0, endedAt: 0 },
      expected: [expectedReports({ files: path }, [])],
      reports: [{ path, size: bytes.byteLength, sha256 }],
    },
    rspecJson,
    () => bytes,
  );
}

test('reportReader registers rspec-json beside existing readers', () => {
  assert.equal(reportReader('rspec-json'), rspecJson);
  assert.ok(reportReader('go-json') !== null);
  assert.ok(reportReader('junit-xml') !== null);
  assert.ok(reportReader('jest-json') !== null);
  assert.ok(reportReader('trx') !== null);
  for (const unknown of ['rspec', '__proto__', 'toString', 'constructor'])
    assert.equal(reportReader(unknown), null, unknown);
});

test('real RSpec 3.13.7 JSON fixtures parse accurately across every outcome class', () => {
  const green = readFixture('rspec-green.json');
  assert.equal(green.length, 5);
  assert.ok(green.every((entry) => entry.outcome === 'passed'));

  const red = readFixture('rspec-red-failure.json');
  assert.equal(red.filter((entry) => entry.outcome === 'passed').length, 4);
  assert.deepEqual(
    red.filter((entry) => entry.outcome === 'failed').map((entry) => entry.id),
    ['Tax::Calculator#add_tax adds ten percent'],
  );

  const runtimeError = readFixture('rspec-runtime-error.json');
  assert.equal(runtimeError.filter((entry) => entry.outcome === 'passed').length, 4);
  assert.deepEqual(
    runtimeError.filter((entry) => entry.outcome === 'failed').map((entry) => entry.id),
    ['Billing::Invoice totals a single item'],
  );

  // Critical: syntax error leaves 2 passed examples and failure_count: 0, but outside errors > 0.
  const syntaxError = readFixture('rspec-syntax-error-spec.json');
  assert.equal(syntaxError.filter((entry) => entry.outcome === 'passed').length, 2);
  assert.deepEqual(
    syntaxError.filter((entry) => entry.outcome === 'failed'),
    [{ id: '(errors outside of examples)', outcome: 'failed' }],
  );

  // Load error: 0 examples, outside errors = 1 -> still produces a failed case.
  const loadError = readFixture('rspec-load-error-spec.json');
  assert.deepEqual(loadError, [{ id: '(errors outside of examples)', outcome: 'failed' }]);

  const hookError = readFixture('rspec-before-all-error.json');
  assert.equal(hookError.filter((entry) => entry.outcome === 'passed').length, 2);
  assert.deepEqual(
    hookError.filter((entry) => entry.outcome === 'failed').map((entry) => entry.id),
    ['Hook failure never runs'],
  );

  assert.deepEqual(readFixture('rspec-empty-suite.json'), []);

  const allPending = readFixture('rspec-all-pending.json');
  assert.equal(allPending.length, 3);
  assert.ok(allPending.every((entry) => entry.outcome === 'skipped'));

  const fixedPending = readFixture('rspec-fixed-pending.json');
  assert.deepEqual(fixedPending, [{ id: 'Fixed pending unexpectedly passes', outcome: 'failed' }]);

  const mixed = readFixture('rspec-mixed-pending.json');
  assert.equal(mixed.filter((entry) => entry.outcome === 'passed').length, 4);
  assert.equal(mixed.filter((entry) => entry.outcome === 'skipped').length, 1);

  // Direct judgeReports checks across passing, mixed, outside-error, empty, and all-pending fixtures.
  assert.deepEqual(judgeRspec(readFileSync(join(saved, 'rspec-green.json'))), {
    passed: 5,
    skipped: 0,
    failed: [],
    flaky: [],
    problems: [],
  });
  assert.deepEqual(judgeRspec(readFileSync(join(saved, 'rspec-mixed-pending.json'))), {
    passed: 4,
    skipped: 1,
    failed: [],
    flaky: [],
    problems: [],
  });
  const judgedOutside = judgeRspec(readFileSync(join(saved, 'rspec-syntax-error-spec.json')));
  assert.deepEqual(judgedOutside, {
    passed: 2,
    skipped: 0,
    failed: ['(errors outside of examples)'],
    flaky: [],
    problems: [],
  });
  assert.doesNotMatch(judgedOutside.failed.join(' '), /[\\/]|C:|home|Users/u);
  for (const [file, expectedSkipped] of [
    ['rspec-empty-suite.json', 0],
    ['rspec-all-pending.json', 3],
  ] as const) {
    const judged = judgeRspec(readFileSync(join(saved, file)));
    assert.equal(judged.passed, 0, file);
    assert.equal(judged.skipped, expectedSkipped, file);
    assert.deepEqual(judged.failed, [], file);
    assert.ok(judged.problems.length >= 1, file);
  }
});

test('real RSpec reports yield green, red and blocked verdicts through the command adapter', async (t) => {
  const rspecCommand = command({
    name: 'rspec',
    format: 'rspec-json',
    reports: [{ files: '{reports}/rspec.json' }],
  });
  const rows: readonly [string, string, number, unknown][] = [
    ['all green', 'rspec-green.json', 0, { total: 5, passed: 5, failed: 0, skipped: 0 }],
    [
      'assertion failure',
      'rspec-red-failure.json',
      1,
      { total: 5, passed: 4, failed: 1, skipped: 0 },
    ],
    [
      'assertion failure with exit 0 stays red',
      'rspec-red-failure.json',
      0,
      { total: 5, passed: 4, failed: 1, skipped: 0 },
    ],
    [
      'fixed pending failure is red',
      'rspec-fixed-pending.json',
      1,
      { total: 1, passed: 0, failed: 1, skipped: 0 },
    ],
    [
      'load error outside examples with exit 0 is red',
      'rspec-load-error-spec.json',
      0,
      { total: 1, passed: 0, failed: 1, skipped: 0 },
    ],
    [
      'syntax error outside examples even with exit 0',
      'rspec-syntax-error-spec.json',
      0,
      { total: 3, passed: 2, failed: 1, skipped: 0 },
    ],
    ['empty suite is blocked', 'rspec-empty-suite.json', 0, 'tool_failed'],
    ['all pending is blocked', 'rspec-all-pending.json', 0, 'tool_failed'],
    [
      'mixed passing and pending is green',
      'rspec-mixed-pending.json',
      0,
      { total: 5, passed: 4, failed: 0, skipped: 1 },
    ],
  ];
  for (const [label, file, exit, expected] of rows) {
    const result = await runOnce(
      t,
      rspecCommand,
      plan({ write: { '{reports}/rspec.json': fixtureText(file) }, exit }),
    );
    assert.deepEqual(result.evidence, expected, label);
  }
  const missing = await runOnce(t, rspecCommand, plan({ exit: 0 }));
  assert.equal(missing.evidence, 'tool_failed');
  const unreadable = await runOnce(
    t,
    rspecCommand,
    plan({ write: { '{reports}/rspec.json': '{not json' }, exit: 0 }),
  );
  assert.equal(unreadable.evidence, 'tool_failed');
});

test('rspecJson handles label fallbacks and combined example plus outside errors', () => {
  const combined = rspecJson(
    asBytes({
      examples: [
        { description: 'from description', status: 'passed' },
        { id: './spec/a_spec.rb[1:2]', status: 'failed' },
        { full_description: '   ', status: 'pending' },
      ],
      summary: {
        example_count: 3,
        failure_count: 1,
        pending_count: 1,
        errors_outside_of_examples_count: 2,
      },
    }),
  );
  assert.deepEqual(combined, [
    { id: 'from description', outcome: 'passed' },
    { id: './spec/a_spec.rb[1:2]', outcome: 'failed' },
    { id: '(no name)', outcome: 'skipped' },
    { id: '(errors outside of examples)', outcome: 'failed' },
  ]);
});

test('rspecJson refuses malformed input, unknown statuses, passed exceptions and contradicting totals', () => {
  assert.throws(() => rspecJson(Buffer.from([0xff, 0xfe])), UnreadableReport);
  assert.throws(() => rspecJson(Buffer.from('', 'utf8')), UnreadableReport);
  assert.throws(() => rspecJson(Buffer.from('{not json', 'utf8')), UnreadableReport);

  const invalidDocuments: readonly unknown[] = [
    null,
    [],
    'text',
    42,
    true,
    { summary: {} },
    { examples: [] },
    {
      examples: 'not-array',
      summary: {
        example_count: 0,
        failure_count: 0,
        pending_count: 0,
        errors_outside_of_examples_count: 0,
      },
    },
    { examples: [], summary: null },
    { examples: [], summary: [] },
    { examples: [], summary: 42 },
    {
      examples: null,
      summary: {
        example_count: 0,
        failure_count: 0,
        pending_count: 0,
        errors_outside_of_examples_count: 0,
      },
    },
    {
      examples: [null],
      summary: {
        example_count: 1,
        failure_count: 0,
        pending_count: 0,
        errors_outside_of_examples_count: 0,
      },
    },
    {
      examples: [{}],
      summary: {
        example_count: 1,
        failure_count: 0,
        pending_count: 0,
        errors_outside_of_examples_count: 0,
      },
    },
    {
      examples: [{ full_description: 'ok', status: 'weird' }],
      summary: {
        example_count: 1,
        failure_count: 0,
        pending_count: 0,
        errors_outside_of_examples_count: 0,
      },
    },
    {
      examples: [{ full_description: 'ok', status: 'passed ' }],
      summary: {
        example_count: 1,
        failure_count: 0,
        pending_count: 0,
        errors_outside_of_examples_count: 0,
      },
    },
    {
      examples: [{ full_description: 'ok', status: '' }],
      summary: {
        example_count: 1,
        failure_count: 0,
        pending_count: 0,
        errors_outside_of_examples_count: 0,
      },
    },
    {
      examples: [{ full_description: 'ok', status: 'error' }],
      summary: {
        example_count: 1,
        failure_count: 0,
        pending_count: 0,
        errors_outside_of_examples_count: 0,
      },
    },
    ...(
      [
        'example_count',
        'failure_count',
        'pending_count',
        'errors_outside_of_examples_count',
      ] as const
    ).flatMap((field) =>
      [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '1', undefined].map((bad) => {
        const summary: Record<string, unknown> = {
          example_count: 0,
          failure_count: 0,
          pending_count: 0,
          errors_outside_of_examples_count: 0,
        };
        if (bad === undefined) delete summary[field];
        else summary[field] = bad;
        return { examples: [], summary };
      }),
    ),
    {
      examples: [{ full_description: 'ok', status: 'skipped' }],
      summary: {
        example_count: 1,
        failure_count: 0,
        pending_count: 1,
        errors_outside_of_examples_count: 0,
      },
    },
    {
      examples: [{ full_description: 'ok', status: 'PASSED' }],
      summary: {
        example_count: 1,
        failure_count: 0,
        pending_count: 0,
        errors_outside_of_examples_count: 0,
      },
    },
    {
      examples: [
        { full_description: 'ok', status: 'passed', exception: { class: 'RuntimeError' } },
      ],
      summary: {
        example_count: 1,
        failure_count: 0,
        pending_count: 0,
        errors_outside_of_examples_count: 0,
      },
    },
    {
      examples: [
        { full_description: 'ok', status: 'passed', pending_message: 'not yet implemented' },
      ],
      summary: {
        example_count: 1,
        failure_count: 0,
        pending_count: 0,
        errors_outside_of_examples_count: 0,
      },
    },
    {
      examples: [{ full_description: 'ok', status: 'passed', pending_message: '' }],
      summary: {
        example_count: 1,
        failure_count: 0,
        pending_count: 0,
        errors_outside_of_examples_count: 0,
      },
    },
    {
      examples: [{ full_description: 'ok', status: 'passed' }],
      summary: {
        example_count: 2,
        failure_count: 0,
        pending_count: 0,
        errors_outside_of_examples_count: 0,
      },
    },
    {
      examples: [{ full_description: 'ok', status: 'passed' }],
      summary: {
        example_count: 0,
        failure_count: 0,
        pending_count: 0,
        errors_outside_of_examples_count: 0,
      },
    },
    {
      examples: [{ full_description: 'ok', status: 'passed' }],
      summary: {
        example_count: 1,
        failure_count: 1,
        pending_count: 0,
        errors_outside_of_examples_count: 0,
      },
    },
    {
      examples: [{ full_description: 'bad', status: 'failed' }],
      summary: {
        example_count: 1,
        failure_count: 0,
        pending_count: 0,
        errors_outside_of_examples_count: 0,
      },
    },
    {
      examples: [{ full_description: 'ok', status: 'passed' }],
      summary: {
        example_count: 1,
        failure_count: 0,
        pending_count: 1,
        errors_outside_of_examples_count: 0,
      },
    },
    {
      examples: [{ full_description: 'later', status: 'pending' }],
      summary: {
        example_count: 1,
        failure_count: 0,
        pending_count: 0,
        errors_outside_of_examples_count: 0,
      },
    },
    {
      examples: [],
      summary: {
        example_count: 0.5,
        failure_count: 0,
        pending_count: 0,
        errors_outside_of_examples_count: 0,
      },
    },
    {
      examples: [],
      summary: {
        example_count: '0',
        failure_count: 0,
        pending_count: 0,
        errors_outside_of_examples_count: 0,
      },
    },
    {
      examples: [{ full_description: 'ok', status: 'passed' }],
      summary: { example_count: 1, failure_count: 0, pending_count: 0 },
    },
    {
      examples: [],
      summary: {
        example_count: 0,
        failure_count: 0,
        pending_count: 0,
        errors_outside_of_examples_count: -1,
      },
    },
    {
      examples: [],
      summary: {
        example_count: 0,
        failure_count: 0,
        pending_count: 0,
        errors_outside_of_examples_count: null,
      },
    },
  ];
  for (const doc of invalidDocuments) {
    const bytes = asBytes(doc);
    assert.throws(() => rspecJson(bytes), UnreadableReport, JSON.stringify(doc));
    const judged = judgeRspec(bytes);
    assert.equal(judged.passed, 0, JSON.stringify(doc));
    assert.ok(
      judged.problems.some((problem) => /unreadable/iu.test(problem)),
      JSON.stringify(doc),
    );
  }
  // Nearest permitted baseline: explicit null exception and null pending_message on passed + 1 pending.
  const baseline = asBytes({
    examples: [
      { full_description: 'ok', status: 'passed', exception: null, pending_message: null },
      { full_description: 'later', status: 'pending', pending_message: 'wip' },
    ],
    summary: {
      example_count: 2,
      failure_count: 0,
      pending_count: 1,
      errors_outside_of_examples_count: 0,
    },
  });
  assert.deepEqual(rspecJson(baseline), [
    { id: 'ok', outcome: 'passed' },
    { id: 'later', outcome: 'skipped' },
  ]);
  assert.deepEqual(judgeRspec(baseline), {
    passed: 1,
    skipped: 1,
    failed: [],
    flaky: [],
    problems: [],
  });
});
