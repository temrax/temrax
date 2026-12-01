import { ConfigRefusal } from './config-types.ts';

// Fixed recognizers cannot be removed by a layer or an effect level; the router applies them to
// every released blob and request too.
export const fixedSecretPatterns: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/u,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/u,
  /\bAKIA[A-Z0-9]{16}\b/u,
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/u,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}/iu,
  /[a-z][a-z0-9+.-]*:\/\/[^\s/@:]*:[^\s/@]+@/iu,
];

export function checkSecretStrings(strings: readonly string[]): void {
  if (strings.some((value) => fixedSecretPatterns.some((pattern) => pattern.test(value))))
    throw new ConfigRefusal('secret_value');
}

export function compileSecretPatterns(sources: readonly string[]): readonly RegExp[] {
  try {
    return sources.map((source) => new RegExp(source, 'u'));
  } catch {
    throw new ConfigRefusal('invalid_pattern');
  }
}

export function checkConfiguredSecrets(document: unknown, patterns: readonly RegExp[]): void {
  function visit(value: unknown, path: readonly string[]): void {
    if (typeof value === 'string') {
      if (patterns.some((pattern) => pattern.test(value))) throw new ConfigRefusal('secret_value');
    } else if (Array.isArray(value)) {
      value.forEach((item) => visit(item, path));
    } else if (value !== null && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        visit(key, []);
        // Pattern definitions describe what to reject; applying them to themselves is meaningless.
        if (path.length === 1 && path[0] === 'security' && key === 'secretPatterns') continue;
        visit(child, [...path, key]);
      }
    }
  }
  visit(document, []);
}
