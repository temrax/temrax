import assert from 'node:assert/strict';
import test from 'node:test';
import { coalitionOf } from '../src/darwin/evidence.ts';
import { service } from '../src/darwin/launch.ts';

const token = '00000000-0000-4000-8000-000000000001';
const boot = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const keeper = { pid: 101, created: boot + ':111' };
const root = { pid: 102, created: boot + ':112' };
const record = [token, keeper.created, '18446744073709551615'].join('\n');

test('only a canonical coalition of this generation and boot can supply cleanup evidence', () => {
  const binding = { boot, id: '18446744073709551615' };
  assert.deepEqual(coalitionOf(record, token, keeper, root), binding);
  assert.deepEqual(coalitionOf(record, token, keeper, undefined), binding);
  for (const bad of [
    undefined,
    '',
    record.slice(1),
    record + '\n',
    record.replace(':111', ':112'),
    ...['0', '01', '-1', ' 1', '1e3', '18446744073709551616'].map((id) =>
      [token, keeper.created, id].join('\n'),
    ),
  ])
    assert.throws(() => coalitionOf(bad, token, keeper, root), /identity-mismatch/);
  for (const created of [token + ':112', keeper.created, boot + ':0'])
    assert.throws(
      () => coalitionOf(record, token, keeper, { ...root, created }),
      /identity-mismatch/,
    );
});

test('service paths remain literal and cannot add launchd keys', () => {
  const xml = service(token, ['/a&b/x\r<key>KeepAlive</key>']);
  assert.match(xml, /<string>\/a&amp;b\/x&#13;&lt;key&gt;KeepAlive&lt;\/key&gt;<\/string>/);
  assert.equal(xml.split('<key>KeepAlive</key>').length, 2);
  assert.ok(xml.includes('<key>KeepAlive</key><false/>'));
  assert.throws(() => service(token, ['/x\u0001']), /invalid-launch-path/);
});
