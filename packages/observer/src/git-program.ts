import { statSync } from 'node:fs';

// Same order as the CLI. A bare name would let the working directory influence which Git runs.
const locations =
  process.platform === 'win32'
    ? ['C:\\Program Files\\Git\\mingw64\\bin\\git.exe', 'C:\\Program Files\\Git\\cmd\\git.exe']
    : ['/usr/bin/git'];

export function installedGit(): string | undefined {
  return locations.find((file) => statSync(file, { throwIfNoEntry: false })?.isFile());
}
