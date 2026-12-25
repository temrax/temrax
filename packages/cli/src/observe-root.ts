import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { folderKey } from '@temrax/telemetry';
import type { Host } from './host.ts';
import { createPrivateFolder, placesOf, realHome } from './places.ts';

const REMEMBERED_MAIN_REF = /^refs\/(?:heads|remotes\/[^/\s]+)\/[A-Za-z0-9._/-]{1,255}$/u;

/**
 * How a folder the command reads from stands, asked of the file system without following a link:
 * `absent`, a real `folder`, or `refused` (a link, a junction, a file or anything else).
 */
export function rootState(
  platform: NodeJS.Platform,
  path: string,
): 'absent' | 'folder' | 'refused' {
  // The spelling is resolved first (a trailing separator or `.` would make the system follow a
  // link of the last name), then the folder must be what the operating system resolves it to: no
  // link, at its own name or among its parents.
  const resolved = resolve(path);
  const stat = lstatSync(resolved, { throwIfNoEntry: false });
  if (stat === undefined) return 'absent';
  if (!stat.isDirectory()) return 'refused';
  let real: string;
  try {
    real = realpathSync.native(resolved);
  } catch {
    return 'refused';
  }
  return folderKey(platform, real) === folderKey(platform, resolved) ? 'folder' : 'refused';
}

// A linked checkout has a .git file. The hook can check the ancestry without
// opening the client input or asking a possibly unrelated repository for its refs.
export function checkoutOf(root: string): string | null {
  let folder = resolve(root);
  for (;;) {
    if (lstatSync(join(folder, '.git'), { throwIfNoEntry: false })) return folder;
    const parent = dirname(folder);
    if (parent === folder) return null;
    folder = parent;
  }
}

export const insideCheckout = (root: string) => checkoutOf(root) !== null;

/** Main checkout path for a worktree or main repository (without invoking Git). */
export function mainCheckoutFolder(checkout: string): string {
  try {
    const text = readFileSync(join(checkout, '.git'), 'utf8');
    const main = /^gitdir: (.+)[\\/]\.git[\\/]worktrees[\\/][^\\/]+\s*$/u.exec(text)?.[1];
    const resolved = main === undefined ? checkout : resolve(checkout, main);
    return realpathSync.native(resolved);
  } catch {
    try {
      return realpathSync.native(checkout);
    } catch {
      return resolve(checkout);
    }
  }
}

/** Stable observation state folder name for `mainPath`, shared by `deliver`, `observe`, and `ui`. */
export function observationFolderName(platform: NodeJS.Platform, mainPath: string): string {
  const name = basename(mainPath);
  const digest = createHash('sha256')
    .update(folderKey(platform, mainPath) ?? mainPath)
    .digest('hex');
  return `${name.replace(/[^A-Za-z0-9._-]/gu, '-').slice(0, 40)}-${digest.slice(0, 12)}`;
}

/** Remembers the GitHub-reported default branch ref for standalone `observe` and `ui` runs. */
export function rememberDefaultBranch(
  host: Pick<Host, 'home' | 'platform' | 'environment'>,
  repository: string,
  ref: string,
): void {
  if (!REMEMBERED_MAIN_REF.test(ref)) return;
  try {
    const state = placesOf(realHome(host.home)).state;
    createPrivateFolder(state, host.platform, host.environment);
    const folder = join(
      state,
      'observation',
      observationFolderName(host.platform, mainCheckoutFolder(repository)),
    );
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'default-branch'), `${ref}\n`, 'utf8');
  } catch {
    /* Best-effort cache for observe/ui; never blocks delivery. */
  }
}

/** Reads the GitHub-reported default branch ref remembered by a previous `deliver` for `mainPath`. */
export function readRememberedDefaultBranch(
  host: Pick<Host, 'home' | 'platform'>,
  mainPath: string,
): string | null {
  try {
    const state = placesOf(realHome(host.home)).state;
    const folder = join(state, 'observation', observationFolderName(host.platform, mainPath));
    const text = readFileSync(join(folder, 'default-branch'), 'utf8').trim();
    return REMEMBERED_MAIN_REF.test(text) ? text : null;
  } catch {
    return null;
  }
}
