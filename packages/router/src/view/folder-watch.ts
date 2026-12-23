import { randomUUID } from 'node:crypto';
import { watch } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import { appendFile, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

/** What the watch needs from the system; a test brings its own. */
export interface WatchSystem {
  readonly platform: NodeJS.Platform;
  readonly watch: (
    folder: string,
    options: { readonly recursive: boolean },
    listener: (event: string, name: string | null) => void,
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
   * sign, so this watch proves nothing.
   */
  readonly start: 'at_once' | 'forgot_earlier' | 'no_sign';
  /** Whether an entry was added, removed or moved in the folder, or a link of its path moved. */
  touched(): boolean;
  close(): void;
}

/**
 * macOS reports a change late, also to a watch that starts after it, and in the order of the
 * changes. So a file of our own beside the folder is a sign: when its event arrives, the events of
 * everything written before have arrived as well. A watch that has just started can miss a change,
 * so the file is written again until one of its events arrives.
 *
 * `arrived` is called with that event and not later, so every event reported after it counts. The
 * watchers that started earlier are told first.
 *
 * The watcher of the sign joins `watchers` and stays open with them. Node gives all watchers of a
 * process one stream on macOS, and closing one starts that stream anew: it would lose events, and
 * the sign would have proved the old one.
 */
async function signArrived(
  folder: string,
  system: WatchSystem,
  watchers: Watcher[],
  arrived: () => void,
): Promise<boolean> {
  const name = `sign-${randomUUID()}`;
  const file = join(folder, name);
  const end = system.now() + SIGN_LIMIT_MS;
  const late = () => system.now() >= end;
  let answer: boolean | undefined;
  const watcher = system.watch(folder, { recursive: false }, (_event, changed) => {
    if (changed !== name || answer !== undefined || late()) return;
    answer = true;
    arrived();
  });
  watchers.push(watcher);
  watcher.on('error', () => {
    answer = false;
  });
  try {
    while (answer === undefined && !late()) {
      await appendFile(file, '.');
      await system.pause(SIGN_AGAIN_MS);
    }
    return answer === true;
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
  const note = () => {
    touched = true;
  };
  let failed = false;
  const watchers: Watcher[] = [];
  const close = () => {
    for (const watcher of watchers) watcher.close();
  };
  try {
    watchers.push(system.watch(root, { recursive: true }, (event) => event === 'rename' && note()));
    for (let current = root; dirname(current) !== current; current = dirname(current)) {
      const own = basename(current);
      watchers.push(
        system.watch(dirname(current), { recursive: false }, (event, name) => {
          if (event === 'rename' && (name === null || name === own)) note();
        }),
      );
    }
    // A watcher that failed sees nothing any more. That is never forgotten.
    for (const watcher of watchers)
      watcher.on('error', () => {
        failed = true;
      });
    let start: FolderWatch['start'] = 'at_once';
    if (system.platform === 'darwin') {
      const forget = () => {
        touched = false;
      };
      const arrived = await signArrived(dirname(root), system, watchers, forget);
      start = arrived ? 'forgot_earlier' : 'no_sign';
    }
    return { start, touched: () => touched || failed, close };
  } catch (error) {
    close();
    throw error;
  }
}
