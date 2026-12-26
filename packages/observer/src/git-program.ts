import { programOnPath } from '@temrax/core/project-files';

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

/** Prefer the usual installation, then search outside the repository. */
export function observerProgram(repository: string, name: 'git' | 'gh'): string | undefined {
  const file = windows ? name + '.exe' : name;
  return programOnPath([repository], [file], process.env.PATH, usual[name])?.found;
}
