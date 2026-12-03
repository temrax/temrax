import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readJson } from '../src/json.ts';

test('claim 8: one JSON value, no repeated member name at any depth', () => {
  for (const text of [
    '{"a":1}',
    ' { "a" : [ 1 , { "b" : "x" } ] , "c" : null } ',
    '{"a":{"a":1},"b":{"a":2}}',
    '{"__proto__":1,"constructor":2}',
    '{"a\\"b":1,"a\\u0022c":2}',
    '[]',
    '"x"',
    'true',
  ])
    assert.deepEqual(readJson(text), JSON.parse(text), text);
  for (const text of [
    '{"a":1,"a":2}',
    '{"a":{"b":1,"b":1}}',
    '[{"x":1,"x":1}]',
    '{"a":1,"\\u0061":2}',
    '{"__proto__":1,"__proto__":2}',
    '{"a":1}{"b":2}',
    '{"a":1',
    '{"a":01}',
    "{'a':1}",
    '{"a":tru}',
    '',
    '['.repeat(70) + ']'.repeat(70),
  ])
    assert.throws(() => readJson(text), text);
});

test('claim 8: with integers, every number is a plain non-negative integer token', () => {
  for (const text of ['0', '7', '{"a":12,"b":[0,3]}', '1234567890123456'])
    assert.deepEqual(readJson(text, { integers: true }), JSON.parse(text), text);
  for (const text of [
    '-1',
    '-0',
    '0.0',
    '1.5',
    '1e0',
    '0e0',
    '-1e-400',
    '1E2',
    '12345678901234567',
  ])
    assert.throws(() => readJson(text, { integers: true }), text);
  // Without the option, any JSON number passes, as JSON.parse reads it.
  assert.equal(readJson('-1e-400'), -0);
});
