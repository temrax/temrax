// Exact JSON for the queue gate wrapper. The wrapper's files import nothing outside
// their own folder and Node's built-in modules, so this is a copy of the reader that
// `scripts/pinned-review.ts` shares with the checked command; a test holds the two equal in effect.

/**
 * JSON read exactly: a key twice in one object, a reserved key, or a number whose text is not the
 * number JavaScript reads (rounded, an exponent, a trailing zero) throws, where `JSON.parse` would
 * keep the last value or round.
 */
export function parseExactJson(text: string): unknown {
  const value: unknown = JSON.parse(
    text,
    (_key, parsed: unknown, context?: { readonly source?: string }) => {
      if (typeof parsed === 'number' && String(parsed) !== context?.source)
        throw new SyntaxError('a number is not read exactly');
      return parsed;
    },
  );
  // Syntax was checked by the parse; every key token is compared within its own object.
  const tokens = text.match(/"(?:[^"\\]|\\[\s\S])*"|[{}[\]:,]/gu) ?? [];
  const scopes: (Set<string> | null)[] = [];
  tokens.forEach((token, index) => {
    if (token === '{') scopes.push(new Set());
    else if (token === '[') scopes.push(null);
    else if (token === '}' || token === ']') scopes.pop();
    else if (token.startsWith('"') && tokens[index + 1] === ':') {
      const key = JSON.parse(token) as string;
      const keys = scopes.at(-1);
      if (!keys || keys.has(key) || ['__proto__', 'constructor', 'prototype'].includes(key))
        throw new SyntaxError('a key is given twice or reserved');
      keys.add(key);
    }
  });
  return value;
}

/** Bytes as UTF-8 text read exactly, or undefined when they are not UTF-8. */
export function utf8(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/** Exact JSON of UTF-8 bytes, or undefined when they are not both. */
export function exactJsonOf(bytes: Uint8Array | null): unknown {
  if (bytes === null) return undefined;
  const text = utf8(bytes);
  if (text === undefined) return undefined;
  try {
    return parseExactJson(text);
  } catch {
    return undefined;
  }
}

/** Unknown configuration versions must not select a weaker stage. */
export function supportedVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 10;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
