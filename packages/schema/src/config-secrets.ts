import { ConfigRefusal } from './config-types.ts';

export { fixedSecretPatterns } from './json-text.ts';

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
