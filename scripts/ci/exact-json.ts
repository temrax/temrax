// Exact JSON for the CI scripts: the reader `scripts/pinned-review.ts` shares with the checked
// command, copied so that `scripts/ci` loads nothing outside its folder. A test holds the copies
// equal in effect.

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
