// Live-session-only RAM store binding "Works" status to the exact checked `(vendor, name, value)`
// via a per-process random HMAC-SHA256 secret. Nothing is ever written to disk or sent to the
// browser. If `~/.temrax/keys.env` is replaced externally with another value, or if a custom key
// name is reassigned to another vendor in `temrax.config.json`, the match fails and the page shows
// "Set, not checked yet" instead of "Works".
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { parseEnv } from 'node:util';
import type { Host } from '../host.ts';
import { readKeyFile } from '../key-file.ts';

type KeyFileHost = Pick<Host, 'home' | 'platform' | 'environment'>;

export interface VerifiedKeyCandidate {
  readonly vendor: string;
  readonly name: string;
}

export interface VerifiedKeyStore {
  /** Remembers that `name` was confirmed by `vendor` for exactly `rawKey` in this process. */
  remember(vendor: string, name: string, rawKey: string): void;
  /** Clears any remembered confirmation for `name`. */
  forget(name: string): void;
  /**
   * Returns every candidate name whose current value in `~/.temrax/keys.env` matches the exact
   * value confirmed by the same `vendor` in RAM. Returns `[]` on missing/unreadable key file,
   * vendor mismatch, or value mismatch.
   */
  currentMatches(host: KeyFileHost, candidates: readonly VerifiedKeyCandidate[]): string[];
}

export function createVerifiedKeyStore(): VerifiedKeyStore {
  const secret = randomBytes(32);
  const entries = new Map<string, { readonly vendor: string; readonly digest: Buffer }>();

  const digestOf = (rawKey: string) => createHmac('sha256', secret).update(rawKey, 'utf8').digest();

  return {
    remember(vendor, name, rawKey) {
      entries.set(name, { vendor, digest: digestOf(rawKey) });
    },
    forget(name) {
      entries.delete(name);
    },
    currentMatches(host, candidates) {
      if (entries.size === 0 || candidates.length === 0) return [];
      const wanted = candidates.filter(({ vendor, name }) => entries.get(name)?.vendor === vendor);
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
      for (const { vendor, name } of wanted) {
        const expected = entries.get(name);
        const current = parsed[name];
        if (!expected || expected.vendor !== vendor) continue;
        if (typeof current !== 'string' || current.length === 0) continue;
        const actual = digestOf(current);
        if (
          actual.length === expected.digest.length &&
          timingSafeEqual(expected.digest, actual) &&
          !matched.includes(name)
        )
          matched.push(name);
      }
      return matched;
    },
  };
}
