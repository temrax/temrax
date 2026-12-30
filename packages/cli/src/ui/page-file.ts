// The file of a page. Only the user can read it, and another call of the CLI never finds half of one.
import { randomUUID } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { createOwnFolder, takeBack } from '../places.ts';

type Environment = Readonly<Record<string, string | undefined>>;

/** Windows refuses what another call is changing at this moment, so it is tried again for a second. */
async function insisting<T>(platform: NodeJS.Platform, work: () => T): Promise<T> {
  for (let left = platform === 'win32' ? 20 : 0; ; left -= 1)
    try {
      return work();
    } catch (error) {
      if (left === 0) throw error;
      await setTimeout(50);
    }
}

/** Creates `folder` below `root` or takes it back for the user alone. It throws at a link. */
export async function claimPageFolder(
  root: string,
  folder: string,
  platform: NodeJS.Platform,
  environment: Environment,
): Promise<void> {
  createOwnFolder(root, folder, platform, environment);
  // On Windows the page has the rights of its folder.
  await insisting(platform, () => takeBack(folder, platform, environment));
}

/** Replaces the page `name` in one step and gives its path. */
export async function replacePage(
  folder: string,
  name: string,
  html: string | Buffer,
  platform: NodeJS.Platform,
): Promise<string> {
  const file = join(folder, name);
  const draft = join(folder, `${name}.${randomUUID()}.tmp`);
  try {
    await insisting(platform, () => writeFileSync(draft, html, { flag: 'wx', mode: 0o600 }));
    await insisting(platform, () => renameSync(draft, file));
  } finally {
    rmSync(draft, { force: true });
  }
  return file;
}
