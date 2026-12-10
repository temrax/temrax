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

test('a value, an identifier or a token cut off at the end of the text is replaced', () => {
  const environment = { GH_TOKEN: token, HOME: runnerHome };
  // A bound upstream cut the value after its first five characters.
  assert.equal(publicDetail(`failed: ${token.slice(0, 5)}`, environment), 'failed: <GH_TOKEN>');
  const id = ['0f8fad5b', 'd9cb', '469f', 'a165', '70867728950e'].join('-');
  assert.equal(publicDetail(`job ${id.slice(0, 16)}`, {}), 'job <id>');
  const platformToken = ['gh', 'o_', 'A1b2'.repeat(6)].join('');
  assert.equal(publicDetail(`with ${platformToken.slice(0, 7)}`, {}), 'with <token>');
  // Twins: two characters of a value, and an object ID's start, stay.
  assert.equal(
    publicDetail(`failed: ${token.slice(0, 2)}`, environment),
    `failed: ${token.slice(0, 2)}`,
  );
  assert.equal(publicDetail(`bad object ${'e'.repeat(12)}`, {}), `bad object ${'e'.repeat(12)}`);
});

test('identifiers and tokens inside names are replaced', () => {
  const id = ['0f8fad5b', 'd9cb', '469f', 'a165', '70867728950e'].join('-');
  const platformToken = ['gh', 'p_', 'A1b2'.repeat(6)].join('');
  assert.equal(
    publicDetail(`job_${id}.json and cache_${platformToken}`, {}),
    'job_<id>.json and cache_<token>',
  );
  // Twin: a longer hexadecimal run is no UUID.
  const longer = `a${id}`;
  assert.equal(publicDetail(longer, {}), longer);
});

test('a home folder whose user name holds spaces is replaced to the next separator', () => {
  const spaced = ['C:', 'Users', 'Some One'].join('\\');
  const posix = ['', 'home', 'Some One'].join('/');
  assert.equal(
    publicDetail(`${spaced}\\repo and ${posix}/repo`, {}),
    '<home>\\repo and <home>/repo',
  );
});

test('C1 control, bidirectional and zero-width characters become spaces before anything else', () => {
  const marks = String.fromCharCode(0x85, 0x9b, 0x202e, 0x200b, 0xfeff);
  assert.equal(publicDetail(`a${marks}b`, {}), 'a     b');
  // A control character inside a value does not hide it.
  assert.equal(
    publicDetail(`${runnerHome.slice(0, 3)}${String.fromCharCode(0x85)}x`, { HOME: runnerHome }),
    `${runnerHome.slice(0, 3)} x`,
  );
});

test('the detail is shortened only after it was made public', () => {
  const value = 'v'.repeat(20);
  const detail = publicDetail(`${'x'.repeat(290)}${value}`, { SECRET_VALUE: value });
  assert.equal(detail, `${'x'.repeat(290)}<SECRET_VA`);
  assert.ok(!detail.includes('vvv'));
});
