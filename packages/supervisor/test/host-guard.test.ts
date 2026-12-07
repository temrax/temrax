// The Smart App Control guard of the toy-compiling tests, against answers of `reg.exe` that the
// cases make up. Nothing here reads the real registry or starts a program.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  askedOnce,
  isEnforceMode,
  OPT_IN_VARIABLE,
  POLICY_KEY,
  POLICY_VALUE,
  readRegistry,
  refuseCompilerStarts,
  SKIP_REASON,
  skipReason,
  withHostSkip,
  type HostFacts,
  type RegistryAnswer,
} from './support/host-guard.ts';

const answerWith = (value: string, status = 0): RegistryAnswer => ({
  status,
  stdout: `\r\nHKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\CI\\Policy\r\n    ${POLICY_VALUE}    ${value}\r\n\r\n`,
});
const dword = (digits: string) => answerWith(`REG_DWORD    0x${digits}`);

const enforce = dword('1');
const missing: RegistryAnswer = { status: 1, stdout: '\r\n\r\n' };

test('the value 1 is enforce mode', () => {
  assert.equal(isEnforceMode(enforce), true);
  assert.equal(isEnforceMode(dword('00000001')), true);
});

test('every other answer is not enforce mode', () => {
  const others: [string, RegistryAnswer][] = [
    ['off', dword('0')],
    ['evaluation', dword('2')],
    ['an unknown state', dword('3')],
    ['a value that only ends in one', dword('11')],
    ['a value that only starts with one', dword('10')],
    ['a value beyond the register', dword('100000001')],
    ['a missing value', missing],
    ['an unreadable registry', { status: null, stdout: '' }],
    ['a failing tool with the right text', { ...enforce, status: 1 }],
    ['an empty answer', { status: 0, stdout: '' }],
    ['text that is no registry line', { status: 0, stdout: 'enabled\r\n' }],
    ['a string value of 1', answerWith('REG_SZ    1')],
    ['a binary value of 1', answerWith('REG_BINARY    01')],
    [
      'the value of another name',
      { status: 0, stdout: enforce.stdout.replace(POLICY_VALUE, 'Other') },
    ],
    ['no hex prefix', answerWith('REG_DWORD    1')],
  ];
  for (const [what, answer] of others) assert.equal(isEnforceMode(answer), false, what);
});

const hostWith = (
  platform: string,
  answer: RegistryAnswer,
  environment: Record<string, string | undefined> = {},
) => {
  const reads: number[] = [];
  const host: HostFacts = {
    platform,
    environment,
    read: () => (reads.push(reads.length), answer),
  };
  return { host, reads };
};

test('enforce mode on Windows skips with the stated reason', () => {
  const { host, reads } = hostWith('win32', enforce);
  assert.equal(skipReason(host), SKIP_REASON);
  assert.equal(reads.length, 1);
  assert.equal(
    SKIP_REASON,
    'Smart App Control enforce mode blocks the compiled toy executable: runs in CI (set TEMRAX_HOST_TOY_TESTS=1 for an announced evidence run)',
  );
  assert.equal(OPT_IN_VARIABLE, 'TEMRAX_HOST_TOY_TESTS');
});

test('every other answer on Windows runs the tests', () => {
  for (const answer of [dword('0'), dword('2'), missing, { status: null, stdout: '' }])
    assert.equal(skipReason(hostWith('win32', answer).host), false);
});

test('a host that is not Windows runs the tests and never asks the registry', () => {
  for (const platform of ['linux', 'darwin']) {
    const { host, reads } = hostWith(platform, enforce);
    assert.equal(skipReason(host), false);
    assert.equal(reads.length, 0);
  }
});

test('the opt-in is exactly 1 and then the registry is not asked', () => {
  const { host, reads } = hostWith('win32', enforce, { [OPT_IN_VARIABLE]: '1' });
  assert.equal(skipReason(host), false);
  assert.equal(reads.length, 0);
});

test('any other value of the opt-in keeps the skip', () => {
  for (const value of ['0', '', ' 1', '1 ', '11', 'true', 'yes', 'on', '01', '1\n', undefined]) {
    const { host } = hostWith('win32', enforce, { [OPT_IN_VARIABLE]: value });
    assert.equal(skipReason(host), SKIP_REASON, JSON.stringify(value));
  }
});

test('the registry is asked once, whatever the answer', () => {
  for (const answer of [enforce, dword('0')]) {
    const { host, reads } = hostWith('win32', answer);
    const reason = askedOnce(host);
    const first = reason();
    assert.equal(reason(), first);
    assert.equal(reason(), first);
    assert.equal(reads.length, 1);
  }
});

test('a skip a test names itself stays; otherwise the host decides', () => {
  assert.equal(withHostSkip({}, SKIP_REASON).skip, SKIP_REASON);
  assert.equal(withHostSkip({}, false).skip, false);
  assert.equal(
    withHostSkip({ skip: 'not on this platform' }, SKIP_REASON).skip,
    'not on this platform',
  );
  assert.equal(withHostSkip({ skip: true }, SKIP_REASON).skip, true);
  assert.equal(withHostSkip({ skip: false }, SKIP_REASON).skip, SKIP_REASON);
  assert.equal(withHostSkip({ timeout: 5 }, false).timeout, 5);
});

test('the registry is read by reg.exe at its absolute path, without a shell', () => {
  const calls: { file: string; args: readonly string[]; options: object }[] = [];
  const answer = readRegistry('C:\\Windows', (file, args, options) => {
    calls.push({ file, args, options });
    return { status: 0, stdout: enforce.stdout };
  });
  assert.deepEqual(answer, enforce);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.file, 'C:\\Windows\\System32\\reg.exe');
  assert.deepEqual(calls[0]!.args, ['query', POLICY_KEY, '/v', POLICY_VALUE]);
  assert.equal('shell' in calls[0]!.options, false);
});

test('without a system folder the registry is not asked and the answer is none', () => {
  let asked = false;
  for (const root of [undefined, '']) {
    const answer = readRegistry(root, () => {
      asked = true;
      return { status: 0, stdout: enforce.stdout };
    });
    assert.deepEqual(answer, { status: null, stdout: '' });
  }
  assert.equal(asked, false);
});

test('output that is no text is no answer', () => {
  const answer = readRegistry('C:\\Windows', () => ({ status: 0, stdout: null }));
  assert.equal(isEnforceMode(answer), false);
});

const COMPILER = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
const STARTS = ['spawn', 'spawnSync', 'execFile', 'execFileSync'] as const;

test('where the skip applies the compiler cannot be started, and nothing else is refused', () => {
  const started: string[] = [];
  const target = Object.fromEntries(
    STARTS.map((name) => [name, (file: string) => (started.push(file), name)]),
  ) as Record<(typeof STARTS)[number], (file: string) => string>;
  refuseCompilerStarts(target, SKIP_REASON);
  for (const name of STARTS) {
    for (const compiler of [COMPILER, COMPILER.toUpperCase(), 'C:/x/csc.exe', 'csc.exe'])
      assert.throws(() => target[name](compiler), /compiler refused: Smart App Control/);
    for (const other of ['C:\\x\\whoami.exe', 'C:\\x\\notcsc.exe', 'C:\\x\\csc.exe.txt', 'node'])
      assert.equal(target[name](other), name);
  }
  assert.equal(started.length, STARTS.length * 4);
});
