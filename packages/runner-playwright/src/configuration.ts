// The project's Playwright configuration, read as text and never run (record 0004 decision 10).
// Its tokens are read in a small static subset of JavaScript: anything outside it (a template
// literal, an escape, a regular expression or division, a character beyond ASCII outside a string
// or comment, a line end other than LF or CR LF) leaves the configuration unread. Two readings use
// it: the test folder that decides which files are Playwright's, and the positive proof that the
// configuration keeps capture as the runner proves it, which reads the configuration as a literal
// of allowed settings only.
import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';

export interface Token {
  readonly kind: 'identifier' | 'string' | 'number' | 'punctuator';
  readonly value: string;
}

const punctuators = new Set(['{', '}', '(', ')', '[', ']', ',', ':', ';', '.', '=', '!', '?']);

/** JavaScript's line separator and paragraph separator, which also end a line comment. */
const lineSeparators = [0x2028, 0x2029].map((code) => String.fromCharCode(code));

/**
 * The tokens of `text` in the static subset, or `null` for anything outside it. A line ends only at
 * LF or CR LF: a lone CR or a line or paragraph separator, which JavaScript also reads as a line
 * end, would let a comment end where this reading does not see it, so it leaves the text unread.
 */
export function tokenize(text: string): readonly Token[] | null {
  if (/\r(?!\n)/u.test(text) || lineSeparators.some((separator) => text.includes(separator)))
    return null;
  const tokens: Token[] = [];
  let index = 0;
  while (index < text.length) {
    const rest = text.slice(index);
    const space = /^[ \t\r\n]+/u.exec(rest);
    if (space !== null) {
      index += space[0].length;
      continue;
    }
    if (rest.startsWith('//')) {
      const end = rest.indexOf('\n');
      index += end === -1 ? rest.length : end;
      continue;
    }
    if (rest.startsWith('/*')) {
      const end = rest.indexOf('*/', 2);
      if (end === -1) return null;
      index += end + 2;
      continue;
    }
    const string = /^(?:'([^'\\\r\n]*)'|"([^"\\\r\n]*)")/u.exec(rest);
    if (string !== null) {
      tokens.push({ kind: 'string', value: string[1] ?? string[2]! });
      index += string[0].length;
      continue;
    }
    const word = /^[A-Za-z_$][A-Za-z0-9_$]*/u.exec(rest);
    if (word !== null) {
      tokens.push({ kind: 'identifier', value: word[0] });
      index += word[0].length;
      continue;
    }
    const number = /^[0-9][0-9_]*(?:\.[0-9][0-9_]*)?/u.exec(rest);
    if (number !== null) {
      tokens.push({ kind: 'number', value: number[0] });
      index += number[0].length;
      continue;
    }
    if (rest.startsWith('...')) {
      tokens.push({ kind: 'punctuator', value: '...' });
      index += 3;
      continue;
    }
    if (!punctuators.has(rest[0]!)) return null;
    tokens.push({ kind: 'punctuator', value: rest[0]! });
    index += 1;
  }
  return tokens;
}

const is = (token: Token | undefined, kind: Token['kind'], value?: string): boolean =>
  token !== undefined && token.kind === kind && (value === undefined || token.value === value);
/** A name as a property key may be written: bare or quoted. */
const names = (token: Token | undefined, name: string): boolean =>
  is(token, 'identifier', name) || is(token, 'string', name);

/**
 * Whether the configuration takes nothing from another module but `@playwright/test`, and exports
 * only its default: no `require`, no dynamic import, no re-export, no import of another file.
 */
function isSelfContained(tokens: readonly Token[]): boolean {
  return tokens.every((token, index) => {
    if (is(token, 'identifier', 'require')) return false;
    if (is(token, 'identifier', 'import'))
      return !is(tokens[index + 1], 'punctuator', '(') && !is(tokens[index + 1], 'string');
    if (is(token, 'identifier', 'export')) return is(tokens[index + 1], 'identifier', 'default');
    if (is(token, 'identifier', 'from')) return is(tokens[index + 1], 'string', '@playwright/test');
    return true;
  });
}

/** The configuration file names Playwright looks for in the project's root, in its order. */
export const configurationNames = ['ts', 'js', 'mts', 'mjs', 'cts', 'cjs'].map(
  (extension) => `playwright.config.${extension}`,
);
const carriedFolder =
  /^(?:(?![-+])(?!\.\.?(?:\/|$))[A-Za-z0-9._+-]+\/)*(?![-+])(?!\.\.?$)[A-Za-z0-9._+-]+$/u;

export type Configuration =
  | { readonly outcome: 'read'; readonly testDir: string; readonly tokens: readonly Token[] }
  | { readonly outcome: 'unknown' };

/**
 * The test folder of the project's Playwright configuration: no configuration file means
 * Playwright's default (the root); else a self-contained configuration whose top-level object
 * names `testDir` at most once, as a plain string literal of a folder below the root. Anything that
 * changes which files are tests (`testMatch`, `testIgnore`, a spread other than one of Playwright's
 * `devices`, a computed key, a second or nested `testDir`) is unknown. The reading proposes; the
 * listing Playwright writes before the run must show the same folder and patterns, or the step
 * blocks.
 */
export function readConfiguration(root: string): Configuration {
  const present = configurationNames.filter((name) => existsSync(join(root, name)));
  if (present.length > 1) return { outcome: 'unknown' };
  if (present.length === 0) return { outcome: 'read', testDir: '.', tokens: [] };
  let tokens: readonly Token[] | null;
  try {
    tokens = tokenize(readFileSync(join(root, present[0]!), 'utf8'));
  } catch {
    return { outcome: 'unknown' };
  }
  if (tokens === null || !isSelfContained(tokens)) return { outcome: 'unknown' };
  let testDir: string | null = null;
  const open: string[] = [];
  for (const [index, token] of tokens.entries()) {
    if (names(token, 'testMatch') || names(token, 'testIgnore')) return { outcome: 'unknown' };
    // A computed key may name anything.
    if (is(token, 'punctuator', ']') && is(tokens[index + 1], 'punctuator', ':'))
      return { outcome: 'unknown' };
    if (is(token, 'punctuator', '...')) {
      const devices =
        is(tokens[index + 1], 'identifier', 'devices') &&
        is(tokens[index + 2], 'punctuator', '[') &&
        is(tokens[index + 3], 'string') &&
        is(tokens[index + 4], 'punctuator', ']');
      if (!devices) return { outcome: 'unknown' };
    }
    if (['{', '[', '('].includes(token.value) && token.kind === 'punctuator')
      open.push(token.value);
    if (['}', ']', ')'].includes(token.value) && token.kind === 'punctuator') open.pop();
    if (!names(token, 'testDir')) continue;
    const value = tokens[index + 2];
    const topLevel = open.filter((bracket) => bracket === '{').length === 1 && !open.includes('[');
    if (
      testDir !== null ||
      !topLevel ||
      !is(tokens[index + 1], 'punctuator', ':') ||
      !is(value, 'string') ||
      !(is(tokens[index + 3], 'punctuator', ',') || is(tokens[index + 3], 'punctuator', '}'))
    )
      return { outcome: 'unknown' };
    testDir = value!.value;
  }
  if (testDir === null) return { outcome: 'read', testDir: '.', tokens };
  const folder = posix.normalize(testDir).replace(/\/$/u, '');
  if (folder === '.') return { outcome: 'read', testDir: '.', tokens };
  if (!carriedFolder.test(folder)) return { outcome: 'unknown' };
  return { outcome: 'read', testDir: folder, tokens };
}

/** A literal value of the configuration: what the capture proof reads, never runs. */
type Literal = string | number | boolean | readonly Literal[] | { readonly [key: string]: Literal };

/**
 * The configuration as a literal, `null` for anything else: `import { defineConfig } from
 * '@playwright/test'` at most, then `export default` an object literal, bare or as the one argument
 * of `defineConfig`. Values are strings, numbers, `true`, `false`, arrays and objects with bare,
 * unique keys other than `__proto__`; no name, call, member access, spread or operator can occur, so
 * nothing is computed and nothing is inherited.
 */
function readLiteral(tokens: readonly Token[]): Literal | null {
  let index = 0;
  const take = (kind: Token['kind'], value?: string): Token | null => {
    const token = tokens[index];
    if (!is(token, kind, value)) return null;
    index += 1;
    return token!;
  };
  const value = (depth: number): Literal | null => {
    if (depth > 16) return null;
    const token =
      take('string') ?? take('number') ?? take('identifier', 'true') ?? take('identifier', 'false');
    if (token?.kind === 'string') return token.value;
    if (token?.kind === 'number') return Number(token.value.replaceAll('_', ''));
    if (token !== null) return token.value === 'true';
    if (take('punctuator', '[')) {
      const items: Literal[] = [];
      while (!take('punctuator', ']')) {
        const item = value(depth + 1);
        if (item === null) return null;
        items.push(item);
        if (!take('punctuator', ',') && !is(tokens[index], 'punctuator', ']')) return null;
      }
      return items;
    }
    if (take('punctuator', '{')) {
      // A dictionary without a prototype: every key read is one the literal holds.
      const entries: Record<string, Literal> = Object.create(null) as Record<string, Literal>;
      while (!take('punctuator', '}')) {
        const key = take('identifier');
        // `__proto__` in an object literal sets the prototype instead of a key: never a setting.
        if (
          key === null ||
          key.value === '__proto__' ||
          Object.hasOwn(entries, key.value) ||
          !take('punctuator', ':')
        )
          return null;
        const item = value(depth + 1);
        if (item === null) return null;
        entries[key.value] = item;
        if (!take('punctuator', ',') && !is(tokens[index], 'punctuator', '}')) return null;
      }
      return entries;
    }
    return null;
  };
  if (take('identifier', 'import')) {
    if (
      !take('punctuator', '{') ||
      !take('identifier', 'defineConfig') ||
      !take('punctuator', '}') ||
      !take('identifier', 'from') ||
      !take('string', '@playwright/test')
    )
      return null;
    take('punctuator', ';');
  }
  if (!take('identifier', 'export') || !take('identifier', 'default')) return null;
  const called = take('identifier', 'defineConfig') !== null;
  if (called && !take('punctuator', '(')) return null;
  if (!is(tokens[index], 'punctuator', '{')) return null;
  const configuration = value(0);
  if (configuration === null || (called && !take('punctuator', ')'))) return null;
  take('punctuator', ';');
  return index === tokens.length ? configuration : null;
}

/** What a setting may hold for capture to stay proven. */
type Shape =
  | 'string'
  | 'number'
  | 'boolean'
  | { readonly only: string }
  | { readonly fields: Readonly<Record<string, Shape>> }
  | { readonly list: Shape };

const use: Shape = {
  fields: {
    browserName: { only: 'chromium' },
    viewport: { fields: { width: 'number', height: 'number' } },
    deviceScaleFactor: 'number',
    colorScheme: 'string',
    locale: 'string',
    timezoneId: 'string',
    baseURL: 'string',
    trace: 'string',
    screenshot: 'string',
    video: 'string',
  },
};
const comparison: Shape = {
  fields: {
    maxDiffPixels: 'number',
    maxDiffPixelRatio: 'number',
    threshold: 'number',
    animations: 'string',
    caret: 'string',
    scale: 'string',
  },
};
/**
 * The settings a capture-proven configuration may hold: none changes the engine (only Chromium),
 * the executable, headless mode, snapshot paths or whether snapshots are compared.
 */
const captureShape: Shape = {
  fields: {
    testDir: 'string',
    timeout: 'number',
    retries: 'number',
    workers: 'number',
    fullyParallel: 'boolean',
    forbidOnly: 'boolean',
    reporter: 'string',
    outputDir: 'string',
    expect: {
      fields: { timeout: 'number', toHaveScreenshot: comparison, toMatchSnapshot: comparison },
    },
    use,
    projects: {
      list: { fields: { name: 'string', use, timeout: 'number', retries: 'number' } },
    },
  },
};

function fits(value: Literal, shape: Shape): boolean {
  if (shape === 'string' || shape === 'number' || shape === 'boolean')
    return typeof value === shape;
  if ('only' in shape) return value === shape.only;
  if ('list' in shape) return Array.isArray(value) && value.every((item) => fits(item, shape.list));
  if (typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as { readonly [key: string]: Literal };
  return Object.keys(record).every(
    (key) => Object.hasOwn(shape.fields, key) && fits(record[key]!, shape.fields[key]!),
  );
}

/**
 * Whether the configuration provably keeps capture as the runner proves it: no configuration at all
 * (Playwright's defaults), or one that reads as a literal (`readLiteral`) whose every setting is
 * one `captureShape` allows. Anything else leaves capture unproven.
 */
export function keepsCapture(configuration: Configuration): boolean {
  if (configuration.outcome !== 'read') return false;
  if (configuration.tokens.length === 0) return true;
  const literal = readLiteral(configuration.tokens);
  return literal !== null && fits(literal, captureShape);
}
