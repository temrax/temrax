import { lstatSync, mkdirSync, realpathSync, rmdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { HelperFailure } from './helper.ts';
import { checkOwnedFolder, ownFolder } from './windows/folders.ts';

/** The job directory itself failed setup, before any reservation or marker. */
export class JobFolderFailure extends HelperFailure {
  readonly folder: string;

  constructor(folder: string, failure: HelperFailure) {
    super(failure.record);
    this.folder = folder;
  }
}

/** Only a successful, nonrecursive mkdir proves this caller created the leaf. */
function createLeaf(folder: string): boolean {
  mkdirSync(dirname(folder), { recursive: true });
  try {
    mkdirSync(folder);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

/** Windows may give a new job to Administrators even under a private parent. */
export function prepareJobFolder(path: string): void {
  if (process.platform !== 'win32') {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    return;
  }
  const folder = resolve(path);
  const created = createLeaf(folder);
  const fresh = created ? lstatSync(folder, { bigint: true }) : undefined;
  try {
    if (fresh) {
      if (
        !fresh.isDirectory() ||
        realpathSync.native(folder).toLowerCase() !== folder.toLowerCase()
      )
        throw new Error('redirected-slot');
      ownFolder(folder);
    }
    checkOwnedFolder(folder);
  } catch (error) {
    if (fresh?.isDirectory()) {
      try {
        const now = lstatSync(folder, { bigint: true });
        if (now.isDirectory() && now.dev === fresh.dev && now.ino === fresh.ino) rmdirSync(folder);
      } catch {
        // A changed or nonempty folder stays. The original setup failure is decisive.
      }
    }
    if (error instanceof HelperFailure) throw new JobFolderFailure(folder, error);
    throw error;
  }
}
