import assert from 'node:assert/strict';
import test from 'node:test';
import { desktopDomain, readBirth, readCheck } from '../src/darwin/provision.ts';

const boot = 'd3456be8-fd62-47d6-b456-f2d617900e12';
const id = boot + ':18446744073709551615';

test('only a GUI domain belonging to this user admits desktop work', () => {
  assert.equal(
    desktopDomain(501, (domain) => domain === 'gui/501'),
    'gui/501',
  );
  for (const other of ['user/501', 'gui/502', 'system', ''])
    assert.throws(() => desktopDomain(501, (domain) => domain === other), /macos-desktop-required/);
  for (const uid of [0, -1, NaN, 0.5])
    assert.throws(() => desktopDomain(uid, () => true), /macos-desktop-required/);
});

test('both the birth and the resource coalition are required as exact unsigned counters', () => {
  const stdout = id + '\n9007199254740993';
  assert.deepEqual(readCheck({ status: 0, stdout }), { boot, coalition: '9007199254740993' });
  for (const bad of [
    null,
    '',
    id,
    id + '\n',
    id + '\n0',
    id + '\n01',
    id + '\n-1',
    id + '\n18446744073709551616',
    stdout + '\n',
    stdout + 'x',
    'wrong\n1',
  ]) {
    assert.throws(() => readCheck({ status: 0, stdout: bad }), /macos-coalition-unavailable/);
  }
  for (const status of [null, 3, 5, 125])
    assert.throws(() => readCheck({ status, stdout }), /macos-coalition-unavailable/);
  assert.throws(
    () => readCheck({ status: 0, stdout, error: new Error() }),
    /macos-coalition-unavailable/,
  );
});

test('only an unambiguous absent PID can be treated as gone', () => {
  assert.equal(readBirth({ status: 0, stdout: id }), id);
  assert.equal(readBirth({ status: 3, stdout: '' }), undefined);
  for (const stdout of [
    null,
    '',
    boot,
    boot + ':0',
    boot + ':01',
    boot + ':18446744073709551616',
    id + ':7',
    id + '\n',
    id + ' ',
  ]) {
    assert.throws(() => readBirth({ status: 0, stdout }), /identity-unavailable/);
  }
  for (const reply of [
    { status: 3, stdout: id },
    { status: 3, stdout: '', error: new Error() },
    { status: 3, stdout: null },
    { status: null, stdout: '' },
    { status: 125, stdout: '' },
  ]) {
    assert.throws(() => readBirth(reply), /identity-unavailable/);
  }
});
