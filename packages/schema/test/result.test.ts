import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseResult, ResultRefusal, type Result, type ResultRefusalCode } from '@temrax/schema';
import schema from '@temrax/schema/result-v1.schema.json' with { type: 'json' };
import { compileResultSchema } from '../src/schema.ts';
import decisions from './fixtures/decisions.json' with { type: 'json' };

interface Decision {
  readonly name: string;
  readonly base: string;
  readonly expect: string;
  readonly edits?: readonly (readonly unknown[])[];
}

function historicalExample(name: string): string {
  return readFileSync(new URL('./fixtures/v1/' + name + '.json', import.meta.url), 'utf8');
}

function exampleFor(decision: Decision): string {
  const document = JSON.parse(historicalExample(decision.base));
  for (const [path, ...replacement] of decision.edits ?? []) {
    assert.equal(typeof path, 'string');
    const keys = String(path).split('.');
    const field = keys.pop()!;
    const parent = keys.reduce((object, key) => object[key], document);
    if (replacement.length) parent[field] = replacement[0];
    else delete parent[field];
  }
  return JSON.stringify(document);
}

function refused(text: string, code: string) {
  assert.throws(
    () => parseResult(text),
    (error) => error instanceof ResultRefusal && error.code === code,
  );
}

for (const decision of decisions) {
  test('claim 8: ' + decision.name, () => {
    const text = exampleFor(decision);
    if (decision.expect === 'accept') assert.deepEqual(parseResult(text), JSON.parse(text));
    else refused(text, decision.expect);
  });
}

test('the reader keeps historical results separate from work and future versions', () => {
  for (const name of ['review', 'qa', 'role', 'refusal']) {
    const historical = historicalExample(name);
    assert.deepEqual(parseResult(historical), JSON.parse(historical));
    for (const schemaVersion of [2, 4])
      refused(JSON.stringify({ ...JSON.parse(historical), schemaVersion }), 'unsupported_version');
  }
});

test('a free response can report tokens without adding to the billable sum', () => {
  const old = JSON.parse(historicalExample('review'));
  const usage = { inputTokens: 120, cachedInputTokens: 30, outputTokens: 12 };
  const zero = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  const attempt = {
    ...old.attempts[0],
    channel: 'gemini-api',
    usage,
    billableUsage: zero,
    costCoverage: 'whole',
    apiEquivalentCostUsd: 0,
    amountPaidUsd: 0,
  };
  const document = { ...old, route: 'api-first', schemaVersion: 3, attempts: [attempt] };
  assert.deepEqual(parseResult(JSON.stringify(document)), document);
  const check = (changes: object) =>
    refused(
      JSON.stringify({ ...document, attempts: [{ ...attempt, ...changes }] }),
      'invalid_document',
    );
  for (const changes of [
    { costCoverage: undefined },
    { costCoverage: 'partial' },
    { costCoverage: 'unknown' },
    { channel: 'codex-cli' },
    { usage: { ...usage, cachedInputTokens: 121 } },
    { usage: { ...usage, cachedInputTokens: 0.5 } },
    { usage: { ...usage, extra: 1 } },
    { billableUsage: undefined },
    { billableUsage: { ...zero, cachedInputTokens: 1 } },
    { billableUsage: { ...usage, inputTokens: 121 }, amountPaidUsd: null },
    { billableUsage: { ...usage, cachedInputTokens: 31 }, amountPaidUsd: null },
    { billableUsage: { ...usage, cachedInputTokens: 0 }, amountPaidUsd: null },
    { billableUsage: { ...usage, outputTokens: 13 }, amountPaidUsd: null },
    { amountPaidUsd: 1 },
    { requestSha256: 'a'.repeat(64) },
  ])
    check(changes);
  for (const changes of [
    { route: 'subscription-only' },
    { schemaVersion: 1 },
    { attempts: old.attempts },
    { binding: null },
    { attempts: [] },
  ])
    refused(JSON.stringify({ ...document, ...changes }), 'invalid_document');
});

test('an unknown keyword, reference or dialect cannot silently weaken the reader', () => {
  const base = { $schema: schema.$schema };
  assert.throws(() => compileResultSchema({ ...base, $defs: { future: { type: 'future' } } }));
  assert.throws(() => compileResultSchema({ ...base, $ref: 'https://example.invalid/schema' }));
  assert.throws(() => compileResultSchema({ $schema: 'other' }));
  const changedDefinition = { type: 'string', format: 'date' };
  assert.throws(
    () => compileResultSchema({ ...base, $defs: { unused: changedDefinition } }),
    /keyword/,
  );
});

test('syntax and document refusals are distinct at the public entry point', () => {
  const cases: ReadonlyArray<readonly [string, ResultRefusalCode]> = [
    ['{', 'invalid_json'],
    ['null', 'invalid_document'],
    ['[]', 'invalid_document'],
    ['{"schemaVersion":1.5}', 'invalid_document'],
    ['{"schemaVersion":-1}', 'invalid_document'],
  ];
  for (const [text, code] of cases) refused(text, code);
});

test('callers can distinguish a technical refusal and a completed blocked domain result by type', () => {
  const preflight = {
    schemaVersion: 1,
    operation: 'review',
    status: 'blocked',
    cause: 'missing_credential',
    job: 'toy-kite',
    route: 'api-first',
    binding: null,
    attempts: [],
  } satisfies Result;
  assert.deepEqual(parseResult(JSON.stringify(preflight)), preflight);
  const qa = parseResult(historicalExample('qa'));
  assert.equal(qa.status, 'finished');
  assert.equal(qa.operation, 'qa');
  assert.equal(qa.reportState, 'blocked');
  assert.equal(qa.attempts[0].outcome, 'completed');
});

test('raw numerical spellings preserve version, count and money constraints', () => {
  const source = historicalExample('review');
  const examples = [
    ['"schemaVersion": 1', '1.00000000000000001', 'invalid_document'],
    ['"schemaVersion": 1', '1e-9999', 'invalid_document'],
    ['"schemaVersion": 1', '1e9999', 'unsupported_version'],
    ['"schemaVersion": 1', '1.0', 'accept'],
    ['"schemaVersion": 1', '10e-1', 'accept'],
    ['"schemaVersion": 1', '1e0', 'accept'],
    ['"minor": 1', '1.00000000000000001', 'invalid_document'],
    ['"inputTokens": 15', '15.00000000000000001', 'invalid_document'],
    ['"apiEquivalentCostUsd": 0.01', '-1e-9999', 'invalid_document'],
    ['"apiEquivalentCostUsd": 0.01', '9007199254740991.01', 'invalid_document'],
    ['"apiEquivalentCostUsd": 0.01', '9007199254740990.99', 'accept'],
    ['"apiEquivalentCostUsd": 0.01', '-0.0e99', 'accept'],
  ] as const;
  for (const [original, token, expected] of examples) {
    const text = source.replace(original, original.split(': ')[0] + ': ' + token);
    assert.notEqual(text, source);
    if (expected === 'accept') assert.deepEqual(parseResult(text), JSON.parse(text));
    else refused(text, expected);
  }
});
