import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { checkOwnedFolder, ownFolder } from './windows/folders.ts';

// Recursive mkdir returns the first directory it created. Make the parent separately
// so only the process which created the final job directory assigns its owner.
export function createJobDirectory(folder: string): void {
  if (process.platform !== 'win32') {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    return;
  }
  mkdirSync(dirname(folder), { recursive: true });
  try {
    mkdirSync(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return;
  }
  ownFolder(folder);
}

// A slot writes its reservation marker before start performs the usual check.
export function prepareSlotDirectory(folder: string): void {
  createJobDirectory(folder);
  if (process.platform === 'win32') checkOwnedFolder(folder);
}
