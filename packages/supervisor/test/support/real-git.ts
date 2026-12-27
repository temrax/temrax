// The Git executable the tests start. On Windows, Git for Windows ships launchers (`cmd\git.exe`
// and `bin\git.exe`) that start the real executable as a child, so each call costs two process
// starts. The real one is `ucrt64\bin\git.exe` since 2.56, `mingw64\bin\git.exe` before. A test that
// picks its own Git path uses the real executable when it exists. A test whose statement is about the
// product's default Git path keeps that path and does not use this.
import { accessSync, constants, existsSync } from 'node:fs';
import { delimiter, join, win32 } from 'node:path';

/**
 * The real Git executable behind a Windows launcher path, or the given path when it is not a
 * launcher or the real executable is missing. Any other platform keeps the path.
 */
export function realGitBehind(launcher: string, platform: string = process.platform): string {
  if (platform !== 'win32') return launcher;
  const folder = win32.dirname(launcher);
  const name = win32.basename(folder).toLowerCase();
  if (win32.basename(launcher).toLowerCase() !== 'git.exe') return launcher;
  if (name !== 'cmd' && name !== 'bin') return launcher;
  return (
    ['ucrt64', 'mingw64']
      .map((tree) => win32.join(win32.dirname(folder), tree, 'bin', 'git.exe'))
      .find((real) => existsSync(real)) ?? launcher
  );
}

/** The first `git` on the search path as an absolute path, found without starting a process. */
function firstOnSearchPath(platform: string): string | undefined {
  const file = platform === 'win32' ? 'git.exe' : 'git';
  for (const folder of (process.env.PATH ?? '').split(delimiter)) {
    if (folder === '') continue;
    const candidate = platform === 'win32' ? win32.join(folder, file) : join(folder, file);
    try {
      accessSync(candidate, platform === 'win32' ? constants.F_OK : constants.X_OK);
      return candidate;
    } catch {
      // not in this folder
    }
  }
  return undefined;
}

/**
 * The Git of the test host as an absolute path: the first hit on the search path, on Windows the
 * real executable behind its launcher. Falls back to the bare name when the search path holds none.
 */
export const testGit: string = ((): string => {
  const found = firstOnSearchPath(process.platform);
  return found === undefined ? 'git' : realGitBehind(found);
})();
