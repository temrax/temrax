import { existsSync } from 'node:fs';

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

/**
 * The installed Git by its full path: the first usual place that exists, or `null`. No place comes
 * from the search path or the environment. `exists` is the file check; tests replace it.
 */
export function installedGit(
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
): string | null {
  return usualGitPlaces(platform).find((place) => exists(place)) ?? null;
}
