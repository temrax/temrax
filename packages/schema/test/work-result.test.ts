import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseResult, ResultRefusal } from '@temrax/schema';
import { parseWorkResult, WorkResultRefusal, type WorkResult } from '@temrax/schema/work-result';
import schema from '@temrax/schema/result-v2.schema.json' with { type: 'json' };

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const text = read('./fixtures/v2/work.json');
const work: WorkResult = JSON.parse(text);
const [attempt] = work.attempts;

function refused(value: unknown, code = 'invalid_document') {
  assert.throws(
    () => parseWorkResult(typeof value === 'string' ? value : JSON.stringify(value)),
    (error) => error instanceof WorkResultRefusal && error.code === code,
  );
}

test('the published result schemas stay frozen', () => {
  assert.equal(schema.properties.schemaVersion.const, 2);
  const digest = (file: string) =>
    createHash('sha256').update(read(file).replaceAll('\r\n', '\n')).digest('hex');
  assert.equal(
    digest('../result-v1.schema.json'),
    '37f3cf75bc45ac4a5443bc19c76b6d2d0173156359af94dc294792362da3d11a',
  );
  assert.equal(
    digest('../result-v2.schema.json'),
    '8e5be37b943409168c79e7ed2d71da46d9ffddd732249e70ad3e76b78d75f9ff',
  );
});

test('claim 8: the version 1 reader keeps its documents and refuses a real work turn', () => {
  for (const name of ['review', 'role', 'qa', 'refusal']) {
    const old = read('./fixtures/v1/' + name + '.json');
    assert.deepEqual(parseResult(old), JSON.parse(old));
    refused(old, 'unsupported_version');
  }
  assert.deepEqual(parseWorkResult(text), work);
  assert.throws(
    () => parseResult(text),
    (error) => error instanceof ResultRefusal && error.code === 'unsupported_version',
  );
  refused({ ...work, schemaVersion: 3 }, 'unsupported_version');
  for (const operation of ['review', 'qa', 'role']) refused({ ...work, operation });
});

test('claim 8: the turn and every nested object are closed and require all their fields', () => {
  assert.deepEqual(parseWorkResult(text), work);
  const objects = (turn: WorkResult) => [
    turn,
    turn.binding,
    turn.attempts[0],
    turn.attempts[0].usage!,
  ];
  for (const [index, original] of objects(work).entries()) {
    const extra = structuredClone(work);
    Object.assign(objects(extra)[index]!, { unexpected: true });
    refused(extra);
    for (const field of Object.keys(original)) {
      const missing = structuredClone(work);
      Reflect.deleteProperty(objects(missing)[index]!, field);
      refused(missing);
    }
  }
});

test('a delivery binds two full commits of one Git format and a bounded conversation id', () => {
  const { binding } = work;
  const long = { ...binding, base: 'a'.repeat(64), head: 'b'.repeat(64) };
  for (const value of [binding, long, { ...binding, head: binding.base }])
    assert.deepEqual(parseWorkResult(JSON.stringify({ ...work, binding: value })).binding, value);
  for (const change of [
    { delivery: '' },
    { delivery: 'a/b' },
    { base: 'abcdef1' },
    { head: 'B'.repeat(40) },
    { head: long.head },
  ])
    refused({ ...work, binding: { ...binding, ...change } });
  for (const conversation of ['', '../other', 'x'.repeat(129)]) refused({ ...work, conversation });
  refused({ ...work, worktreeClean: 'true' });
});

test('work allows one subscription attempt and no switch or fallback', () => {
  for (const channel of ['agy-cli', 'codex-cli']) {
    const twin = { ...work, attempts: [{ ...attempt, channel }] };
    assert.deepEqual(parseWorkResult(JSON.stringify(twin)), twin);
  }
  refused({ ...work, attempts: [] });
  refused({ ...work, attempts: [{ ...attempt, outcome: 'unavailable' }, attempt] });
  refused({ ...work, switches: [] });
  refused({ ...work, route: 'api-first' });
  for (const change of [
    { model: '' },
    { effort: '' },
    { channel: 'openai-agents-api' },
    { channel: 'other' },
    { outcome: 'other' },
    { amountPaidUsd: 0 },
    { amountPaidUsd: 1 },
    { usage: null },
    { priceCatalog: null },
  ])
    refused({ ...work, attempts: [{ ...attempt, ...change }] });
  for (const change of [{ usage: null }, { priceCatalog: null }]) {
    const twin = { ...work, attempts: [{ ...attempt, ...change, apiEquivalentCostUsd: null }] };
    assert.deepEqual(parseWorkResult(JSON.stringify(twin)), twin);
  }
});

test('the reader checks the original JSON tokens before conversion', () => {
  assert.deepEqual(
    parseWorkResult(text.replace('"schemaVersion": 2', '"schemaVersion": 20e-1')),
    work,
  );
  refused(text.replace('"schemaVersion": 2', '"schemaVersion": 2.00000000000000001'));
  refused(text.replace('5000', '5000.00000000000000001'));
  refused(text.replace('0.013', '-1e-900'));
  refused(text.replace('0.013', '9007199254740991.01'));
  refused(text.replace('"job":', '"j\\u006fb":"first","job":'));
  refused(text.replace('"job":', '"__proto__":{},"job":'));
  refused({ ...work, conversation: ['sk', 'x'.repeat(20)].join('-') }, 'secret_value');
  refused('{', 'invalid_json');
  const atLimit = text.padEnd(1024 * 1024);
  assert.deepEqual(parseWorkResult(atLimit), work);
  refused(atLimit + ' ');
});
