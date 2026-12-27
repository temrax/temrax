// The Git executable the CLI starts when `--git` is absent: fixed places only, the real Windows
// executable before the launcher in `cmd`. The file check is replaced, so the real
// `C:\Program Files` and `/usr/bin` are never read; no process.
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseOptions } from '../src/options.ts';
import { CliRefusal } from '../src/outcome.ts';
import { CLIENT_OPTIONS, gitExecutable, gitNotFound } from '../src/settings.ts';

// Where Git for Windows keeps the real program since 2.56, and where it kept it before.
const REAL = 'C:\\Program Files\\Git\\ucrt64\\bin\\git.exe';
const EARLIER = 'C:\\Program Files\\Git\\mingw64\\bin\\git.exe';
const LAUNCHER = 'C:\\Program Files\\Git\\cmd\\git.exe';
const LINUX = '/usr/bin/git';
const windows = { platform: 'win32' as const };
const linux = { platform: 'linux' as const };
const darwin = { platform: 'darwin' as const };

// A file check that knows only the given files and records every path it is asked about.
function files(...present: string[]): { exists: (path: string) => boolean; asked: string[] } {
  const asked: string[] = [];
  return {
    exists: (path) => {
      asked.push(path);
      return present.includes(path);
    },
    asked,
  };
}

const none = parseOptions([], CLIENT_OPTIONS);
// The account folder is given, as the file check is: no folder of this computer is read.
const noAccount = () => undefined;
const account = () => 'X:\\people\\dev';
const OWN_INSTALL = 'X:\\people\\dev\\AppData\\Local\\Programs\\Git\\cmd\\git.exe';
const SCOOP_REAL = 'X:\\people\\dev\\scoop\\apps\\git\\current\\mingw64\\bin\\git.exe';

test('Windows takes the real executable when both files exist', () => {
  const check = files(REAL, LAUNCHER);
  assert.equal(gitExecutable(windows, none, check.exists, noAccount), REAL);
  assert.deepEqual(check.asked, [REAL]);
});

test('Windows takes the real executable of an earlier Git before the launcher', () => {
  const check = files(EARLIER, LAUNCHER);
  assert.equal(gitExecutable(windows, none, check.exists, noAccount), EARLIER);
  assert.deepEqual(check.asked, [REAL, EARLIER]);
});

test('Windows takes the launcher when only the launcher exists', () => {
  const check = files(LAUNCHER);
  assert.equal(gitExecutable(windows, none, check.exists, noAccount), LAUNCHER);
  assert.deepEqual(check.asked, [REAL, EARLIER, LAUNCHER]);
});

test('Windows refuses and names every place when none exists', () => {
  const check = files();
  assert.throws(
    () => gitExecutable(windows, none, check.exists, noAccount),
    (error: unknown) =>
      error instanceof CliRefusal &&
      error.code === 'missing_option' &&
      error.message.includes('--git') &&
      error.message.includes(REAL) &&
      error.message.includes(EARLIER) &&
      error.message.includes(LAUNCHER),
  );
  assert.deepEqual(check.asked, [REAL, EARLIER, LAUNCHER]);
});

test('--git is taken as given, even a launcher, and no usual place is checked', () => {
  for (const given of [LAUNCHER, 'D:\\tools\\git\\cmd\\git.exe']) {
    const check = files(REAL, LAUNCHER);
    assert.equal(
      gitExecutable(windows, parseOptions(['--git', given], CLIENT_OPTIONS), check.exists),
      given,
    );
    assert.deepEqual(check.asked, []);
  }
  // Read with the Windows path rules on every host: a path without a drive or share is refused.
  assert.throws(
    () => gitExecutable(windows, parseOptions(['--git', '\\git.exe'], CLIENT_OPTIONS), () => true),
    (error: unknown) => error instanceof CliRefusal && error.code === 'invalid_option',
  );
});

test('Linux takes /usr/bin/git or refuses naming it', () => {
  const present = files(LINUX, REAL, LAUNCHER);
  assert.equal(gitExecutable(linux, none, present.exists, noAccount), LINUX);
  assert.deepEqual(present.asked, [LINUX]);
  const absent = files(REAL, LAUNCHER);
  assert.throws(
    () => gitExecutable(linux, none, absent.exists, noAccount),
    (error: unknown) =>
      error instanceof CliRefusal &&
      error.code === 'missing_option' &&
      error.message.includes(LINUX),
  );
  assert.deepEqual(absent.asked, [LINUX]);
});
// `init` and `deliver` take no place for Git, so the sentence must not promise them an option.
test('the sentence for a missing Git holds for a command without the option', () => {
  const windowsWords = gitNotFound('win32');
  assert.ok(windowsWords.includes(REAL) && windowsWords.includes(LAUNCHER));
  assert.match(windowsWords, /does not look for it on the search path/u);
  assert.match(windowsWords, /temrax init and temrax deliver do not/u);
  assert.doesNotMatch(windowsWords, /is required/u);
  assert.ok(gitNotFound('linux').includes(LINUX));
});

// Without administrator rights Git for Windows installs into the account, and so does Scoop.
test('Windows finds a Git in the account after the usual places', () => {
  const allNine = files();
  assert.throws(
    () => gitExecutable(windows, none, allNine.exists, account),
    (error: unknown) => error instanceof CliRefusal && error.code === 'missing_option',
  );
  assert.deepEqual(allNine.asked, [
    REAL,
    EARLIER,
    LAUNCHER,
    'X:\\people\\dev\\AppData\\Local\\Programs\\Git\\ucrt64\\bin\\git.exe',
    'X:\\people\\dev\\AppData\\Local\\Programs\\Git\\mingw64\\bin\\git.exe',
    OWN_INSTALL,
    'X:\\people\\dev\\scoop\\apps\\git\\current\\ucrt64\\bin\\git.exe',
    SCOOP_REAL,
    'X:\\people\\dev\\scoop\\apps\\git\\current\\cmd\\git.exe',
  ]);
  const own = files(OWN_INSTALL);
  assert.equal(gitExecutable(windows, none, own.exists, account), OWN_INSTALL);
  assert.deepEqual(own.asked.slice(0, 3), [REAL, EARLIER, LAUNCHER]);
  const scoop = files(SCOOP_REAL);
  assert.equal(gitExecutable(windows, none, scoop.exists, account), SCOOP_REAL);
  const both = files(LAUNCHER, OWN_INSTALL);
  assert.equal(gitExecutable(windows, none, both.exists, account), LAUNCHER);
  assert.deepEqual(both.asked, [REAL, EARLIER, LAUNCHER]);
});

test('an account folder that is no path on a drive gives no place, and Linux/macOS have none', () => {
  for (const folder of [
    '\\\\server\\home\\dev',
    '\\people\\dev',
    '/people/dev',
    'relative\\dev',
    '',
  ] as const) {
    const check = files(OWN_INSTALL);
    assert.throws(
      () => gitExecutable(windows, none, check.exists, () => folder),
      (error: unknown) => error instanceof CliRefusal && error.code === 'missing_option',
    );
    assert.deepEqual(check.asked, [REAL, EARLIER, LAUNCHER]);
  }
  for (const platform of [linux, darwin] as const) {
    let accountCalls = 0;
    const countedAccount = () => {
      accountCalls++;
      return 'X:\\people\\dev';
    };
    const nonWin = files(OWN_INSTALL);
    assert.throws(() => gitExecutable(platform, none, nonWin.exists, countedAccount));
    assert.deepEqual(nonWin.asked, [LINUX]);
    assert.equal(accountCalls, 0, `${platform.platform} must never read account folder`);
    assert.doesNotMatch(gitNotFound(platform.platform), /account/u);
  }
  assert.match(gitNotFound('win32'), /Git for Windows or Scoop in your account/u);
});
