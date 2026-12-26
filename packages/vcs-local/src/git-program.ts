import { existsSync } from 'node:fs';
import { userInfo } from 'node:os';
import { win32 } from 'node:path';

// The usual places of Git, in order. On Windows the real executable comes first: the launcher in
// `cmd` starts it as a child, so each call through the launcher costs a second process start. Git
// for Windows keeps the real one in `ucrt64` since 2.56 and kept it in `mingw64` before.
const USUAL_GIT: Readonly<Record<'win32' | 'other', readonly string[]>> = {
  win32: [
    'C:\\Program Files\\Git\\ucrt64\\bin\\git.exe',
    'C:\\Program Files\\Git\\mingw64\\bin\\git.exe',
    'C:\\Program Files\\Git\\cmd\\git.exe',
  ],
  other: ['/usr/bin/git'],
};

/** Where an installed Git is expected on a platform, the place to try first at the front. */
export function usualGitPlaces(platform: NodeJS.Platform): readonly string[] {
  return USUAL_GIT[platform === 'win32' ? 'win32' : 'other'];
}

/** The account folder as the operating system names it, never as a variable does. */
export function accountFolder(): string | undefined {
  try {
    return userInfo().homedir;
  } catch {
    return undefined;
  }
}

/**
 * Where Git lies on Windows when a person installed it without administrator rights: the folder
 * its own installer takes then, and the one of Scoop. Both hang below the account folder that
 * `account` gives; a folder that is no path on a drive gives no place.
 */
export function accountGitPlaces(
  platform: NodeJS.Platform,
  account: () => string | undefined = accountFolder,
): readonly string[] {
  if (platform !== 'win32') return [];
  const folder = account();
  if (!folder || !/^[a-z]:[\\/]/iu.test(folder)) return [];
  return [
    win32.join(folder, 'AppData', 'Local', 'Programs', 'Git'),
    win32.join(folder, 'scoop', 'apps', 'git', 'current'),
  ].flatMap((home) =>
    ['ucrt64\\bin\\git.exe', 'mingw64\\bin\\git.exe', 'cmd\\git.exe'].map((file) =>
      win32.join(home, file),
    ),
  );
}

/**
 * The installed Git by its full path: the first usual place that exists, then the first in the
 * account, or `null`. No place comes from the search path or the environment. `exists` is the
 * file check and `account` the account folder; tests replace them.
 */
export function installedGit(
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
  account: () => string | undefined = accountFolder,
): string | null {
  return (
    [...usualGitPlaces(platform), ...accountGitPlaces(platform, account)].find((place) =>
      exists(place),
    ) ?? null
  );
}
