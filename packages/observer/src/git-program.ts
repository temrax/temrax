import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, parse, relative, sep } from 'node:path';

const windows = process.platform === 'win32';
const usual = {
  git: windows
    ? [
        // The real program first: `ucrt64` since Git for Windows 2.56, `mingw64` before.
        'C:\\Program Files\\Git\\ucrt64\\bin',
        'C:\\Program Files\\Git\\mingw64\\bin',
        'C:\\Program Files\\Git\\cmd',
      ]
    : ['/usr/bin'],
  gh: windows
    ? ['C:\\Program Files\\GitHub CLI']
    : ['/usr/bin', '/opt/homebrew/bin', '/usr/local/bin'],
};

function inside(root: string, path: string): boolean {
  const part = relative(root, path);
  return !isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep);
}

/** Search explicitly so Windows never tries the repository before the chosen program. */
export function observerProgram(repository: string, name: 'git' | 'gh'): string | undefined {
  let root: string;
  try {
    root = realpathSync.native(repository);
  } catch {
    return undefined;
  }
  const file = windows ? name + '.exe' : name;
  for (const folder of [...usual[name], ...(process.env.PATH ?? '').split(delimiter)]) {
    if (!isAbsolute(folder) || (windows && parse(folder).root.length < 2)) continue;
    const candidate = join(folder, file);
    if (inside(repository, candidate)) continue;
    try {
      if (!statSync(candidate).isFile()) continue;
      if (inside(root, realpathSync.native(candidate))) continue;
      if (!windows) accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Missing, inaccessible or a broken link. Try the next folder.
    }
  }
  return undefined;
}
