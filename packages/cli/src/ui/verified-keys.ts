// Live-session-only RAM store binding "Works" status to the exact checked API key value via a
// per-process random HMAC-SHA256 secret (V1.370 Part d Point 4). Nothing is ever written to disk
// or sent to the browser. If `~/.temrax/keys.env` is replaced externally with another value, the
// HMAC check fails and the page shows "Set, not checked yet" instead of "Works".
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { parseEnv } from 'node:util';
import type { Host } from '../host.ts';
import { readKeyFile } from '../key-file.ts';

type KeyFileHost = Pick<Host, 'home' | 'platform' | 'environment'>;

export interface VerifiedKeyStore {
  /** Remembers that `name` was confirmed by its vendor for exactly `rawKey` in this process. */
  remember(name: string, rawKey: string): void;
  /** Clears any remembered confirmation for `name`. */
  forget(name: string): void;
  /**
   * Returns every candidate name whose current value in `~/.temrax/keys.env` matches the exact
   * checked value remembered in RAM. Returns `[]` on missing/unreadable key file or value mismatch.
   */
  currentMatches(host: KeyFileHost, candidates: readonly string[]): string[];
}

export function createVerifiedKeyStore(): VerifiedKeyStore {
  const secret = randomBytes(32);
  const digests = new Map<string, Buffer>();

  const digestOf = (rawKey: string) => createHmac('sha256', secret).update(rawKey, 'utf8').digest();

  return {
    remember(name, rawKey) {
      digests.set(name, digestOf(rawKey));
    },
    forget(name) {
      digests.delete(name);
    },
    currentMatches(host, candidates) {
      if (digests.size === 0 || candidates.length === 0) return [];
      const wanted = candidates.filter((name) => digests.has(name));
      if (wanted.length === 0) return [];
      let content: string | null;
      try {
        content = readKeyFile(host);
      } catch {
        return [];
      }
      if (content === null) return [];
      let parsed: Record<string, string | undefined>;
      try {
        parsed = parseEnv(content);
      } catch {
        return [];
      }
      const matched: string[] = [];
      for (const name of wanted) {
        const expected = digests.get(name);
        const current = parsed[name];
        if (!expected || typeof current !== 'string' || current.length === 0) continue;
        const actual = digestOf(current);
        if (actual.length === expected.length && timingSafeEqual(expected, actual))
          matched.push(name);
      }
      return matched;
    },
  };
}
