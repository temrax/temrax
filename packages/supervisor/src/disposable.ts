// Short-lived supervisor and Git work must not inherit grants from a shared system temp
// directory. Use the same checks as the helper store on each allocation, even on reuse.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { checkPrivateFolder } from './posix/compiler.ts';
import {
  checkCreatedFolder,
  checkOwnedFolders,
  createOwnedFolder,
  refuseNetworkDrive,
} from './windows/folders.ts';

const windows = process.platform === 'win32';

/** The folder of all work, and those down to it that Windows still has to ask about. */
function workRoot(home: string): { readonly root: string; readonly unchecked: readonly string[] } {
  if (!isAbsolute(home)) throw new Error('invalid-work-home');
  let path = realpathSync.native(home);
  const unchecked: string[] = [];
  // Walk one level at a time so provisioning never follows a redirected parent.
  for (const name of ['.temrax', 'state', 'tmp']) {
    path = join(path, name);
    if (!windows) mkdirSync(path, { recursive: true, mode: 0o700 });
    else if (!existsSync(path)) {
      // Nothing is created below a folder that has not passed.
      if (unchecked.length > 0) checkOwnedFolders(unchecked.splice(0));
      createOwnedFolder(path);
    }
    if (!lstatSync(path).isDirectory()) throw new Error('redirected-work-folder');
    // On Windows the state folder has its own ACL. The enclosing settings directory
    // can inherit grants from the profile and is never used as a work directory.
    if (!windows) checkPrivateFolder(path);
    else if (name !== '.temrax') unchecked.push(path);
  }
  return { root: path, unchecked };
}

type Purpose =
  'temrax-doctor' | 'temrax-records-home' | 'temrax-merge' | 'temrax-verify-index' | 'io';

/** A fresh private directory. The caller removes it after a confirmed end. */
export function disposableFolder(purpose: Purpose, home = homedir()): string {
  if (!/^[a-z-]+$/u.test(purpose)) throw new Error('invalid-work-purpose');
  const { root, unchecked } = workRoot(home);
  // Empty until the folders down to it and the new one itself have passed together.
  let folder: string;
  try {
    folder = mkdtempSync(join(root, purpose + '-'));
  } catch (error) {
    if (windows) refuseNetworkDrive(root);
    throw error;
  }
  try {
    if (windows) checkCreatedFolder(folder, unchecked);
    else checkPrivateFolder(folder);
    return folder;
  } catch (error) {
    try {
      rmdirSync(folder);
    } catch {
      // A changed or filled folder is no longer ours to remove; the refusal is decisive.
    }
    throw error;
  }
}
