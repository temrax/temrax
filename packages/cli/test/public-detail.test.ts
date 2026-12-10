// A failure's detail as it may leave the process (the queue run's public files, the local gate's
// line): no environment value, identifier, platform token or home folder stays in it. Each case has
// its twin that keeps the text. Values that look like a home path or a token are built at run time
// so that no file of the tree holds one. Paths, values and identifiers are invented.
import assert from 'node:assert/strict';
import test from 'node:test';
import { publicDetail, publicViews } from '../src/public-detail.ts';

const windowsHome = ['C:', 'Users', 'someone'].join('\\');
const token = ['job', 'token', 'stand', 'in', 'value'].join('-');
/** A POSIX home folder and one of another user, built so that no file holds the path. */
const runnerHome = ['', 'home', 'runner'].join('/');
const otherHome = ['', 'home', 'someone'].join('/');

test('environment values leave as their names, longest first and in both slash forms', () => {
  const environment = {
    HOME: runnerHome,
    USERPROFILE: windowsHome,
    TEMP: `${windowsHome}\\Local\\Temp`,
    GH_TOKEN: token,
    SHORT: 'git',
    EMPTY: undefined,
  };
  assert.equal(
    publicDetail(`open '${runnerHome}/.temrax/state/x' with ${token}`, environment),
    "open '<HOME>/.temrax/state/x' with <GH_TOKEN>",
  );
  assert.equal(
    publicDetail(
      `${windowsHome}\\Local\\Temp\\a and ${windowsHome.replaceAll('\\', '/')}/b`,
      environment,
    ),
    '<TEMP>\\a and <USERPROFILE>/b',
  );
  // Twin: a value under eight characters stays, as does text that names no value.
  assert.equal(publicDetail('git rev-list failed', environment), 'git rev-list failed');
});

test('identifiers and platform tokens are replaced; object IDs stay', () => {
  const id = ['0f8fad5b', 'd9cb', '469f', 'a165', '70867728950e'].join('-');
  const platformToken = ['gh', 'o_', 'A1b2'.repeat(6)].join('');
  const object = 'e'.repeat(40);
  assert.equal(
    publicDetail(`job ${id} with ${platformToken}: fatal: bad object ${object}`, {}),
    `job <id> with <token>: fatal: bad object ${object}`,
  );
});

test('a home folder outside the environment is replaced, on Windows and POSIX', () => {
  assert.equal(
    publicDetail(`${windowsHome}\\repo and ${otherHome}/repo and /Users/someone/repo`, {}),
    '<home>\\repo and <home>/repo and <home>/repo',
  );
  // Twin: folders that name no user stay.
  assert.equal(publicDetail('/usr/bin/cc and /tmp/ccA1.s', {}), '/usr/bin/cc and /tmp/ccA1.s');
});

test('the detail is bounded after replacement and holds no control character', () => {
  const detail = publicDetail(`a\nb\u0007${'x'.repeat(400)}`, {});
  assert.equal(detail.length, 300);
  assert.match(detail, /^a b x+$/u);
});

test('records of unknown validity keep every field but their detail made public', () => {
  const views = [
    {
      record: 'r'.repeat(64),
      base: 'b'.repeat(40),
      head: 'h'.repeat(40),
      step: 'view',
      detail: `${runnerHome}/x`,
    },
  ];
  assert.deepEqual(publicViews(views, { HOME: runnerHome }), [{ ...views[0], detail: '<HOME>/x' }]);
});
