import { rmSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

/** The errors Windows gives while a process that just ended still holds a handle in a folder. */
const busyCodes = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY']);

/** Longest wait for the operating system to let go; a folder held longer is a real leak. */
const RELEASE_LIMIT_MS = 30000;

/**
 * Removes a test's temporary folder once the operating system lets go of it. `rmSync` with
 * `maxRetries` does not retry the `EPERM` Windows gives for a moment after a spawned process has
 * ended, so the retry waits on the removal itself, not on a fixed count of rounds. A folder that
 * cannot be removed within the limit, or any other error, still fails the test.
 */
export async function removeTree(root: string): Promise<void> {
  const until = Date.now() + RELEASE_LIMIT_MS;
  for (;;) {
    try {
      rmSync(root, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === undefined || !busyCodes.has(code) || Date.now() >= until) throw error;
    }
    await delay(25);
  }
}
