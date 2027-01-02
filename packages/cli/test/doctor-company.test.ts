// What `temrax doctor` tells a person on a managed computer when the helper cannot start: Script
// Host is turned off, the home folder lies on a network drive, or a rule of the computer refuses a
// program in the user's folder. The words of Windows are the ones printed in the trials of V1.192;
// folders are invented.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { HelperFailure } from '@temrax/supervisor/execution';
import { createOwnedFolder, disposableFolder } from '@temrax/supervisor/host';
import { run } from '../src/cli.ts';
import { helperDiagnosis } from '../src/doctor.ts';
import { checkRepositoryRoot } from '../src/init-advice.ts';
import { gitNotFound, gitPlaces } from '../src/settings.ts';
import { makeHost } from './support/world.ts';

type HelperFailureRecord = Parameters<typeof helperDiagnosis>[0][number];

const record = (
  call: string,
  detail: string | null,
  code: string | null = null,
  executable = 'invented',
): HelperFailureRecord => ({
  outcome: 'helper_start_failed',
  cause: {
    call,
    executable,
    code,
    errno: null,
    status: code === null ? 1 : null,
    signal: null,
    detail,
  },
  evidence: 'not_queried',
  policy: null,
});
const first = (failure: HelperFailureRecord) =>
  helperDiagnosis([failure], 'not_elevated').steps[0]!;

const SCRIPT_HOST_OFF =
  'CScript Error: Windows Script Host access is disabled on this machine. Contact your administrator for details.';
const refused = (folder: string) => `not owned by the user alone, or writable by others: ${folder}`;

test('a turned-off Script Host is named as the cause, not the rights of a folder', () => {
  const step = first(record('owner-check', SCRIPT_HOST_OFF));
  assert.match(step, /^Windows Script Host is turned off on this computer/u);
  assert.match(step, /Ask your administrator/u);
  assert.doesNotMatch(step, /Check write access/u);
});

test('a work folder on a network drive is named as that', () => {
  const folder = '\\\\server\\home$\\profile\\.temrax\\state';
  const step = first(record('owner-check', refused(folder)));
  assert.ok(step.includes(`${folder} lies on a network drive`));
  assert.doesNotMatch(step, /Check write access/u);
});

test('a refused folder on a disk of the computer keeps the advice about its rights', () => {
  assert.match(
    first(record('owner-check', 'Windows Script Host: file missing')),
    /^Check write access/u,
  );
  const step = first(record('owner-check', refused('X:\\invented\\.temrax\\state')));
  assert.match(step, /^Check write access by other accounts/u);
  assert.ok(step.includes('X:\\invented\\.temrax\\state'));
});

for (const [refusedStep, right] of [
  ['create', 'the right to create folders there'],
  ['/reset', 'the right to change permissions and take ownership there'],
  ['/setowner', 'the right to change permissions and take ownership there'],
] as const)
  test(
    `doctor names the private folder and the missing right, and no other path (${refusedStep})`,
    { skip: process.platform !== 'win32' },
    async (t) => {
      const { home, host, lines } = makeHost(t);
      const folder = join(home, '.temrax');
      fs.rmSync(folder, { recursive: true, force: true });
      const { mkdtempSync } = fs;
      const { execFileSync } = childProcess;
      t.mock.method(fs, 'mkdtempSync', (prefix: string, ...more: []) => {
        if (refusedStep !== 'create' || !prefix.endsWith('.temrax-'))
          return mkdtempSync(prefix, ...more);
        const message = `EPERM: operation not permitted, mkdtemp '${prefix}XXXXXX'`;
        throw Object.assign(new Error(message), { code: 'EPERM', errno: -4048 });
      });
      t.mock.method(
        childProcess,
        'execFileSync',
        (file: string, args: string[], options: object) => {
          if (args[1] !== refusedStep) return execFileSync(file, args, options);
          const stderr = `${args[0]}: Access is denied.\r\n`;
          throw Object.assign(new Error('denied'), { status: 5, stderr });
        },
      );
      syncBuiltinESMExports();
      t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      });
      await run(['doctor'], host);
      const texts: string[] = [];
      const answer = JSON.parse(lines.at(-1)!, (_key, value: unknown) => {
        if (typeof value === 'string') texts.push(value);
        return value;
      });
      const refused = `Temrax could not make the private folder ${folder}. `;
      const steps = texts.filter((text) => text.startsWith(refused));
      assert.equal(steps.length, 1, lines.at(-1));
      assert.ok(steps[0]!.includes(right), steps[0]);
      assert.doesNotMatch(steps[0]!, /sandbox|Check write access/u);
      const helper = answer.checks.find(({ id }: { id: string }) => id === 'native.helper').detail
        .helper;
      assert.equal(helper.cause.status, refusedStep === 'create' ? null : 5);
      assert.equal(helper.cause.code, refusedStep === 'create' ? 'EPERM' : null);
      const others = texts
        .map((text) => text.replaceAll(folder, ''))
        .filter((text) => /[A-Z]:[\\/]|\.temrax-/iu.test(text));
      assert.deepEqual(others, []);
    },
  );

test('a program that Windows refuses to start gets the two ways out', () => {
  const program = 'X:\\invented\\.temrax\\helpers\\win32-x64-python\\build\\python.exe';
  const step = first(record('verify', null, 'UNKNOWN', program));
  assert.ok(
    step.includes(`The supervisor's helper ${program} failed at verify: Node reported UNKNOWN`),
  );
  assert.match(step, /application control policy such as AppLocker/u);
  assert.match(step, /TEMRAX_HELPER_STORE/u);
  assert.match(step, /full control/u);
});

test('another failure of the helper gets no word about a policy', () => {
  const program = 'X:\\invented\\.temrax\\helpers\\win32-x64-python\\build\\python.exe';
  const missing = first(record('verify', null, 'ENOENT', program));
  assert.doesNotMatch(missing, /AppLocker|TEMRAX_HELPER_STORE/u);
  const elsewhere = first(record('verify', null, 'UNKNOWN', '/invented/helpers/keeper'));
  assert.doesNotMatch(elsewhere, /AppLocker|TEMRAX_HELPER_STORE/u);
});

test('a missing Git is named in both setup and doctor', async (t) => {
  const { host, root, lines } = makeHost(t);
  const places = gitPlaces(host.platform);
  const exists = fs.existsSync;
  const probe = t.mock.method(
    fs,
    'existsSync',
    (path: fs.PathLike) => !places.includes(String(path)) && exists(path),
  );
  syncBuiltinESMExports();
  try {
    const message = gitNotFound(host.platform);
    assert.throws(() => checkRepositoryRoot(host, root), { code: 'missing_option', message });
    await run(['doctor'], host);
    const { checks, operatorSteps } = JSON.parse(lines.at(-1)!);
    const git = checks.find(({ id }: { id: string }) => id === 'git');
    assert.deepEqual([git?.status, git?.reason], ['blocked', 'git_not_found']);
    assert.ok(operatorSteps.includes(message));
  } finally {
    probe.mock.restore();
    syncBuiltinESMExports();
  }
});

for (const stage of ['create', 'permissions', 'disposable'] as const) {
  test(
    'a network drive explains why Windows denied ' + stage,
    { skip: process.platform !== 'win32' },
    (t) => {
      const { home } = makeHost(t);
      const root = join(home, '.temrax', 'state', 'tmp');
      const folder = join(home, 'new');
      if (stage === 'disposable') createOwnedFolder(root);
      const { execFileSync } = childProcess;
      const { mkdtempSync } = fs;
      const attempted: string[] = [];
      t.mock.method(fs, 'mkdtempSync', (prefix: string) => {
        attempted.push('create');
        if (stage !== 'permissions') throw Object.assign(new Error(), { code: 'EACCES' });
        return mkdtempSync(prefix);
      });
      t.mock.method(
        childProcess,
        'execFileSync',
        (file: string, args: string[], options: object) => {
          if (args[1] === '//E:JScript' && args[4] === 'drive') {
            attempted.push('drive');
            return 'network\r\n';
          }
          if (args[1] === '/reset') {
            attempted.push('permissions');
            throw Object.assign(new Error(), { status: 5, stderr: 'denied' });
          }
          return execFileSync(file, args, options);
        },
      );
      syncBuiltinESMExports();
      t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      });
      assert.throws(
        () =>
          stage === 'disposable'
            ? disposableFolder('temrax-doctor', home)
            : createOwnedFolder(folder),
        (error) => {
          assert.ok(error instanceof HelperFailure);
          const step = first(error.record);
          assert.match(step, /network drive.*local disk/u);
          assert.doesNotMatch(step, /permissions|ownership|\.temrax-/u);
          return true;
        },
      );
      assert.deepEqual(
        attempted,
        stage === 'permissions' ? ['create', 'permissions', 'drive'] : ['create', 'drive'],
      );
    },
  );
}

for (const existing of [false, true]) {
  test(
    'doctor explains the network drive reported by the folder check (' +
      (existing ? 'existing' : 'new') +
      ')',
    { skip: process.platform !== 'win32' },
    (t) => {
      const { home } = makeHost(t);
      const folder = join(home, existing ? '.temrax' : 'work');
      const { execFileSync } = childProcess;
      t.mock.method(
        childProcess,
        'execFileSync',
        (file: string, args: string[], options: object) => {
          if (args[1] === '//E:JScript' && (existing ? args[3] === folder : args[5] === 'publish'))
            throw Object.assign(new Error('remote'), {
              status: 1,
              stdout: 'network 1\r\n',
              stderr: '',
            });
          return execFileSync(file, args, options);
        },
      );
      syncBuiltinESMExports();
      t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      });
      assert.throws(
        () => createOwnedFolder(folder),
        (error) => {
          assert.ok(error instanceof HelperFailure);
          const step = first(error.record);
          assert.ok(step.includes(folder));
          assert.match(step, /network drive.*local disk/u);
          assert.doesNotMatch(step, /Check write access|refused 1|network 1|\.temrax-/u);
          return true;
        },
      );
      assert.equal(fs.existsSync(folder), existing);
    },
  );
}
