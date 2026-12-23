import { randomUUID } from 'node:crypto';
import { watch } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import { appendFile, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

type Listener = (event: string, name: string | null) => void;

/** What the watch needs from the system; a test brings its own. */
export interface WatchSystem {
  readonly platform: NodeJS.Platform;
  readonly watch: (
    folder: string,
    options: { readonly recursive: boolean },
    listener: Listener,
  ) => Pick<FSWatcher, 'close' | 'on'>;
  /** A clock that only runs forward, in milliseconds. */
  readonly now: () => number;
  readonly pause: (ms: number) => Promise<unknown>;
}

/** On a hosted Mac the sign arrived within 200 ms; a busy computer may take far longer. */
const SIGN_LIMIT_MS = 10_000;
const SIGN_AGAIN_MS = 20;
const thisSystem: WatchSystem = {
  platform: process.platform,
  watch,
  now: () => performance.now(),
  pause: (ms) => delay(ms),
};

type Watcher = Pick<FSWatcher, 'close' | 'on'>;

export interface FolderWatch {
  /**
   * `at_once`: every event since the start counts. `forgot_earlier`: events up to the sign were
   * dropped, so the caller compares the folder once more. `no_sign`: the system did not report the
   * sign or a watcher failed before it, so this watch proves nothing.
   */
  readonly start: 'at_once' | 'forgot_earlier' | 'no_sign';
  /** Whether an entry was added, removed or moved in the folder, or a link of its path moved. */
  touched(): boolean;
  close(): void;
}

/** Starts one watcher whose failure is kept from its first moment to its last. */
type Start = (folder: string, recursive: boolean, listener: Listener) => void;

/**
 * macOS reports a change late, also to a watch that starts after it, and in the order of the
 * changes. So a file of our own beside the folder is a sign: when its event arrives, the events of
 * everything written before have arrived as well. A watch that has just started can miss a change,
 * so the file is written again until one of its events arrives.
 *
 * `arrived` is called with that event and not later, so every event reported after it counts. The
 * watchers that started earlier are told first.
 *
 * The watcher of the sign stays open with the others. Node gives all watchers of a process one
 * stream on macOS, and closing one starts that stream anew: it would lose events, and the sign
 * would have proved the old one.
 */
async function signArrived(
  folder: string,
  system: WatchSystem,
  start: Start,
  failed: () => boolean,
  arrived: () => void,
): Promise<boolean> {
  const name = `sign-${randomUUID()}`;
  const file = join(folder, name);
  const end = system.now() + SIGN_LIMIT_MS;
  const late = () => system.now() >= end;
  let seen = false;
  start(folder, false, (_event, changed) => {
    if (changed !== name || seen || late()) return;
    seen = true;
    arrived();
  });
  try {
    while (!seen && !failed() && !late()) {
      await appendFile(file, '.');
      await system.pause(SIGN_AGAIN_MS);
    }
    return seen && !failed();
  } finally {
    await rm(file, { force: true });
  }
}

/**
 * Watches a folder recursively and every link of the path that leads to it in its own parent, so a
 * move or replacement of any of them counts even when it is taken back. Content and mode changes
 * are the caller's to compare (some systems report a plain read as a change).
 */
export async function watchFolder(
  root: string,
  system: WatchSystem = thisSystem,
): Promise<FolderWatch> {
  let touched = false;
  // A watcher that failed sees nothing any more. That is never forgotten.
  let failed = false;
  const watchers: Watcher[] = [];
  const start: Start = (folder, recursive, listener) => {
    const watcher = system.watch(folder, { recursive }, listener);
    watchers.push(watcher);
    watcher.on('error', () => {
      failed = true;
    });
  };
  const close = () => {
    for (const watcher of watchers) watcher.close();
  };
  try {
    start(root, true, (event) => {
      if (event === 'rename') touched = true;
    });
    for (let current = root; dirname(current) !== current; current = dirname(current)) {
      const own = basename(current);
      start(dirname(current), false, (event, name) => {
        if (event === 'rename' && (name === null || name === own)) touched = true;
      });
    }
    let began: FolderWatch['start'] = 'at_once';
    if (system.platform === 'darwin') {
      const forget = () => {
        touched = false;
      };
      const arrived = await signArrived(dirname(root), system, start, () => failed, forget);
      began = arrived ? 'forgot_earlier' : 'no_sign';
    }
    return { start: began, touched: () => touched || failed, close };
  } catch (error) {
    close();
    throw error;
  }
}
