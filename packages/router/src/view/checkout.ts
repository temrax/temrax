import { createHash } from 'node:crypto';
import { watch } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { changesText } from './read-functions.ts';
import { SIDES } from './view.ts';
import type { ReviewView } from './view.ts';

// The read-only modes of the checkout; the router restores write modes only to remove it.
const FILE_MODE = 0o444;
const DIRECTORY_MODE = 0o555;
export const CHANGES_FILE = 'changes.txt';

export class CheckoutRefusal extends Error {
  constructor(reason: string) {
    super(`checkout: ${reason}`);
    this.name = 'CheckoutRefusal';
  }
}

// A fresh checkout of one view for one CLI attempt.
export interface Checkout {
  readonly path: string;
  // True while the checkout, its ancestors and their identities are as they were written and no
  // file system event touched them since.
  intact(): Promise<boolean>;
  // Stops watching without changing files when a workload may still be using the checkout.
  retain(): void;
  // Stops watching and removes the checkout.
  remove(): Promise<void>;
}

interface Entry {
  readonly path: string;
  readonly kind: 'file' | 'directory' | 'other';
  readonly mode: number;
  readonly size: number;
  readonly identity: string;
  readonly ctime: number;
  readonly sha256: string | null;
}

async function fingerprint(root: string): Promise<string> {
  const entries: Entry[] = [];
  const visit = async (path: string): Promise<void> => {
    const stats = await lstat(path, { bigint: true });
    const kind = stats.isFile() ? 'file' : stats.isDirectory() ? 'directory' : 'other';
    entries.push({
      path: relative(root, path),
      kind,
      mode: Number(stats.mode),
      size: Number(stats.size),
      identity: `${stats.dev}:${stats.ino}`,
      ctime: Number(stats.ctimeNs),
      sha256:
        kind === 'file'
          ? createHash('sha256')
              .update(await readFile(path))
              .digest('hex')
          : null,
    });
    if (kind === 'directory')
      for (const name of (await readdir(path)).sort()) await visit(join(path, name));
  };
  await visit(root);
  return JSON.stringify(entries);
}

// The canonical path and identity of every ancestor of a directory.
async function ancestry(path: string): Promise<string> {
  const chain: string[] = [];
  for (let current = path; ; current = dirname(current)) {
    const stats = await lstat(current, { bigint: true });
    chain.push(`${current}|${stats.dev}:${stats.ino}|${stats.isSymbolicLink()}`);
    if (dirname(current) === current) break;
  }
  return chain.join('\n');
}

async function setModes(root: string, file: number, directory: number): Promise<void> {
  const visit = async (path: string): Promise<void> => {
    const stats = await lstat(path);
    if (stats.isDirectory()) {
      if (directory > file) await chmod(path, directory);
      for (const name of await readdir(path)) await visit(join(path, name));
      if (directory <= file) await chmod(path, directory);
    } else if (stats.isFile()) await chmod(path, file);
  };
  await visit(root);
}

// Writes the released files of both sides under `base/` and `candidate/` and the change list with
// every released diff as `changes.txt`, below a fresh directory in `parent`. Only released texts
// are written: no Git object, no link, nothing withheld.
async function writeView(view: ReviewView, root: string): Promise<void> {
  for (const side of SIDES)
    for (const file of view.files[side]) {
      const target = resolve(root, side, ...file.path.split('/'));
      if (!target.startsWith(`${resolve(root, side)}${sep}`))
        throw new CheckoutRefusal('path outside the checkout');
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, file.text, { flag: 'wx' });
    }
  for (const side of SIDES) await mkdir(join(root, side), { recursive: true });
  await writeFile(join(root, CHANGES_FILE), changesText(view), { flag: 'wx' });
}

/** The empty folder for temporary files of the attempt that reads `checkout`: beside it, never in it. */
export const temporaryFolder = (checkout: string): string => `${checkout}-temp`;

export async function openCheckout(view: ReviewView, parent: string): Promise<Checkout> {
  if (!isAbsolute(parent) || (await realpath(parent)) !== resolve(parent))
    throw new CheckoutRefusal('the checkout root must be an absolute canonical directory');
  const root = await mkdtemp(join(parent, 'view-'));
  // What the client left there may still be open for a moment. That is no reason to lose its answer.
  const removeTemporary = () =>
    rm(temporaryFolder(root), { recursive: true, force: true }).catch(() => undefined);
  let watchers: FSWatcher[] = [];
  try {
    await writeView(view, root);
    await setModes(root, FILE_MODE, DIRECTORY_MODE);
    await mkdir(temporaryFolder(root), { mode: 0o700 });
    const expected = await fingerprint(root);
    const lineage = await ancestry(root);
    // A rename event (an entry added, removed or moved) marks the checkout as touched. Content and
    // mode changes move an entry's ctime, which the fingerprint holds; a plain read moves nothing
    // (some hosts report reads as change events, which are therefore not counted).
    let touched = false;
    const note = () => {
      touched = true;
    };
    // Every link of the path the CLI resolves is watched: the checkout recursively, and each
    // ancestor in its own parent, so a move or replacement of any of them during the call counts
    // even when it is restored before the end.
    const links: { folder: string; name: string }[] = [];
    for (let current = root; dirname(current) !== current; current = dirname(current))
      links.push({ folder: dirname(current), name: basename(current) });
    watchers = [
      watch(root, { recursive: true }, (event) => event === 'rename' && note()),
      ...links.map(({ folder, name }) =>
        watch(folder, { recursive: false }, (event, file) => {
          if (event === 'rename' && (file === null || file === name)) note();
        }),
      ),
    ];
    for (const watcher of watchers) watcher.on('error', note);
    let removed = false;
    const retain = () => {
      removed = true;
      for (const watcher of watchers) watcher.close();
    };
    return {
      path: root,
      intact: async () => {
        if (touched || removed) return false;
        try {
          return (
            (await realpath(root)) === root &&
            (await ancestry(root)) === lineage &&
            (await fingerprint(root)) === expected &&
            !touched
          );
        } catch {
          return false;
        }
      },
      retain,
      remove: async () => {
        retain();
        await setModes(root, 0o644, 0o755);
        await rm(root, { recursive: true, force: true });
        await removeTemporary();
      },
    };
  } catch (error) {
    for (const watcher of watchers) watcher.close();
    await setModes(root, 0o644, 0o755).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
    await removeTemporary();
    throw error instanceof CheckoutRefusal
      ? error
      : new CheckoutRefusal('the view could not be written');
  }
}
