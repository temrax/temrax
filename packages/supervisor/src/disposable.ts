// Short-lived supervisor and Git work must not inherit grants from a shared system temp
// directory. Use the same checks as the helper store on each allocation, even on reuse.
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { checkPrivateFolder } from './posix/compiler.ts';
import { checkOwnedFolder, createOwnedFolder, ownFolder } from './windows/folders.ts';

const windows = process.platform === 'win32';
const checkFolder = windows ? checkOwnedFolder : checkPrivateFolder;

function workRoot(home: string): string {
  if (!isAbsolute(home)) throw new Error('invalid-work-home');
  let path = realpathSync.native(home);
  // Walk one level at a time so provisioning never follows a redirected parent.
  for (const name of ['.temrax', 'state', 'tmp']) {
    path = join(path, name);
    if (windows) createOwnedFolder(path);
    else mkdirSync(path, { recursive: true, mode: 0o700 });
    if (!lstatSync(path).isDirectory()) throw new Error('redirected-work-folder');
    // On Windows the state folder has its own ACL. The enclosing settings directory
    // can inherit grants from the profile and is never used as a work directory.
    if (!windows || name !== '.temrax') checkFolder(path);
  }
  return path;
}

type Purpose =
  'temrax-doctor' | 'temrax-records-home' | 'temrax-merge' | 'temrax-verify-index' | 'io';

/** A fresh private directory. The caller removes it after a confirmed end. */
export function disposableFolder(purpose: Purpose, home = homedir()): string {
  if (!/^[a-z-]+$/u.test(purpose)) throw new Error('invalid-work-purpose');
  const folder = mkdtempSync(join(workRoot(home), purpose + '-'));
  try {
    if (windows) ownFolder(folder);
    checkFolder(folder);
    return folder;
  } catch (error) {
    rmSync(folder, { recursive: true, force: true });
    throw error;
  }
}
