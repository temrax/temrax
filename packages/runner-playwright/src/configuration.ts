// The project's Playwright configuration, read as text and never run (record 0004 decision 10).
// Its tokens are read in a small static subset of JavaScript: anything outside it (a template
// literal, an escape, a regular expression or division, a character beyond ASCII outside a string
// or comment) leaves the configuration unread. Two readings use it: the test folder that decides
// which files are Playwright's, and the positive proof that the configuration keeps capture as the
// runner proves it.
import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';

export interface Token {
  readonly kind: 'identifier' | 'string' | 'number' | 'punctuator';
  readonly value: string;
}

const punctuators = new Set(['{', '}', '(', ')', '[', ']', ',', ':', ';', '.', '=', '!', '?']);

/** The tokens of `text` in the static subset, or `null` for anything outside it. */
export function tokenize(text: string): readonly Token[] | null {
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

/**
 * The words a configuration may use and still capture as proven: the import of `defineConfig`,
 * the shape of the configuration and its projects, and settings that leave engine, executable,
 * headless mode and snapshot paths as Playwright's defaults. Any other word, a quoted key, a
 * spread, or any computation leaves capture unproven.
 */
const captureWords: ReadonlySet<string> = new Set([
  'import',
  'from',
  'export',
  'default',
  'defineConfig',
  'true',
  'false',
  'testDir',
  'projects',
  'name',
  'use',
  'timeout',
  'retries',
  'workers',
  'fullyParallel',
  'forbidOnly',
  'reporter',
  'outputDir',
  'expect',
  'toHaveScreenshot',
  'toMatchSnapshot',
  'maxDiffPixels',
  'maxDiffPixelRatio',
  'threshold',
  'animations',
  'caret',
  'scale',
  'viewport',
  'width',
  'height',
  'deviceScaleFactor',
  'colorScheme',
  'locale',
  'timezoneId',
  'baseURL',
  'trace',
  'screenshot',
  'video',
  'browserName',
]);
const capturePunctuators: ReadonlySet<string> = new Set([
  '{',
  '}',
  '(',
  ')',
  '[',
  ']',
  ',',
  ':',
  ';',
]);

/**
 * Whether the configuration provably keeps capture as the runner proves it: every word on the
 * allow-list, `browserName` only as `'chromium'`, no quoted key, no spread, no operator or member
 * access, nothing taken from another module than `@playwright/test`. No configuration at all keeps
 * Playwright's defaults.
 */
export function keepsCapture(configuration: Configuration): boolean {
  if (configuration.outcome !== 'read') return false;
  const { tokens } = configuration;
  return tokens.every((token, index) => {
    const next = tokens[index + 1];
    switch (token.kind) {
      case 'identifier':
        if (!captureWords.has(token.value)) return false;
        return (
          token.value !== 'browserName' ||
          (is(next, 'punctuator', ':') && is(tokens[index + 2], 'string', 'chromium'))
        );
      case 'string':
        return !is(next, 'punctuator', ':');
      case 'number':
        return true;
      case 'punctuator':
        return (
          capturePunctuators.has(token.value) &&
          !(token.value === ']' && is(next, 'punctuator', ':'))
        );
    }
  });
}
