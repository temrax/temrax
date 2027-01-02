// What `temrax doctor` tells a person on a managed computer when the helper cannot start: Script
// Host is turned off, the home folder lies on a network drive, or a rule of the computer refuses a
// program in the user's folder. The words of Windows are the ones printed in the trials of V1.192;
// folders are invented.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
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

test('a private folder that Windows does not allow is named with the right that is missing', () => {
  const folder = 'X:\\invented\\.temrax';
  for (const [call, right] of [
    ['owner-create', 'the right to create folders there'],
    ['owner-private', 'the right to change permissions and take ownership there'],
    ['owner-set', 'the right to change permissions and take ownership there'],
  ] as const) {
    const step = first(record(call, `new folder refused: ${folder}`));
    assert.ok(step.startsWith(`Temrax could not make the private folder ${folder}. `), step);
    assert.ok(step.includes(right), step);
    assert.doesNotMatch(step, /sandbox|Check write access/u);
  }
});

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
