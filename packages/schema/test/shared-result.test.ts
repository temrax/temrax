import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  canonicalSharedResultText,
  GovernanceRecordRefusal,
  parseSharedResult,
  type SharedResult,
} from '@temrax/schema/governance';

const id = (digit: string) => digit.repeat(40);
const criteria = {
  test: 4,
  check: 0,
  file: 0,
  open: 0,
  dropped: 1,
  changed: 0,
  unreadable: 0,
  none: false,
};
const example: SharedResult = {
  schemaVersion: 1,
  kind: 'shared-result',
  landed: id('1'),
  base: id('2'),
  head: id('3'),
  tree: id('4'),
  verify: '5'.repeat(64),
  check: 'tests',
  request: null,
  criteria,
  temrax: '2.0.0',
};
const read = (record: object) =>
  parseSharedResult(canonicalSharedResultText(record as SharedResult));
const refused = (record: object) =>
  assert.throws(() => read(record), GovernanceRecordRefusal, JSON.stringify(record));

test('a shared result is read exactly, from a fast-forward, a squash, a review and without a criterion', () => {
  const none = { ...criteria, test: 0, dropped: 0, none: true };
  for (const valid of [
    example,
    { ...example, head: example.landed },
    { ...example, check: 'tests + review', request: true },
    { ...example, check: 'tests + review', request: false },
    { ...example, criteria: none },
    { ...example, temrax: '2.0.0-rc.1' },
  ])
    assert.deepEqual(read(valid), valid);
});

test('a shared result has no room for a name, a path, a text or a word of its own', () => {
  for (const extra of [
    { package: 'Example customer' },
    { target: 'main' },
    { path: 'C:/work' },
    { verdict: 'Verified' },
    { criteria: { ...criteria, names: ['empty-order'] } },
    { temrax: '2.0.0 on a laptop' },
    { check: 'checked by me' },
    { request: 'yes' },
  ])
    refused({ ...example, ...extra });
});

test('counts that contradict each other, other lengths and other bytes are refused', () => {
  for (const changes of [
    { schemaVersion: 2 },
    { kind: 'delivery-proof' },
    { base: example.landed },
    { tree: 'a'.repeat(64) },
    { verify: id('5') },
    { check: 'tests + review' },
    { request: true },
    { criteria: { ...criteria, none: true } },
    { criteria: { ...criteria, changed: 6 } },
    { criteria: { ...criteria, open: -1 } },
  ])
    refused({ ...example, ...changes });
  const text = canonicalSharedResultText(example);
  const fraction = text.replace('"test":4', '"test":4.5');
  assert.notEqual(fraction, text);
  for (const other of [
    fraction,
    text.replace('"test":4,', ''),
    text.replace('"test":4,', '').replace('"unreadable":0', '"unreadable":0,"test":4'),
    text + '\n',
    ' ' + text,
    JSON.stringify(example),
    text.slice(1),
    '',
    '{}',
  ])
    assert.throws(() => parseSharedResult(other), GovernanceRecordRefusal, other);
  assert.throws(() => parseSharedResult(text.padEnd(5000)), GovernanceRecordRefusal);
});
