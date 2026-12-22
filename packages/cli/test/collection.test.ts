// What the background run after a delivery inherits. No value that a shell of the project sets may
// lead it to a program or a configuration of the project (docs/design/client-hooks.md).
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync } from 'node:fs';
import { delimiter, dirname, join, parse } from 'node:path';
import test, { type TestContext } from 'node:test';
import { inheritanceOf, startCollection } from '../src/collection.ts';
import { BASE_VARIABLES } from '../src/providers.ts';
import { git } from './support/observed.ts';
import { gitPath, makeHost } from './support/world.ts';

const windows = process.platform === 'win32';
const PLACES = [
  ...['HOME', 'GH_CONFIG_DIR', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'SHELL'],
  ...['XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR'],
  ...['USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR'],
  ...(windows ? ['ComSpec', 'SystemRoot', 'windir', 'ProgramData', 'ProgramFiles'] : []),
];

/** A project with a linked worktree, and a folder beside it. */
function world(t: TestContext) {
  const { root, host } = makeHost(t);
  const main = join(root, 'main');
  const checkout = join(root, 'work');
  const beside = join(root, 'beside');
  for (const folder of [main, beside]) mkdirSync(folder);
  git(main, null, 'init', '--quiet', '--initial-branch=main');
  git(main, null, 'commit', '--quiet', '--allow-empty', '--no-gpg-sign', '-m', 'Start');
  git(main, null, 'worktree', 'add', '--quiet', '-b', 'work', checkout);
  for (const folder of [main, checkout])
    for (const name of ['config', '..config']) mkdirSync(join(folder, name));
  const programs = { git: gitPath(), gh: join(root, 'gh') };
  /** What the background run gets of these variables, from this checkout. */
  function inherited(environment: Record<string, string>, from = checkout) {
    let got: Readonly<Record<string, string | undefined>> | undefined;
    const delivered = { checkout: from, name: 'toy-org/toy-repo', pullRequest: 3, ...programs };
    const background = (_: readonly string[], given: NonNullable<typeof got>) => {
      got = given;
    };
    startCollection({ ...host, environment, background }, delivered);
    assert.ok(got, 'the collection started');
    const { PATH, NoDefaultCurrentDirectoryInExePath, ...rest } = got;
    assert.equal(NoDefaultCurrentDirectoryInExePath, '1');
    return { path: PATH!.split(delimiter), rest };
  }
  const real = realpathSync.native(beside);
  return { root, main, checkout, beside: real, inherited, program: programs.git };
}

const withoutDrive = (path: string) => path.slice(parse(path).root.length - 1);

test('every name that could reach the background run has a rule, and no other one passes', (t) => {
  for (const name of BASE_VARIABLES.win32) assert.ok(inheritanceOf('win32', name), name);
  for (const name of BASE_VARIABLES.posix) assert.ok(inheritanceOf('linux', name), name);
  // The observer reads its own variables by their last part. The store of the project that the host
  // works for stays behind.
  const sources = new URL('../src/', import.meta.url);
  const text = readdirSync(sources)
    .filter((file) => /^observe.*\.ts$/u.test(file))
    .map((file) => readFileSync(new URL(file, sources), 'utf8'))
    .join('\n');
  const parts = new Set([...text.matchAll(/\{prefix\}([A-Z_]+)/gu)].map(([, part]) => part!));
  assert.ok(parts.size > 8, [...parts].join(' '));
  for (const part of [...parts, 'MEASUREMENT_LINE']) {
    const rule = inheritanceOf('linux', `TEMRAX_OBS_TOY_${part}`);
    assert.equal(rule === undefined, part === 'ROOT', part);
  }
  const { inherited } = world(t);
  const others = [
    ...['NODE_OPTIONS', 'NODE_PATH', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'BASH_ENV', 'ENV'],
    ...['GIT_SSH_COMMAND', 'GIT_CONFIG_GLOBAL', 'SSH_ASKPASS', 'GH_PATH', 'TEMRAX_OBS_REPOSITORY'],
    ...['TEMRAX_OBS_TOY_ROOT', 'CLAUDE_PROJECTS', 'GITHUB_REPOSITORY', 'TOY'],
  ];
  assert.deepEqual(inherited(Object.fromEntries(others.map((name) => [name, 'toy']))).rest, {});
});

test('a place passes only outside the project, as the real path, however it is written', (t) => {
  const { root, main, checkout, beside, inherited } = world(t);
  const link = (name: string, target: string) => {
    symlinkSync(target, join(root, name), 'junction');
    return join(root, name);
  };
  const every = (value: string) => Object.fromEntries(PLACES.map((name) => [name, value]));
  const into = link('into', checkout);
  const inside = [
    ...['config', '.', '..', join('..', 'work')],
    ...[checkout, join(checkout, 'config'), join(checkout, '..config'), join(checkout, 'absent')],
    ...[main, join(main, 'config'), join(beside, '..', 'work', 'config')],
    ...[into, join(into, 'config'), join(into, 'absent', 'deeper')],
  ];
  if (windows) {
    const drive = checkout.slice(0, 2);
    const share = `\\\\localhost\\${drive[0]}$${checkout.slice(2)}`;
    inside.push(withoutDrive(checkout), checkout.replaceAll('\\', '/'), checkout.toUpperCase());
    inside.push(`${drive}config`, `\\\\?\\${checkout}`, share, join(share, 'config'));
  }
  for (const value of inside) assert.deepEqual(inherited(every(value)).rest, {}, value);
  // From the main folder it is the same.
  assert.deepEqual(inherited(every(main), main).rest, {});

  const elsewhere = link('elsewhere', beside);
  const outside = [
    [beside, beside],
    [elsewhere, beside],
    [join(elsewhere, 'absent'), join(beside, 'absent')],
  ];
  // Without its drive a path means another folder wherever the program runs.
  if (windows) outside.push([withoutDrive(beside), beside]);
  for (const [value, real] of outside)
    assert.deepEqual(inherited(every(value!)).rest, every(real!), value);
});

test('Git on Windows finds a home of two variables only outside the project', (t) => {
  if (!windows) return;
  const { root, checkout, beside, inherited } = world(t);
  const pair = (path: string) => ({ HOMEDRIVE: path.slice(0, 2), HOMEPATH: path.slice(2) });
  assert.deepEqual(inherited(pair(beside)).rest, { HOME: beside });
  assert.deepEqual(inherited(pair(checkout)).rest, {});
  assert.deepEqual(inherited(pair(join(beside, 'absent'))).rest, {});
  const real = realpathSync.native(root);
  assert.deepEqual(inherited({ ...pair(beside), HOME: root }).rest, { HOME: real });
});

test('the search path, the sign-in and the folders of the observer pass as far as they may', (t) => {
  const { checkout, main, beside, inherited, program } = world(t);
  // As `npx` does, a folder of the project comes first.
  const folders = [join(checkout, 'config'), main, '.', '', 'config', join(beside, 'absent')];
  const { path } = inherited({ PATH: [...folders, beside].join(delimiter) });
  assert.deepEqual(path, [dirname(program), beside]);

  const passed = {
    GH_TOKEN: 'example-token',
    SSH_AUTH_SOCK: join(beside, 'agent'),
    HTTPS_PROXY: 'http://127.0.0.1:9',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
    // The observer only reads there.
    TEMRAX_OBS_TOY_VERIFY_RESULTS: [beside, join(checkout, 'config')].join(delimiter),
    TEMRAX_OBS_TOY_RECORD_REPOSITORY: 'toy-org/toy-repo',
  };
  assert.deepEqual(inherited(passed).rest, passed);
  if (!windows) {
    const lower = { https_proxy: 'http://127.0.0.1:9' };
    assert.deepEqual(inherited({ ...lower, home: beside }).rest, lower);
  }
  // This address would start a program.
  const bus = `unixexec:path=${join(checkout, 'config')}`;
  assert.deepEqual(inherited({ DBUS_SESSION_BUS_ADDRESS: bus }).rest, {});
});
