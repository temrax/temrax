// The local record store starts the installed Git by its full path, whatever lies in the folder it
// is called from.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { installedGit, usualGitPlaces } from '../src/git-program.ts';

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
