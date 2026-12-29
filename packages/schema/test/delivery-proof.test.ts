import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as governance from '@temrax/schema/governance';

const item = {
  id: 'amount',
  in: null,
  text: 'the order total',
  expected: '2',
  state: 'proven',
  by: 'test',
  reason: null,
  named: 'before',
  changed: null,
};
const subject = { base: '1'.repeat(40), head: '2'.repeat(40), tree: '3'.repeat(40) };
const example = {
  schemaVersion: 1,
  kind: 'delivery-proof',
  subject,
  verify: '4'.repeat(64),
  review: null,
  criteria: [item],
  none: null,
  unreadable: 0,
};
const open = {
  ...item,
  text: null,
  expected: null,
  state: 'open',
  by: null,
  reason: 'printer not connected',
};

function ordered(input: unknown) {
  return JSON.stringify(input, (_, value: unknown) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
    const fields = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return Object.fromEntries(fields);
  });
}
const read = (record: unknown) => governance.parseDeliveryProof(ordered(record));
const refused = (record: unknown) =>
  assert.throws(() => read(record), governance.GovernanceRecordRefusal);

test('the local proof has closed fields, exact version, canonical bytes and one object id length', () => {
  assert.deepEqual(read(example), example);
  assert.deepEqual(read({ ...example, criteria: [] }).criteria, []);
  for (const review of [{ request: true }, { request: false }])
    assert.deepEqual(read({ ...example, review }).review, review);
  for (const changes of [
    { schemaVersion: 2 },
    { kind: 'gate-decision' },
    { landed: true },
    { subject: { ...subject, head: 'a'.repeat(64) } },
    { subject: { ...subject, extra: true } },
    { verify: 'short' },
    { review: undefined },
    { review: {} },
    { review: { request: true, extra: true } },
    { review: { request: 1 } },
    { unreadable: -1 },
    { unreadable: 0.5 },
    { criteria: [item, item] },
    { criteria: [{ ...item, id: 'z' }, item] },
    { none: 'nothing' },
  ])
    refused({ ...example, ...changes });
  for (const text of [
    ordered(example) + '\n',
    ordered(example).replace('{', '{"kind":"delivery-proof",'),
    ordered(example).replace('"schemaVersion":1', '"schemaVersion":1.0000000000000000001'),
  ])
    assert.throws(() => governance.parseDeliveryProof(text), governance.GovernanceRecordRefusal);
});

test('a recorded file needs a usable path and the matching kind of proof', () => {
  for (const path of [' ', ' doc.md', 'doc.md ', '../elsewhere', 'C:\\temp\\note.txt']) {
    refused({ ...example, criteria: [{ ...item, in: path, by: 'file' }] });
    refused({ ...example, criteria: [{ ...item, changed: { in: path, expected: '1' } }] });
  }
  const doc = { ...item, in: 'docs/how to.md' };
  assert.equal(read({ ...example, criteria: [{ ...doc, by: 'file' }] }).criteria[0]?.in, doc.in);
  refused({ ...example, criteria: [{ ...item, by: 'file' }] });
  for (const by of ['test', 'check']) refused({ ...example, criteria: [{ ...doc, by }] });
  const rows = Array.from({ length: 51 }, (_, i) => ({
    ...item,
    id: 'n' + String(i).padStart(2, '0'),
  }));
  refused({ ...example, criteria: rows });
  assert.equal(read({ ...example, criteria: rows.slice(0, 50) }).criteria.length, 50);
});

test('proven needs an observation, an open name may never have had an expectation', () => {
  for (const c of [
    open,
    { ...open, state: 'dropped' },
    { ...open, state: 'dropped', text: 'Criterion Total: 2', id: 'line-ff012345' },
    { ...item, state: 'open', by: null, reason: 'not_reported' },
    { ...item, by: 'file', in: 'guide.md', changed: { in: null, expected: '1' } },
    { ...item, by: 'check' },
  ])
    assert.deepEqual(read({ ...example, criteria: [c] }).criteria, [c]);
  for (const c of [
    { ...item, reason: 'why' },
    { ...item, unexpected: true },
    { ...item, id: 'none' },
    { ...item, expected: null },
    { ...item, state: 'asked' },
    { ...item, expected: null, text: null },
    { ...item, text: null },
    { ...item, by: null },
    { ...item, expected: 'x'.repeat(201) },
    { ...item, text: 'wrong\nline' },
    { ...item, text: '\u202efake' },
    { ...open, reason: null },
    { ...open, by: 'test' },
    { ...open, text: 'no value' },
    { ...open, state: 'dropped', text: 'the order total' },
    { ...open, state: 'dropped', text: 'Criterion Total: 2', id: 'line-1234567x' },
    { ...item, changed: { in: null, expected: 'old', extra: true } },
    { ...item, expected: ['ghp', 'x'.repeat(36)].join('_') },
  ])
    refused({ ...example, criteria: [c] });
  assert.deepEqual(
    read({ ...example, criteria: [{ ...open, state: 'dropped' }], none: 'no build' }).none,
    'no build',
  );
});
