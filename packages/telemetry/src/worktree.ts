import { posix, win32 } from 'node:path';
import { pseudonym } from './event-line.ts';

// Case is folded where the file system folds it (Windows, macOS) and kept elsewhere.
export const folds = (platform: NodeJS.Platform) => platform === 'win32' || platform === 'darwin';

/**
 * A folder as a comparison key, by the path rules of the platform and nothing else: absolute, no
 * NUL, normalized by the platform's own path module, without trailing separators (on Windows `\`
 * and `/`; elsewhere only `/`, where a backslash is a character of a name), case folded only where
 * the file system folds it. Nothing here touches the file system: a folder a record names is only
 * text and is never resolved, so a recorded network share can never make the reading reach the
 * network. `null` for anything that is no absolute folder.
 */
export function folderKey(platform: NodeJS.Platform, folder: string): string | null {
  if (typeof folder !== 'string' || folder.length === 0 || folder.includes('\0')) return null;
  const windows = platform === 'win32';
  const path = windows ? win32 : posix;
  if (!path.isAbsolute(folder)) return null;
  const normal = path.normalize(folder);
  const root = path.parse(normal).root;
  const trimmed =
    normal.length > root.length ? normal.replace(windows ? /[\\/]+$/u : /\/+$/u, '') : normal;
  return folds(platform) ? trimmed.toLowerCase() : trimmed;
}

/** Resolve the live folder before folding its spelling. Recorded paths stay text only. */
export function hookWorktree(
  platform: NodeJS.Platform,
  cwd: string | null,
  realpath: (folder: string) => string,
): string | null {
  if (!cwd || cwd.includes('\0')) return null;
  // A drive-relative name depends on process state. Never resolve a share or device name.
  if (platform === 'win32' ? !/^[A-Za-z]:[\\/]/u.test(cwd) : !posix.isAbsolute(cwd)) return null;
  try {
    const folder = folderKey(platform, realpath(cwd));
    return folder === null ? null : pseudonym('worktree', folder);
  } catch {
    // An unavailable folder supplies no placement evidence. The time edge still stands.
    return null;
  }
}
