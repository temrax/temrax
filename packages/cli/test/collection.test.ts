// The environment of the background run after a delivery. Beside the Git and the GitHub CLI of the
// delivery, the tokens and the proxies, nothing of the shell reaches it (docs/design/client-hooks.md).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { backgroundEnvironment } from '../src/collection.ts';
import { accountHome } from './support/account-home.ts';
import { gitPath, makeHost } from './support/world.ts';

const windows = process.platform === 'win32';
// The variables by which Git, SSH, the GitHub CLI, Node, the C library, the observer and Windows find
// a program, a folder or a configuration, and one that nobody knows.
const NAMES = [
  ...['HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA'],
  ...['SystemRoot', 'windir', 'SystemDrive', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR'],
  ...['ProgramFiles', 'XDG_CONFIG_HOME', 'XDG_CONFIG_DIRS', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR'],
  ...['PATH', 'SHELL', 'ENV', 'BASH_ENV', 'LANG', 'LC_ALL', 'LANGUAGE', 'LOCPATH', 'TERMINFO'],
  ...['GIT_SSH_COMMAND', 'GIT_CONFIG_GLOBAL', 'GIT_EXEC_PATH', 'SSH_AUTH_SOCK', 'SSH_ASKPASS'],
  ...['GH_CONFIG_DIR', 'GH_PATH', 'GH_HOST', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'CURL_HOME'],
  ...[
    'NODE_OPTIONS',
    'NODE_PATH',
    'NODE_EXTRA_CA_CERTS',
    'NODE_V8_COVERAGE',
    'OPENSSL_CONF',
    'LD_PRELOAD',
  ],
  ...['LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES', 'DBUS_SESSION_BUS_ADDRESS', 'TOY'],
  ...['TEMRAX_OBS_REPOSITORY', 'TEMRAX_OBS_TOY_ROOT', 'TEMRAX_OBS_TOY_CLAUDE_PROJECTS'],
];
const every = (value: string) => Object.fromEntries(NAMES.map((name) => [name, value]));

/** The home of the user's account, and a folder made by somebody else that looks like a system. */
function world(t: TestContext) {
  const { root, host } = makeHost(t);
  accountHome(t, host.home);
  const foreign = join(root, 'foreign');
  for (const name of ['System32', 'gh', 'GitHub CLI', 'bin'])
    mkdirSync(join(foreign, name), { recursive: true });
  for (const name of ['whoami.exe', 'icacls.exe', 'taskkill.exe'])
    writeFileSync(join(foreign, 'System32', name), 'foreign');
  const made = (environment: Record<string, string>, home = host.home) =>
    backgroundEnvironment({ platform: process.platform, environment, home }, gitPath());
  return { root, foreign, home: host.home, made };
}

test('no variable but the sign-in and the proxies changes the environment of the run', (t) => {
  const { foreign, home, made } = world(t);
  const plain = made({})!;
  assert.equal(plain.HOME, home);
  assert.equal(plain.PATH!.split(delimiter)[0], dirname(gitPath()));
  if (windows) {
    const { SystemRoot, windir, SystemDrive, USERPROFILE, HOMEPATH, GH_CONFIG_DIR } = plain;
    assert.deepEqual([SystemRoot, windir, SystemDrive], ['C:\\Windows', 'C:\\Windows', 'C:']);
    assert.deepEqual([USERPROFILE, HOMEPATH], [home, '']);
    assert.equal(GH_CONFIG_DIR, join(home, 'AppData', 'Roaming', 'GitHub CLI'));
  } else assert.equal(plain.GH_CONFIG_DIR, join(home, '.config', 'gh'));
  // A folder of the project or any other one that is there, written in whatever way.
  const values = [foreign, join(foreign, 'gh'), foreign.slice(2), '.', '..', '', 'C:', '/', home];
  for (const value of values) assert.deepEqual(made(every(value)), plain, value);

  const taken = {
    ...{ GH_TOKEN: 'example-token', GITHUB_TOKEN: 'example-token' },
    ...{ HTTPS_PROXY: 'http://127.0.0.1:9', no_proxy: 'example.invalid' },
  };
  assert.deepEqual(made({ ...every(foreign), ...taken }), { ...plain, ...taken });
  const enterprise = {
    ...taken,
    GH_ENTERPRISE_TOKEN: 'enterprise-one',
    GITHUB_ENTERPRISE_TOKEN: 'enterprise-two',
  };
  assert.deepEqual(made({ ...every(foreign), ...enterprise }), { ...plain, ...enterprise });
});

test('the run starts only from the home of the user account', (t) => {
  const { root, foreign, home, made } = world(t);
  assert.equal(made({}, foreign), null);
  // Another way to the same home is the same home.
  const link = join(root, 'link');
  symlinkSync(home, link, 'junction');
  assert.deepEqual(made({}, link), made({}));
});

test('neither Windows nor Node puts back a variable, and no program is found in the working folder', (t) => {
  const { root, foreign, made } = world(t);
  const show = join(root, 'show.mjs');
  // As the observer does, it calls Git by its name in the folder of the project.
  writeFileSync(
    show,
    `import { execFileSync } from 'node:child_process';
const git = execFileSync('git', ['--version'], { cwd: process.argv[2], encoding: 'utf8' });
console.log(JSON.stringify({ ...process.env, git }));`,
  );
  if (windows) copyFileSync('C:\\Windows\\System32\\where.exe', join(foreign, 'git.exe'));
  const start = join(root, 'start.mjs');
  writeFileSync(
    start,
    `import { spawnSync } from 'node:child_process';
const [, , show, environment, folder] = process.argv;
const env = JSON.parse(environment);
process.stdout.write(spawnSync(process.execPath, [show, folder], { env }).stdout);`,
  );
  // The process that delivers has the foreign values itself.
  const names = [
    'HOME',
    'USERPROFILE',
    'HOMEDRIVE',
    'HOMEPATH',
    'TEMP',
    'TMP',
    'windir',
    'NODE_V8_COVERAGE',
    'TOY',
  ];
  const hostile = Object.fromEntries(names.map((name) => [name, foreign]));
  const environment = JSON.stringify(made(hostile));
  const { stdout } = spawnSync(process.execPath, [start, show, environment, foreign], {
    env: { ...hostile, ...(windows ? { SystemRoot: process.env.SystemRoot } : {}) },
    encoding: 'utf8',
  });
  const got: Record<string, string> = JSON.parse(stdout);
  assert.equal(got.LC_ALL, 'C');
  assert.match(got.git!, /^git version /u);
  assert.deepEqual(
    Object.entries(got).filter(([, value]) => value.includes('foreign')),
    [],
  );
});
