import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { compileSecretPatterns, fixedSecretPatterns } from '@temrax/schema/config';

export type WithheldReason = 'excluded' | 'redacted' | 'unreadable';

// Paths every view withholds, whatever the configuration says: Git metadata at any depth, and
// environment and key files by name (the read exclusions of the restricted-access rule).
export const FIXED_EXCLUSIONS: readonly string[] = ['.git', '.env*', '*.pem', '*.key', 'id_*'];

// The largest blob the view releases; a larger one is withheld as unreadable.
export const MAX_BLOB_BYTES = 1024 * 1024;
// The longest line the view releases; a blob with a longer line (minified code, data) is withheld
// as unreadable, so every read answer can hold at least one whole line.
export const MAX_LINE_BYTES = 64 * 1024;

export function hasOverlongLine(text: string): boolean {
  return text.split('\n').some((line) => Buffer.byteLength(line) > MAX_LINE_BYTES);
}

// ASCII case folding only, so the rule does not depend on the host's locale.
export const fold = (text: string): string =>
  text.replace(/[A-Z]/gu, (letter) => letter.toLowerCase());

// One segment of a pattern: `*` is any run of characters (a leading dot included), `?` one
// character; everything else is literal.
function segmentMatcher(segment: string): RegExp {
  const body = [...segment]
    .map((character) =>
      character === '*'
        ? '.*'
        : character === '?'
          ? '.'
          : character.replace(/[\\^$.|+()[\]{}]/gu, '\\$&'),
    )
    .join('');
  return new RegExp(`^${body}$`, 'su');
}

type Matcher = (segments: readonly string[]) => boolean;

// Patterns are `/`-separated. Without a `/` a pattern matches a name at any depth; with one it is
// anchored at the root, and `**` stands for any number of segments. A pattern that matches a
// directory withholds everything below it, so it is matched against every leading part of a path.
function compileExclusion(pattern: string): Matcher {
  const folded = fold(pattern.trim()).replace(/^\/+|\/+$/gu, '');
  if (
    !folded ||
    folded.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
  )
    throw new TypeError(`invalid exclusion pattern: ${pattern}`);
  const parts = folded.split('/');
  if (parts.length === 1) {
    const one = segmentMatcher(parts[0]!);
    return (segments) => segments.some((segment) => one.test(segment));
  }
  const matchers = parts.map((part) => (part === '**' ? null : segmentMatcher(part)));
  const matchAt = (pattern: number, path: number, segments: readonly string[]): boolean => {
    if (pattern === matchers.length) return path === segments.length;
    const matcher = matchers[pattern];
    if (matcher === null) {
      for (let next = path; next <= segments.length; next += 1)
        if (matchAt(pattern + 1, next, segments)) return true;
      return false;
    }
    return (
      path < segments.length &&
      matcher!.test(segments[path]!) &&
      matchAt(pattern + 1, path + 1, segments)
    );
  };
  return (segments) => {
    for (let length = 1; length <= segments.length; length += 1)
      if (matchAt(0, 0, segments.slice(0, length))) return true;
    return false;
  };
}

// Control characters, characters some hosts reserve, a trailing dot or space, and device names.
const UNSAFE_NAME = /[\u0000-\u001f\u007f\\:*?"<>|]|[. ]$/u;
const DEVICE_NAME = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(?:\..*)?$/u;

export function isSafeName(name: string): boolean {
  return name !== '.' && name !== '..' && !UNSAFE_NAME.test(name) && !DEVICE_NAME.test(fold(name));
}

export interface ReleaseRules {
  // Whether a path (its segments) is excluded.
  excluded(path: string): boolean;
  // Whether a text holds secret-like content.
  secret(text: string): boolean;
  // What kind of secret-like content a text holds, in words and never the content itself; null
  // exactly when `secret` is false.
  secretKind(text: string): string | null;
}

// What each fixed recognizer of `fixedSecretPatterns` finds, in its order, for a person to read.
export const FIXED_SECRET_KINDS: readonly string[] = [
  'an API key',
  'a GitHub token',
  'an AWS access key ID',
  'a private key block',
  'a bearer token',
  'an address with a user and a password',
];
export const CONFIGURED_SECRET_KIND = 'a match of a configured secret pattern';

export interface SecurityRules {
  readonly exclude: readonly string[];
  readonly secretPatterns: readonly string[];
  // The commit sides whose files the view releases; both when absent. A side left out is withheld
  // as excluded (the project's data release, REQ-SEC-003).
  readonly sides?: readonly ('base' | 'candidate')[];
  // The exclusions of the provider's own release. They apply after the global classification, to
  // files it released, so they only withhold more: a file the global rules withhold (a case
  // collision among them) stays withheld.
  readonly providerExclude?: readonly string[];
}

// Whether a path is excluded by one of the patterns, as `security.exclude` reads them; an invalid
// pattern throws a `TypeError`.
export function exclusionMatcher(patterns: readonly string[]): (path: string) => boolean {
  const exclusions = patterns.map(compileExclusion);
  return (path) => {
    const segments = fold(path).split('/');
    return exclusions.some((matches) => matches(segments));
  };
}

// The release rules of one view: the fixed exclusions and recognizers, then the configured ones.
export function releaseRules(security: SecurityRules): ReleaseRules {
  const exclusions = [...FIXED_EXCLUSIONS, ...security.exclude].map(compileExclusion);
  const patterns = [...fixedSecretPatterns, ...compileSecretPatterns(security.secretPatterns)];
  return {
    excluded: (path) => {
      const segments = fold(path).split('/');
      return exclusions.some((matches) => matches(segments));
    },
    secret: (text) => patterns.some((pattern) => pattern.test(text)),
    secretKind: (text) => {
      const found = patterns.findIndex((pattern) => pattern.test(text));
      return found === -1 ? null : (FIXED_SECRET_KINDS[found] ?? CONFIGURED_SECRET_KIND);
    },
  };
}

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// The text of a blob, or null when it is binary (a NUL byte) or not well-formed UTF-8. Decoding
// with the BOM kept and re-encoding gives the same bytes, so the text stands for the blob.
export function blobText(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return strictUtf8.decode(bytes);
  } catch {
    return null;
  }
}

// A name from a tree, or null when it is not well-formed UTF-8.
export function entryName(bytes: Uint8Array): string | null {
  try {
    return strictUtf8.decode(bytes);
  } catch {
    return null;
  }
}

/** A deterministic label for a name that must never appear itself (non-UTF-8 or secret-like). */
export function hiddenPathLabel(kind: string, bytes: Uint8Array | string): string {
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  return `[${kind} ${hash}]`;
}

export interface TreeMetadataEntry {
  /** Raw path bytes relative to repository root (`/`-separated, no leading or trailing slash). */
  readonly rawPath: Uint8Array;
  readonly mode: string;
  readonly id: string;
  /** Exact blob byte size from Git metadata, or `null` for non-blobs (links, submodules). */
  readonly bytes: number | null;
}
