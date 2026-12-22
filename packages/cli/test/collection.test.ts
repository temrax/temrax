// The environment of the background run after a delivery. A shell of the project can set any variable.
// None may lead the run to a program or a configuration of the project (docs/design/client-hooks.md).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { backgroundEnvironment } from '../src/collection.ts';
import { fetchMain } from '../src/fetch-main.ts';
import { git } from './support/observed.ts';
import { gitPath, makeHost } from './support/world.ts';

const windows = process.platform === 'win32';
const { homedir: account } = userInfo();
const settings = windows
  ? join(account, 'AppData', 'Roaming', 'GitHub CLI')
  : join(account, '.config', 'gh');
// The variables by which Git, SSH, the GitHub CLI, Node, the C library and Windows find a program or a
// configuration, and one that nobody knows.
const NAMES = [
  ...['HOME', 'USERPROFILE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'ProgramFiles'],
  ...['SystemRoot', 'windir', 'SystemDrive', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR'],
  ...['XDG_CONFIG_HOME', 'XDG_CONFIG_DIRS', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR'],
  ...['PATH', 'SHELL', 'ENV', 'BASH_ENV', 'LANG', 'LC_ALL', 'LANGUAGE', 'LOCPATH', 'TERMINFO'],
  ...['GIT_SSH_COMMAND', 'GIT_CONFIG_GLOBAL', 'GIT_EXEC_PATH', 'SSH_AUTH_SOCK', 'SSH_ASKPASS'],
  ...['GH_CONFIG_DIR', 'GH_PATH', 'GH_BROWSER', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'CURL_HOME'],
  ...['NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS', 'OPENSSL_CONF', 'LD_PRELOAD'],
  ...['LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES', 'DBUS_SESSION_BUS_ADDRESS', 'TOY'],
  ...['TEMRAX_OBS_REPOSITORY', 'TEMRAX_OBS_TOY_ROOT'],
];
const every = (value: string) => Object.fromEntries(NAMES.map((name) => [name, value]));

/** A project with a linked worktree, both named so that their parent looks like a configuration. */
function world(t: TestContext) {
  const { root, host } = makeHost(t);
  const place = join(root, 'projects');
  const main = join(place, 'gh');
  const checkout = join(place, 'GitHub CLI');
  const beside = join(root, 'beside');
  for (const folder of [place, main, beside]) mkdirSync(folder);
  git(main, null, 'init', '--quiet', '--initial-branch=main');
  git(main, null, 'commit', '--quiet', '--allow-empty', '--no-gpg-sign', '-m', 'Start');
  git(main, null, 'worktree', 'add', '--quiet', '-b', 'work', checkout);
  for (const folder of [main, checkout]) mkdirSync(join(folder, 'gh'));
  const made = (environment: Record<string, string>, home = host.home) =>
    backgroundEnvironment({ platform: process.platform, environment, home }, gitPath());
  const link = (name: string, target: string) => {
    symlinkSync(target, join(root, name), 'junction');
    return join(root, name);
  };
  return { root, place, main, checkout, beside, home: realpathSync.native(host.home), made, link };
}

test('no variable that leads into the project changes the environment, however it is written', (t) => {
  const { place, main, checkout, beside, home, made, link } = world(t);
  const plain = made({});
  assert.deepEqual([plain.HOME, plain.GH_CONFIG_DIR, plain.LC_ALL], [home, settings, 'C']);
  assert.equal(plain.PATH!.split(delimiter)[0], dirname(gitPath()));

  const into = link('into', checkout);
  const inside = [
    ...['.', '..', 'gh', join('..', 'gh'), ''],
    ...[checkout, join(checkout, 'gh'), join(checkout, 'absent'), main, join(main, 'gh')],
    ...[into, join(into, 'gh'), join(beside, '..', 'projects', 'gh')],
    // One good entry does not carry a bad one.
    [beside, checkout].join(delimiter),
    `unixexec:path=${join(checkout, 'gh')}`,
  ];
  if (windows) {
    const drive = checkout.slice(0, 2);
    const share = `\\\\localhost\\${drive[0]}$${checkout.slice(2)}`;
    inside.push(checkout.slice(2), checkout.replaceAll('\\', '/'), checkout.toUpperCase(), share);
    inside.push(`${drive}gh`, `\\\\?\\${checkout}`, join(share, 'gh'), `${main}.\\gh`);
  }
  for (const value of inside) {
    assert.deepEqual(made(every(value)), plain, value);
    // The home itself, as this process found it.
    assert.equal(made({}, value).HOME, account, value);
  }
  // The parent is no part of the project, but what the GitHub CLI looks for below it can be.
  for (const name of ['XDG_CONFIG_HOME', 'APPDATA'])
    assert.deepEqual(made({ [name]: place }), plain, name);
});

test('Windows puts back no variable of the project that the run was not given', (t) => {
  const { root, checkout, made } = world(t);
  const show = join(root, 'show.mjs');
  writeFileSync(show, 'console.log(JSON.stringify(process.env));');
  const start = join(root, 'start.mjs');
  writeFileSync(
    start,
    `import { spawnSync } from 'node:child_process';
const env = JSON.parse(process.argv[3]);
process.stdout.write(spawnSync(process.execPath, [process.argv[2]], { env }).stdout);`,
  );
  // The process that delivers has the project's values itself.
  const names = ['HOME', 'USERPROFILE', 'HOMEPATH', 'TEMP', 'TMP', 'windir', 'APPDATA', 'TOY'];
  const hostile = Object.fromEntries(names.map((name) => [name, checkout]));
  const environment = JSON.stringify(made(hostile));
  const { stdout } = spawnSync(process.execPath, [start, show, environment], {
    env: { ...hostile, ...(windows ? { SystemRoot: process.env.SystemRoot } : {}) },
    encoding: 'utf8',
  });
  const got: Record<string, string> = JSON.parse(stdout);
  assert.equal(got.LC_ALL, 'C');
  assert.deepEqual(
    Object.entries(got).filter(([, value]) => value.includes('projects')),
    [],
  );
});

test('the fetch gets the certificates of the user and none of their Git settings', async (t) => {
  // A script stands in for Git, which Windows does not start by itself.
  if (windows) return;
  const { root, beside } = world(t);
  const [program, seen] = [join(root, 'git'), join(root, 'seen')];
  writeFileSync(program, `#!/bin/sh\nenv > '${seen}'\n`, { mode: 0o755 });
  const certificate = join(beside, 'company.pem');
  const before = process.env.SSL_CERT_FILE;
  t.after(() => {
    if (before === undefined) delete process.env.SSL_CERT_FILE;
    else process.env.SSL_CERT_FILE = before;
  });
  process.env.SSL_CERT_FILE = certificate;
  await fetchMain(root, 'refs/remotes/origin/main', { git: program, gh: undefined }, null);
  const lines = readFileSync(seen, 'utf8').split('\n');
  for (const line of [`GIT_SSL_CAINFO=${certificate}`, 'GIT_CONFIG_GLOBAL=/dev/null'])
    assert.ok(lines.includes(line), line);
});

test("the user's own places, sign-in and proxies reach the run", (t) => {
  const { root, beside, home, made, link } = world(t);
  const real = realpathSync.native(beside);
  mkdirSync(join(beside, 'gh'));
  mkdirSync(join(beside, 'GitHub CLI'));
  const plain = made({});
  const changed = (environment: Record<string, string>) =>
    Object.fromEntries(
      Object.entries(made(environment)).filter(([name, value]) => plain[name] !== value),
    );
  const elsewhere = link('elsewhere', beside);
  assert.deepEqual(changed({ GH_CONFIG_DIR: elsewhere }), { GH_CONFIG_DIR: real });
  assert.deepEqual(changed({ XDG_CONFIG_HOME: beside }), { GH_CONFIG_DIR: join(real, 'gh') });
  if (windows) {
    const found = { GH_CONFIG_DIR: join(real, 'GitHub CLI') };
    assert.deepEqual(changed({ AppData: beside }), found);
    assert.deepEqual(changed({ AppData: beside.slice(2) }), found);
  }
  const homes = [made({}, elsewhere).HOME, made({}, account).HOME, made({}, join(root, 'no')).HOME];
  assert.deepEqual(homes, [real, account, account]);
  if (windows) assert.deepEqual([plain.USERPROFILE, plain.HOMEPATH], [home, '']);

  const passed = {
    GH_TOKEN: 'example-token',
    HTTPS_PROXY: 'http://127.0.0.1:9',
    no_proxy: 'example.invalid',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
    SSL_CERT_DIR: [real, home].join(delimiter),
    // The observer only reads there.
    TEMRAX_OBS_TOY_VERIFY_RESULTS: beside,
    TEMRAX_OBS_TOY_RECORD_REPOSITORY: 'toy-org/toy-repo',
  };
  assert.deepEqual(changed(passed), passed);
});
