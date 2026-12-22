// RSpec native JSON report reader (`packages/cli/src/commands/formats/rspec-json.ts`): real
// RSpec 3.13.7 fixtures (green, failures, syntax/load errors outside examples, pending, empty)
// plus fail-closed refusals for malformed JSON and contradicting summary counts.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { reportReader } from '../src/commands/formats/index.ts';
import { rspecJson } from '../src/commands/formats/rspec-json.ts';
import { UnreadableReport } from '../src/commands/formats/types.ts';

const saved = join(import.meta.dirname, 'fixtures', 'reports', 'ruby');
const readFixture = (name: string) => rspecJson(readFileSync(join(saved, name)));
const asBytes = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8');

test('reportReader registers rspec-json', () => {
  assert.equal(reportReader('rspec-json'), rspecJson);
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

  // Critical: syntax error leaves 2 passed examples and failure_count: 0, but outside errors > 0!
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
});

test('rspecJson refuses malformed input, unknown statuses, passed exceptions and contradicting totals', () => {
  assert.throws(() => rspecJson(Buffer.from([0xff, 0xfe])), UnreadableReport);
  assert.throws(() => rspecJson(Buffer.from('{not json', 'utf8')), UnreadableReport);

  const invalidDocuments: readonly unknown[] = [
    null,
    [],
    { summary: {} },
    { examples: [] },
    {
      examples: [{ full_description: 'ok', status: 'weird' }],
      summary: { example_count: 1, failure_count: 0, pending_count: 0 },
    },
    {
      examples: [
        { full_description: 'ok', status: 'passed', exception: { class: 'RuntimeError' } },
      ],
      summary: { example_count: 1, failure_count: 0, pending_count: 0 },
    },
    {
      examples: [{ full_description: 'ok', status: 'passed' }],
      summary: { example_count: 2, failure_count: 0, pending_count: 0 },
    },
    {
      examples: [{ full_description: 'ok', status: 'passed' }],
      summary: { example_count: 1, failure_count: 1, pending_count: 0 },
    },
    {
      examples: [{ full_description: 'ok', status: 'passed' }],
      summary: { example_count: 1, failure_count: 0, pending_count: 1 },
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
  ];
  for (const doc of invalidDocuments) {
    assert.throws(() => rspecJson(asBytes(doc)), UnreadableReport, JSON.stringify(doc));
  }
});
