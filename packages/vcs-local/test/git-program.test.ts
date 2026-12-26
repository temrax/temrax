// The local record store starts the installed Git by its full path, whatever lies in the folder it
// is called from.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { delimiter, dirname, join, win32 } from 'node:path';
import { test, type TestContext } from 'node:test';
import { accountGitPlaces, installedGit, usualGitPlaces } from '../src/git-program.ts';
import { excludedPrograms } from '../../core/test/support/excluded-programs.ts';

const GIT_SOURCE = new URL('../src/git.ts', import.meta.url).href;

test('the installed Git is the first usual place that exists, and no other place', () => {
  const [current, earlier, launcher] = usualGitPlaces('win32');
  assert.deepEqual(
    [current, earlier, launcher].map((place) => place!.replace('C:\\Program Files\\Git\\', '')),
    ['ucrt64\\bin\\git.exe', 'mingw64\\bin\\git.exe', 'cmd\\git.exe'],
  );
  assert.equal(usualGitPlaces('win32').length, 3);
  const only = (...present: (string | undefined)[]) =>
    installedGit('win32', (place) => present.includes(place));
  assert.equal(only(current, earlier, launcher), current);
  assert.equal(only(earlier, launcher), earlier);
  assert.equal(only(launcher), launcher);
  assert.equal(only(), null);
  for (const platform of ['linux', 'darwin'] as const) {
    assert.deepEqual(usualGitPlaces(platform), ['/usr/bin/git']);
    assert.equal(
      installedGit(platform, () => true),
      '/usr/bin/git',
    );
  }
});

test('a Git in the account is found after the usual places, on Windows alone', () => {
  const account = () => 'X:\\people\\dev';
  const places = accountGitPlaces('win32', account);
  assert.deepEqual(
    places.map((place) => place.replace('X:\\people\\dev\\', '')),
    [
      'AppData\\Local\\Programs\\Git\\ucrt64\\bin\\git.exe',
      'AppData\\Local\\Programs\\Git\\mingw64\\bin\\git.exe',
      'AppData\\Local\\Programs\\Git\\cmd\\git.exe',
      'scoop\\apps\\git\\current\\ucrt64\\bin\\git.exe',
      'scoop\\apps\\git\\current\\mingw64\\bin\\git.exe',
      'scoop\\apps\\git\\current\\cmd\\git.exe',
    ],
  );
  const [usual] = usualGitPlaces('win32');
  const allAsked: string[] = [];
  assert.equal(
    installedGit(
      'win32',
      (place) => {
        allAsked.push(place);
        return false;
      },
      account,
    ),
    null,
  );
  assert.deepEqual(allAsked, [...usualGitPlaces('win32'), ...places]);
  const own = places[2]!;
  assert.equal(
    installedGit('win32', (place) => place === own, account),
    own,
  );
  assert.equal(
    installedGit('win32', (place) => [usual, own].includes(place), account),
    usual,
  );
  // A folder that is no path on a drive, or none at all, gives no place; neither does another system.
  for (const folder of [
    '\\\\server\\home\\dev',
    '\\people\\dev',
    '/people/dev',
    'dev',
    '',
    undefined,
  ])
    assert.deepEqual(
      accountGitPlaces('win32', () => folder),
      [],
    );
  for (const platform of ['linux', 'darwin'] as const) {
    let accountCalls = 0;
    const countedAccount = () => {
      accountCalls++;
      return 'X:\\people\\dev';
    };
    assert.deepEqual(accountGitPlaces(platform, countedAccount), []);
    assert.equal(
      installedGit(platform, () => false, countedAccount),
      null,
    );
    assert.equal(accountCalls, 0, `${platform} must never read account folder`);
  }
});

test('CH-2: default accountFolder uses userInfo().homedir and ignores poisoned USERPROFILE/HOME', (t) => {
  const prevUserProfile = process.env.USERPROFILE;
  const prevHome = process.env.HOME;
  t.after(() => {
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  });
  process.env.USERPROFILE = 'Z:\\poisoned-env-profile';
  process.env.HOME = 'Z:\\poisoned-env-home';
  const places = accountGitPlaces('win32');
  const probed: string[] = [];
  installedGit('win32', (place) => {
    probed.push(place);
    return false;
  });
  for (const place of [...places, ...probed]) {
    assert.doesNotMatch(place, /poisoned-env/u);
  }
  const osHome = userInfo().homedir;
  if (/^[a-z]:[\\/]/iu.test(osHome)) {
    assert.equal(
      places[0],
      win32.join(osHome, 'AppData', 'Local', 'Programs', 'Git', 'ucrt64\\bin\\git.exe'),
    );
  } else {
    assert.deepEqual(places, []);
  }
});

test(
  'on this computer the store does not end at the launcher while a real Git stands beside it',
  { skip: process.platform === 'win32' ? false : 'the launcher exists on Windows only' },
  () => {
    const found = installedGit();
    if (found === null || !found.endsWith('\\cmd\\git.exe')) return;
    // Git for Windows keeps the real program in `<name>\bin` of its folder and has moved it before.
    // `bin` and `cmd` themselves hold launchers.
    const home = dirname(dirname(found));
    const real = readdirSync(home, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !['bin', 'cmd'].includes(entry.name.toLowerCase()))
      .map((entry) => join(home, entry.name, 'bin', 'git.exe'))
      .filter((place) => existsSync(place));
    assert.deepEqual(real, [], 'a real Git that the list of usual places does not name');
  },
);

test('a nonstandard Git must come from outside the worktree and package folders', (t) => {
  const git = installedGit();
  if (git === null) return t.skip('no standard Git to link');
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-search-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const checkout = join(root, 'project');
  const cwd = join(checkout, 'nested');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(checkout, '.git'));
  const name = process.platform === 'win32' ? 'git.exe' : 'git';
  const excluded = excludedPrograms(checkout, [name], cwd);
  const bins = [join(checkout, 'bin'), join(root, 'node_modules', 'linked')];
  for (const bin of bins) symlinkSync(dirname(git), bin, 'junction');
  // The bare store has its own exclusion, independent of the checkout containing cwd.
  const store = join(root, 'store');
  execFileSync(git, ['init', '--quiet', '--bare', '--template=', '--initial-branch=main', store], {
    windowsHide: true,
  });
  const standIn = join(store, name);
  if (process.platform === 'win32')
    copyFileSync(join(process.env.SystemRoot!, 'System32', 'where.exe'), standIn);
  else writeFileSync(standIn, '#!/bin/sh\n: > "$0.started"\nexit 2\n', { mode: 0o755 });
  const outside = join(root, 'outside');
  symlinkSync(dirname(git), outside, 'junction');
  const answer = printedIn(
    cwd,
    `import { git, gitInstallation } from ${JSON.stringify(GIT_SOURCE)};
    import assert from 'node:assert/strict';
    import { channel } from 'node:diagnostics_channel';
    const starts = [];
    channel('child_process').subscribe(({process}) => starts.push(process));
    const read = () => git(${JSON.stringify(store)}, ['symbolic-ref', 'HEAD']);
    process.env.PATH = ${JSON.stringify(outside)};
    await read();
    assert.deepEqual(starts.splice(0).map(child => child.spawnfile), [${JSON.stringify(git)}]);
    gitInstallation.find = () => null;
    process.env.PATH = ${JSON.stringify(store)};
    await assert.rejects(read(), /Git was not found/);
    assert.deepEqual(starts, []);
    process.env.PATH = ${JSON.stringify([...excluded.entries, '../bin', ...bins].join(delimiter))};
    await assert.rejects(read(), /Git was not found/);
    assert.deepEqual(starts, []);
    process.env.PATH += ${JSON.stringify(delimiter + outside)};
    const result = await read();
    assert.equal(result.code, 0);
    assert.deepEqual(starts.map(child => child.spawnfile), [${JSON.stringify(join(outside, name))}]);
    console.log(result.output.trim());`,
  );
  assert.equal(answer.trim(), 'refs/heads/main');
  assert.equal(existsSync(standIn + '.started'), false);
  excluded.untouched();
});

/** A folder with a harmless Windows program under the name of Git, as a current folder would hold it. */
function folderWithStandIn(t: TestContext): string {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-vcs-local-')));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  copyFileSync(join(process.env.SystemRoot!, 'System32', 'whoami.exe'), join(folder, 'git.exe'));
  return folder;
}

/** What a fresh Node process prints for `script` in `folder`, with the lookup Windows has by default. */
function printedIn(folder: string, script: string): string {
  // This variable switches the lookup in the current folder off. Some desktop sessions set it, and
  // with it the test would pass whatever the store starts.
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => name.toLowerCase() !== 'nodefaultcurrentdirectoryinexepath',
    ),
  );
  return execFileSync(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: folder,
    env: environment,
    encoding: 'utf8',
    windowsHide: true,
  });
}

test(
  'a program named git.exe in the current folder is not what the store starts',
  { skip: process.platform === 'win32' ? false : 'only Windows looks in the current folder' },
  (t) => {
    const folder = folderWithStandIn(t);
    // The twin: a bare name does start the stand-in in this very process, so the folder is a real trial.
    const byName = printedIn(
      folder,
      `import { execFile } from 'node:child_process';
       execFile('git', ['--version'], { windowsHide: true }, (error, stdout) =>
         console.log(stdout.startsWith('git version') ? 'installed' : 'stand-in'));`,
    );
    assert.equal(byName.trim(), 'stand-in');

    const byStore = printedIn(
      folder,
      `import { git } from ${JSON.stringify(GIT_SOURCE)};
       const { code, output } = await git('.', ['--version']);
       console.log(code, output.startsWith('git version') ? 'installed' : 'stand-in');`,
    );
    assert.equal(byStore.trim(), '0 installed');
  },
);

test(
  'a Git that is at no usual place is found on the search path, and never in the current folder',
  { skip: process.platform === 'win32' ? false : 'only Windows looks in the current folder' },
  (t) => {
    const folder = folderWithStandIn(t);
    const byStore = printedIn(
      folder,
      `import { git, gitInstallation } from ${JSON.stringify(GIT_SOURCE)};
       gitInstallation.find = () => null;
       const { code, output } = await git('.', ['--version']);
       console.log(code, output.startsWith('git version') ? 'search path' : 'stand-in');`,
    );
    assert.equal(byStore.trim(), '0 search path');
  },
);
