// Advisory check for Vitest test files missing from complete, unselected runs (V1.558).
// Reads tracked files only, executes zero project code, starts zero processes, and stays
// silent whenever configuration or report paths are uncertain.
import { lstatSync, readFileSync } from 'node:fs';
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import type { TestCommandConfig } from '@temrax/schema/config';
import { hasFixedSecret } from '@temrax/schema/json-text';
import {
  globToRegExp,
  JS_TEST_FILE,
  readManifest,
  splitFlag,
  type Manifest,
} from './presets/javascript-project.ts';

const MAX_READ_BYTES = 256 * 1024;
const TYPE_TEST_FILE = /\.(?:test|spec)-d\.[cm]?[jt]sx?$/u;
const IGNORED_FOLDERS =
  /(?:^|\/)(?:node_modules|dist|build|out|\.next|\.nuxt|coverage|fixtures|__fixtures__|examples|samples|testdata|vendor|third_party|docs|\.git)(?:\/|$)/u;
const VITEST_CONFIG_NAMES = [
  'vitest.config.ts',
  'vitest.config.mts',
  'vitest.config.cts',
  'vitest.config.js',
  'vitest.config.mjs',
  'vitest.config.cjs',
  'vite.config.ts',
  'vite.config.mts',
  'vite.config.cts',
  'vite.config.js',
  'vite.config.mjs',
  'vite.config.cjs',
];
const PLAYWRIGHT_CONFIG_NAMES = [
  'playwright.config.ts',
  'playwright.config.mts',
  'playwright.config.cts',
  'playwright.config.js',
  'playwright.config.mjs',
  'playwright.config.cjs',
];

const VITEST_FILTER_FLAGS = new Set([
  '-t',
  '--testNamePattern',
  '--test-name-pattern',
  '--changed',
  '--related',
  '--project',
  '-p',
  '--shard',
  '--workspace',
  '--browser',
  '--typecheck',
]);

const VITEST_VALUE_FLAGS = new Set([
  '-c',
  '--config',
  '-r',
  '--root',
  '--dir',
  '--reporter',
  '--reporters',
  '--outputFile',
  '--output-file',
  '--mode',
  '--environment',
  '--pool',
  '--maxWorkers',
  '--minWorkers',
  '--maxConcurrency',
  '--testTimeout',
  '--hookTimeout',
  '--teardownTimeout',
  '--retry',
  '--bail',
  '--sequence',
  '--merge-reports',
  '--blob-dir',
  '--configLoader',
  '--exclude',
]);

const DECLARATION_KEYWORDS = new Set([
  'function',
  'const',
  'let',
  'var',
  'class',
  'import',
  'export',
  'type',
  'interface',
]);

function normalizeScope(cwd: string | undefined): string {
  const clean = (cwd ?? '.').replace(/\\/gu, '/').replace(/^\.\/|\/+$/gu, '');
  return clean || '.';
}

function readTrackedFile(repository: string, relPath: string): string | null {
  try {
    let folder = repository;
    const parts = relPath.split('/');
    const file = parts.pop()!;
    for (const part of parts) {
      if (!part || part === '.' || part === '..') return null;
      folder = join(folder, part);
      if (!lstatSync(folder).isDirectory()) return null;
    }
    const full = join(folder, file);
    const stat = lstatSync(full);
    if (!stat.isFile() || stat.size > MAX_READ_BYTES) return null;
    return readFileSync(full, 'utf8');
  } catch {
    return null;
  }
}

function stripComments(source: string): string {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < source.length) {
        const c = source[i]!;
        out += c;
        i += 1;
        if (c === '\\' && i < source.length) {
          out += source[i]!;
          i += 1;
          continue;
        }
        if (c === quote) break;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      out += ' ';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

interface Token {
  readonly kind: 'ident' | 'punct';
  readonly text: string;
}

function scanCodeTokens(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i += 1;
      while (i < source.length) {
        const c = source[i]!;
        i += 1;
        if (c === '\\' && i < source.length) {
          i += 1;
          continue;
        }
        if (c === quote) break;
      }
      tokens.push({ kind: 'punct', text: 'STR' });
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    if (/[A-Za-z_$]/u.test(ch)) {
      let end = i + 1;
      while (end < source.length && /[A-Za-z0-9_$]/u.test(source[end]!)) end += 1;
      tokens.push({ kind: 'ident', text: source.slice(i, end) });
      i = end;
      continue;
    }
    if (ch === '(' || ch === ')' || ch === '.' || ch === '{' || ch === '}' || ch === ';') {
      tokens.push({ kind: 'punct', text: ch });
    }
    i += 1;
  }
  return tokens;
}

function skipBalancedParens(tokens: readonly Token[], openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i += 1) {
    const text = tokens[i]!.text;
    if (text === '(') depth += 1;
    else if (text === ')') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return tokens.length;
}

/**
 * Whether a test file contains at least one active (unskipped) Vitest `test(...)` or `it(...)`
 * call outside `describe.skip` / `suite.skip` / `xdescribe` blocks.
 */
export function hasActiveVitestCase(source: string): boolean {
  const tokens = scanCodeTokens(source);
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok.kind !== 'ident') {
      i += 1;
      continue;
    }
    const prev = i > 0 ? tokens[i - 1]! : null;
    if (
      prev &&
      ((prev.kind === 'punct' && prev.text === '.') ||
        (prev.kind === 'ident' && DECLARATION_KEYWORDS.has(prev.text)))
    ) {
      i += 1;
      continue;
    }
    if (
      tok.text === 'xdescribe' ||
      tok.text === 'xsuite' ||
      tok.text === 'xit' ||
      tok.text === 'xtest'
    ) {
      if (tokens[i + 1]?.text === '(') {
        i = skipBalancedParens(tokens, i + 1);
        continue;
      }
      i += 1;
      continue;
    }
    if (
      tok.text === 'describe' ||
      tok.text === 'suite' ||
      tok.text === 'test' ||
      tok.text === 'it'
    ) {
      const modifiers: string[] = [];
      let j = i + 1;
      while (j + 1 < tokens.length && tokens[j]!.text === '.' && tokens[j + 1]!.kind === 'ident') {
        modifiers.push(tokens[j + 1]!.text);
        j += 2;
      }
      if (tokens[j]?.text === '(') {
        const skipped = modifiers.includes('skip') || modifiers.includes('todo');
        if (tok.text === 'describe' || tok.text === 'suite') {
          if (skipped) {
            i = skipBalancedParens(tokens, j);
            continue;
          }
          i = j + 1;
          continue;
        }
        if (skipped) {
          i = skipBalancedParens(tokens, j);
          continue;
        }
        return true;
      }
    }
    i += 1;
  }
  return false;
}

interface VitestCommandSpec {
  readonly kind: 'vitest';
  readonly filtered: boolean;
  readonly configArg?: string;
  readonly rootArg?: string;
}

function splitSimpleScript(script: string): string[] | null {
  if (/[;&|`$<>]/u.test(script)) return null;
  const parts: string[] = [];
  const pattern = /'([^']*)'|"([^"]*)"|(\S+)/gu;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(script)) !== null) {
    parts.push(match[1] ?? match[2] ?? match[3]!);
  }
  return parts;
}

function extractVitestArgs(
  repository: string,
  scope: string,
  command: TestCommandConfig,
): readonly string[] | null {
  if (command.format !== 'junit-xml') return null;
  const args = command.args ?? [];
  const tool = command.tool;
  if (tool === 'vitest') return args;
  if (tool === 'node') {
    const first = args[0] ?? '';
    if (/(?:^|[\\/])vitest(?:\.m?js)?$/u.test(first)) return args.slice(1);
    return null;
  }
  if (tool === 'npx' || tool === 'pnpx' || tool === 'bunx') {
    for (let i = 0; i < args.length; i += 1) {
      const token = args[i]!;
      if (token.startsWith('-')) continue;
      return token === 'vitest' ? args.slice(i + 1) : null;
    }
    return null;
  }
  if (tool === 'npm' || tool === 'pnpm' || tool === 'yarn' || tool === 'bun') {
    let i = 0;
    while (i < args.length && args[i]!.startsWith('-')) {
      const [flag, inline] = splitFlag(args[i]!);
      if (
        inline === undefined &&
        (flag === '--prefix' || flag === '--dir' || flag === '-C' || flag === '--filter')
      )
        i += 2;
      else i += 1;
    }
    const sub = args[i];
    if (!sub) return null;
    if (sub === 'vitest') return args.slice(i + 1);
    if ((sub === 'exec' || sub === 'dlx') && args[i + 1] === 'vitest') return args.slice(i + 2);
    const scriptName =
      sub === 'run' ? args[i + 1] : sub === 'test' ? 'test' : tool === 'yarn' ? sub : null;
    if (!scriptName) return null;
    const pkgPath = scope === '.' ? 'package.json' : `${scope}/package.json`;
    const manifest = readManifest((p) => readTrackedFile(repository, p), pkgPath);
    const scripts = manifest?.['scripts'];
    if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)) return null;
    const raw = (scripts as Record<string, unknown>)[scriptName];
    if (typeof raw !== 'string') return null;
    const scriptTokens = splitSimpleScript(raw);
    if (!scriptTokens?.length) return null;
    const vitestIdx = scriptTokens.findIndex(
      (token) => token === 'vitest' || /(?:^|[\\/])vitest$/u.test(token),
    );
    if (vitestIdx < 0) return null;
    const extraStart = sub === 'run' ? i + 2 : i + 1;
    const extra = args.slice(extraStart).filter((token, idx) => !(idx === 0 && token === '--'));
    return [...scriptTokens.slice(vitestIdx + 1), ...extra];
  }
  return null;
}

function inspectVitestCommand(
  repository: string,
  scope: string,
  command: TestCommandConfig,
): VitestCommandSpec | null {
  const vArgs = extractVitestArgs(repository, scope, command);
  if (!vArgs) return null;
  let configArg: string | undefined;
  let rootArg: string | undefined;
  let filtered = false;
  let index = 0;
  if (vArgs[0] === 'run') index = 1;
  else if (vArgs[0] === 'typecheck' || vArgs[0] === 'bench')
    return { kind: 'vitest', filtered: true };

  for (; index < vArgs.length; index += 1) {
    const token = vArgs[index]!;
    if (token === '--') {
      if (index + 1 < vArgs.length) filtered = true;
      break;
    }
    if (!token.startsWith('-')) {
      filtered = true;
      continue;
    }
    const [flag, inline] = splitFlag(token);
    if (VITEST_FILTER_FLAGS.has(flag) || flag.startsWith('--browser.')) {
      filtered = true;
      if (
        inline === undefined &&
        (flag === '-t' ||
          flag === '--testNamePattern' ||
          flag === '--test-name-pattern' ||
          flag === '--project' ||
          flag === '-p' ||
          flag === '--shard' ||
          flag === '--changed' ||
          flag === '--workspace')
      ) {
        if (vArgs[index + 1] && !vArgs[index + 1]!.startsWith('-')) index += 1;
      }
      continue;
    }
    if (flag === '-c' || flag === '--config') {
      const value = inline ?? vArgs[index + 1];
      if (!value || value.startsWith('-')) {
        filtered = true;
      } else {
        configArg = value;
        if (inline === undefined) index += 1;
      }
      continue;
    }
    if (flag === '-r' || flag === '--root' || flag === '--dir') {
      const value = inline ?? vArgs[index + 1];
      if (!value || value.startsWith('-')) {
        filtered = true;
      } else {
        rootArg = value;
        if (inline === undefined) index += 1;
      }
      continue;
    }
    if (
      (VITEST_VALUE_FLAGS.has(flag) ||
        flag.startsWith('--outputFile.') ||
        flag.startsWith('--output-file.')) &&
      inline === undefined
    ) {
      index += 1;
    }
  }
  return { kind: 'vitest', filtered, configArg, rootArg };
}

interface ParsedVitestConfig {
  readonly uncertain: boolean;
  readonly excludes: readonly string[];
  readonly dir?: string;
}

function splitTopLevelArray(body: string): string[] | null {
  const items: string[] = [];
  let current = '';
  let depth = 0;
  let i = 0;
  while (i < body.length) {
    const ch = body[i]!;
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      current += ch;
      i += 1;
      while (i < body.length) {
        const c = body[i]!;
        current += c;
        i += 1;
        if (c === '\\' && i < body.length) {
          current += body[i]!;
          i += 1;
          continue;
        }
        if (c === quote) break;
      }
      continue;
    }
    if (ch === '[' || ch === '{' || ch === '(') depth += 1;
    else if (ch === ']' || ch === '}' || ch === ')') depth -= 1;
    else if (ch === ',' && depth === 0) {
      if (current.trim()) items.push(current.trim());
      current = '';
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }
  if (depth !== 0) return null;
  if (current.trim()) items.push(current.trim());
  return items;
}

function parseStaticString(expr: string): string | null {
  const trimmed = expr.trim();
  const single = /^'((?:[^'\\]|\\.)*)'$/u.exec(trimmed);
  if (single) return single[1]!.replace(/\\(.)/gu, '$1');
  const dbl = /^"((?:[^"\\]|\\.)*)"$/u.exec(trimmed);
  if (dbl) return dbl[1]!.replace(/\\(.)/gu, '$1');
  const tpl = /^`([^`$\\]*)`$/u.exec(trimmed);
  if (tpl) return tpl[1]!;
  return null;
}

function extractBalancedBracket(source: string, openIndex: number): string | null {
  let depth = 0;
  let i = openIndex;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i += 1;
      while (i < source.length) {
        const c = source[i]!;
        i += 1;
        if (c === '\\' && i < source.length) {
          i += 1;
          continue;
        }
        if (c === quote) break;
      }
      continue;
    }
    if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth === 0) return source.slice(openIndex + 1, i);
    }
    i += 1;
  }
  return null;
}

function parseVitestConfig(
  repository: string,
  scope: string,
  configArg: string | undefined,
  tracked: ReadonlySet<string>,
): ParsedVitestConfig {
  let configPath: string | undefined;
  if (configArg) {
    const joined = scope === '.' ? configArg : `${scope}/${configArg}`;
    const normalized = posix.normalize(joined.replace(/\\/gu, '/')).replace(/^\.\//u, '');
    if (!tracked.has(normalized)) return { uncertain: true, excludes: [] };
    configPath = normalized;
  } else {
    for (const candidate of VITEST_CONFIG_NAMES) {
      const rel = scope === '.' ? candidate : `${scope}/${candidate}`;
      if (tracked.has(rel)) {
        configPath = rel;
        break;
      }
    }
  }
  if (!configPath) return { uncertain: false, excludes: [] };
  const raw = readTrackedFile(repository, configPath);
  if (raw === null) return { uncertain: true, excludes: [] };
  const clean = stripComments(raw);
  if (
    /\bmergeConfig\s*\(/u.test(clean) ||
    /(?:^|[{,\s])(?:['"]?(?:projects|workspace)['"]?)\s*:/u.test(clean) ||
    /\bbrowser\s*:\s*\{[^}]*\benabled\s*:\s*true\b/u.test(clean)
  ) {
    return { uncertain: true, excludes: [] };
  }

  const excludes: string[] = [];
  const excludeRe = /(?:^|[{,\s])(?:['"]?exclude['"]?)\s*:/gu;
  let match: RegExpExecArray | null;
  while ((match = excludeRe.exec(clean)) !== null) {
    let cursor = match.index + match[0].length;
    while (cursor < clean.length && /\s/u.test(clean[cursor]!)) cursor += 1;
    if (clean[cursor] !== '[') return { uncertain: true, excludes: [] };
    const body = extractBalancedBracket(clean, cursor);
    if (body === null) return { uncertain: true, excludes: [] };
    const items = splitTopLevelArray(body);
    if (items === null) return { uncertain: true, excludes: [] };
    for (const item of items) {
      if (/^\.\.\.\s*(?:configDefaults\.exclude|defaultExclude)$/u.test(item)) continue;
      const value = parseStaticString(item);
      if (value === null) return { uncertain: true, excludes: [] };
      excludes.push(value);
    }
  }

  let dir: string | undefined;
  const dirRe = /(?:^|[{,\s])(?:['"]?(dir|root)['"]?)\s*:\s*([^,}\r\n]+)/gu;
  while ((match = dirRe.exec(clean)) !== null) {
    const value = parseStaticString(match[2]!);
    if (value === null) return { uncertain: true, excludes: [] };
    dir = value;
  }

  return { uncertain: false, excludes, dir };
}

function matchesGlob(relPath: string, pattern: string): boolean {
  const clean = pattern.replace(/\\/gu, '/').replace(/^\.\/|\/+$/gu, '');
  if (!clean) return false;
  if (relPath === clean || relPath.startsWith(`${clean}/`)) return true;
  if (!clean.includes('/')) {
    const base = posix.basename(relPath);
    if (clean.includes('{') ? posix.matchesGlob(base, clean) : globToRegExp(clean).test(base))
      return true;
  }
  if (clean.includes('{')) return posix.matchesGlob(relPath, clean);
  return globToRegExp(clean).test(relPath);
}

function isPlaywrightCommand(command: TestCommandConfig): boolean {
  if (command.tool === 'playwright') return true;
  return (command.args ?? []).some(
    (arg) => arg === 'playwright' || /(?:^|[\\/])playwright$/u.test(arg),
  );
}

function hasPlaywrightDep(manifest: Manifest | null): boolean {
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    const deps = manifest?.[field];
    if (deps && typeof deps === 'object' && !Array.isArray(deps)) {
      if ('@playwright/test' in deps || 'playwright' in deps) return true;
    }
  }
  return false;
}

function playwrightExcludedDirs(
  repository: string,
  scope: string,
  commands: readonly TestCommandConfig[],
  tracked: ReadonlySet<string>,
): readonly string[] {
  const scopesToCheck = scope === '.' ? ['.'] : [scope, '.'];
  let foundConfig: string | undefined;
  let hasPw = commands.some(isPlaywrightCommand);
  for (const dir of scopesToCheck) {
    for (const cfg of PLAYWRIGHT_CONFIG_NAMES) {
      const rel = dir === '.' ? cfg : `${dir}/${cfg}`;
      if (tracked.has(rel)) {
        hasPw = true;
        if (!foundConfig && dir === scope) foundConfig = rel;
      }
    }
    if (!hasPw) {
      const pkg = dir === '.' ? 'package.json' : `${dir}/package.json`;
      if (hasPlaywrightDep(readManifest((p) => readTrackedFile(repository, p), pkg))) hasPw = true;
    }
  }
  if (!hasPw) return [];
  const dirs = new Set(['e2e', 'tests/e2e', 'test/e2e', 'playwright']);
  if (foundConfig) {
    const raw = readTrackedFile(repository, foundConfig);
    if (raw) {
      const clean = stripComments(raw);
      const testDir = /(?:['"]testDir['"]|\btestDir)\s*:\s*['"`]([^'"`\r\n]+)['"`]/u.exec(
        clean,
      )?.[1];
      if (testDir) {
        const norm = posix.normalize(testDir.replace(/\\/gu, '/')).replace(/^\.\/|\/+$/gu, '');
        if (norm && norm !== '.' && !norm.startsWith('..')) dirs.add(norm);
      }
    }
  }
  return [...dirs];
}

function resolveReportedPath(
  repository: string,
  scope: string,
  file: string | undefined,
  tracked: ReadonlySet<string>,
): string | null {
  const trimmed = file?.trim();
  if (!trimmed) return null;
  const bases = scope === '.' ? [repository] : [join(repository, scope), repository];
  for (const base of bases) {
    const abs = resolve(base, trimmed);
    const rel = relative(repository, abs).split(sep).join('/');
    if (rel && !rel.startsWith('../') && rel !== '..' && !isAbsolute(rel) && tracked.has(rel))
      return rel;
  }
  return null;
}

export interface VitestFilesTracker {
  record(file: string | undefined, commandName: string): void;
  notice(countsByCommand: ReadonlyMap<string, number>): string | undefined;
}

interface ScopePlan {
  readonly scope: string;
  readonly vitestCommands: ReadonlySet<string>;
  readonly allCommands: ReadonlySet<string>;
  readonly missing: Set<string>;
  complete: boolean;
  vitestSeenCases: number;
}

export function vitestFilesTracker(
  repository: string,
  commands: readonly TestCommandConfig[],
  paths: readonly string[],
  options: { readonly onlyPaths?: ReadonlySet<string> } = {},
): VitestFilesTracker | undefined {
  if (!commands.length) return undefined;
  const tracked = new Set(paths);

  // Group all commands by their scope (`cwd ?? '.'`).
  const scopeCommands = new Map<string, TestCommandConfig[]>();
  for (const command of commands) {
    const scope = normalizeScope(command.cwd);
    const list = scopeCommands.get(scope);
    if (list) list.push(command);
    else scopeCommands.set(scope, [command]);
  }
  const allScopes = [...scopeCommands.keys()];

  const plans = new Map<string, ScopePlan>();
  const commandToScope = new Map<string, ScopePlan>();

  for (const [scope, cmds] of scopeCommands) {
    const vitestCommands: {
      readonly command: TestCommandConfig;
      readonly spec: VitestCommandSpec;
    }[] = [];
    for (const command of cmds) {
      const spec = inspectVitestCommand(repository, scope, command);
      if (spec) vitestCommands.push({ command, spec });
    }
    if (!vitestCommands.length) continue;
    // Silence when any Vitest command in this scope is filtered or partial.
    if (vitestCommands.some(({ spec }) => spec.filtered)) continue;

    const configs = vitestCommands.map(({ spec }) => {
      const parsed = parseVitestConfig(repository, scope, spec.configArg, tracked);
      if (spec.rootArg && !parsed.uncertain) {
        return { ...parsed, dir: spec.rootArg };
      }
      return parsed;
    });
    if (configs.some((cfg) => cfg.uncertain)) continue;

    const pwDirs = playwrightExcludedDirs(repository, scope, commands, tracked);
    const childScopes = allScopes.filter(
      (other) => other !== scope && (scope === '.' || other.startsWith(`${scope}/`)),
    );
    const scopePrefix = scope === '.' ? '' : `${scope}/`;

    const expected = new Set<string>();
    for (const file of paths) {
      if (options.onlyPaths && !options.onlyPaths.has(file)) continue;
      if (scopePrefix && !file.startsWith(scopePrefix)) continue;
      if (childScopes.some((child) => file.startsWith(`${child}/`))) continue;
      const rel = scopePrefix ? file.slice(scopePrefix.length) : file;
      if (!rel || IGNORED_FOLDERS.test(rel)) continue;
      if (TYPE_TEST_FILE.test(rel)) continue;
      if (!JS_TEST_FILE.test(rel)) continue;
      if (pwDirs.some((dir) => rel === dir || rel.startsWith(`${dir}/`))) continue;
      // Excluded only if every Vitest command in this scope excludes it or sits outside its dir/root.
      const excludedByAll = configs.every((cfg) => {
        if (cfg.dir) {
          const normDir = posix.normalize(cfg.dir.replace(/\\/gu, '/')).replace(/^\.\/|\/+$/gu, '');
          if (normDir && normDir !== '.' && !rel.startsWith(`${normDir}/`)) return true;
        }
        return cfg.excludes.some((glob) => matchesGlob(rel, glob));
      });
      if (excludedByAll) continue;
      if (file.length > 180 || hasFixedSecret([file])) continue;
      const content = readTrackedFile(repository, file);
      if (content === null || !hasActiveVitestCase(content)) continue;
      expected.add(file);
    }

    if (!expected.size) continue;
    const plan: ScopePlan = {
      scope,
      vitestCommands: new Set(vitestCommands.map(({ command }) => command.name)),
      allCommands: new Set(cmds.map((command) => command.name)),
      missing: expected,
      complete: true,
      vitestSeenCases: 0,
    };
    plans.set(scope, plan);
    for (const command of cmds) commandToScope.set(command.name, plan);
  }

  if (!plans.size) return undefined;

  return {
    record(file: string | undefined, commandName: string) {
      const plan = commandToScope.get(commandName);
      if (!plan || !plan.complete) return;
      const resolved = resolveReportedPath(repository, plan.scope, file, tracked);
      if (plan.vitestCommands.has(commandName)) {
        if (!resolved) {
          plan.complete = false;
          return;
        }
        plan.vitestSeenCases += 1;
        plan.missing.delete(resolved);
      } else if (resolved) {
        plan.missing.delete(resolved);
      }
    },
    notice(countsByCommand: ReadonlyMap<string, number>) {
      const missing: string[] = [];
      for (const plan of plans.values()) {
        if (!plan.complete || !plan.missing.size) continue;
        let expectedCases = 0;
        let allPresent = true;
        for (const name of plan.vitestCommands) {
          const count = countsByCommand.get(name);
          if (count === undefined) {
            allPresent = false;
            break;
          }
          expectedCases += count;
        }
        if (!allPresent || !plan.vitestSeenCases || plan.vitestSeenCases !== expectedCases)
          continue;
        for (const file of plan.missing) missing.push(file);
      }
      if (!missing.length) return undefined;
      missing.sort();
      const first = missing[0]!;
      if (missing.length === 1)
        return `The Vitest reports for this run do not mention ${first}. Is it left out on purpose?`;
      return `The Vitest reports for this run do not mention ${first} and ${missing.length - 1} more. Are they left out on purpose?`;
    },
  };
}
