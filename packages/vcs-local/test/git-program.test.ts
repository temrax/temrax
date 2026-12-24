// The local record store starts the installed Git by its full path, whatever lies in the folder it
// is called from.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { installedGit, usualGitPlaces } from '../src/git-program.ts';

const GIT_SOURCE = new URL('../src/git.ts', import.meta.url).href;

test('the installed Git is the first usual place that exists, and no other place', () => {
  const [executable, launcher] = usualGitPlaces('win32');
  assert.ok(
    executable!.endsWith('\\mingw64\\bin\\git.exe') && launcher!.endsWith('\\cmd\\git.exe'),
  );
  assert.equal(
    installedGit('win32', () => true),
    executable,
  );
  assert.equal(
    installedGit('win32', (place) => place === launcher),
    launcher,
  );
  assert.equal(
    installedGit('win32', () => false),
    null,
  );
  for (const platform of ['linux', 'darwin'] as const) {
    assert.deepEqual(usualGitPlaces(platform), ['/usr/bin/git']);
    assert.equal(
      installedGit(platform, () => true),
      '/usr/bin/git',
    );
  }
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
