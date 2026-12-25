// The Git executable the CLI starts when `--git` is absent: fixed places only, the real Windows
// executable before the launcher in `cmd`. The file check is replaced, so the real
// `C:\Program Files` and `/usr/bin` are never read; no process.
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseOptions } from '../src/options.ts';
import { CliRefusal } from '../src/outcome.ts';
import { CLIENT_OPTIONS, gitExecutable } from '../src/settings.ts';

// Where Git for Windows keeps the real program since 2.56, and where it kept it before.
const REAL = 'C:\\Program Files\\Git\\ucrt64\\bin\\git.exe';
const EARLIER = 'C:\\Program Files\\Git\\mingw64\\bin\\git.exe';
const LAUNCHER = 'C:\\Program Files\\Git\\cmd\\git.exe';
const LINUX = '/usr/bin/git';
const windows = { platform: 'win32' as const };
const linux = { platform: 'linux' as const };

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

test('Windows takes the real executable when both files exist', () => {
  const check = files(REAL, LAUNCHER);
  assert.equal(gitExecutable(windows, none, check.exists), REAL);
  assert.deepEqual(check.asked, [REAL]);
});

test('Windows takes the real executable of an earlier Git before the launcher', () => {
  const check = files(EARLIER, LAUNCHER);
  assert.equal(gitExecutable(windows, none, check.exists), EARLIER);
  assert.deepEqual(check.asked, [REAL, EARLIER]);
});

test('Windows takes the launcher when only the launcher exists', () => {
  const check = files(LAUNCHER);
  assert.equal(gitExecutable(windows, none, check.exists), LAUNCHER);
  assert.deepEqual(check.asked, [REAL, EARLIER, LAUNCHER]);
});

test('Windows refuses and names every place when none exists', () => {
  const check = files();
  assert.throws(
    () => gitExecutable(windows, none, check.exists),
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
  assert.equal(gitExecutable(linux, none, present.exists), LINUX);
  assert.deepEqual(present.asked, [LINUX]);
  const absent = files(REAL, LAUNCHER);
  assert.throws(
    () => gitExecutable(linux, none, absent.exists),
    (error: unknown) =>
      error instanceof CliRefusal &&
      error.code === 'missing_option' &&
      error.message.includes(LINUX),
  );
  assert.deepEqual(absent.asked, [LINUX]);
});
