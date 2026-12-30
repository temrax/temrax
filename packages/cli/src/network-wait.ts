// One stderr line after a brief silence so a stalled network call never looks hung.
import type { Host } from './host.ts';

/** Wait before naming a silent network call; normal responses finish well before this. */
export const NETWORK_WAIT_NOTICE_MS = 3_000;

/** Default upper bound of `ghCommand` (`packages/core/src/gh.ts`). */
export const GITHUB_WAIT_SECONDS = 120;

export interface NetworkWaitHost {
  readonly output?: Host['output'];
  readonly onStderrError?: Host['onStderrError'];
}

/**
 * Wraps one network wait and, only if no answer arrives within `delayMs` (default 3 seconds),
 * writes one line to stderr (`Waiting for <targetHost>, at most <n> seconds.`), both at an
 * interactive terminal and in a pipe. Never alters stdout, return values, or rejections, and
 * silently ignores a broken stderr stream.
 */
export async function waitForNetwork<T>(
  host: NetworkWaitHost,
  targetHost: string,
  maxSeconds: number,
  work: () => Promise<T>,
  delayMs = NETWORK_WAIT_NOTICE_MS,
): Promise<T> {
  const output = host.output;
  if (!output || !targetHost || !Number.isFinite(maxSeconds) || maxSeconds <= 0) {
    return work();
  }
  const seconds = Math.max(1, Math.ceil(maxSeconds));
  const waitMs = Number.isFinite(delayMs) && delayMs >= 0 ? delayMs : NETWORK_WAIT_NOTICE_MS;
  let broken = false;
  const unsubscribe = host.onStderrError?.(() => {
    broken = true;
  });
  const timer = setTimeout(() => {
    if (broken) return;
    try {
      output('stderr', Buffer.from(`Waiting for ${targetHost}, at most ${seconds} seconds.\n`));
    } catch {
      broken = true;
    }
  }, waitMs);
  timer.unref();
  try {
    return await work();
  } finally {
    clearTimeout(timer);
    unsubscribe?.();
  }
}
