// Command-to-file coverage checks and unconfigured suite inspectors for the unified repository
// test account (`account.ts`). Decides whether a configured command, `notRun` entry, or refused
// preset genuinely covers a candidate test file, and inspects PHPUnit configs, XcodeGen manifests,
// and nested `package.json` files inside `tests?/` folders.
import { posix } from 'node:path';
import { readNodeTestScript } from '@temrax/runner-node';
import { commandWords } from '../commands/command-line.ts';
import { filteredTestsNotRun, type PresetCommand } from './types.ts';

export interface ObservedPreset {
  /** Project folder relative to repository root (`.` for root). */
  readonly folder: string;
  /** Preset display title, e.g. `Go`, `Java or Kotlin`, `JavaScript`. */
  readonly technology: string;
  /** Planned commands with `cwd` already normalized to repository-relative paths. */
  readonly commands: readonly PresetCommand[];
  /** Repository-relative folders reported under `withoutTests`. */
  readonly withoutTests: readonly string[];
}

export interface RefusedPreset {
  /** Project folder relative to repository root (`.` for root). */
  readonly folder: string;
  /** Preset display title, e.g. `JavaScript`, `Ruby`. */
  readonly technology: string;
  /** Refusal message returned by the preset. */
  readonly reason: string;
}

export interface AccountNotRun {
  readonly technology: string;
  readonly folder: string;
  readonly file: string;
  readonly reason: string;
}

interface PhpUnitDirectory {
  readonly path: string;
  readonly prefix: string;
  readonly suffix: string;
}

interface PhpUnitSuite {
  readonly directories: readonly PhpUnitDirectory[];
  readonly files: readonly string[];
  readonly excludes: readonly string[];
}

export interface PhpUnitConfigInfo {
  readonly configPath: string;
  readonly suites: readonly PhpUnitSuite[];
  readonly excludedGroups: readonly string[];
  /** Non-null only when `<phpunit defaultTestSuite="...">` leaves at least one `<testsuite>` out. */
  readonly defaultTestSuite: string | null;
  readonly defaultSuites: readonly PhpUnitSuite[] | null;
}

export interface JsWorkspaceInfo {
  readonly members: ReadonlySet<string>;
  readonly folderByName: ReadonlyMap<string, string>;
}

export interface AccountCoverageContext {
  readonly paths: readonly string[];
  readonly pathSet: ReadonlySet<string>;
  readonly read: (path: string) => string | null;
  readonly goModDirs: ReadonlySet<string>;
  readonly pomDirs: ReadonlySet<string>;
  readonly cargoDirs: ReadonlySet<string>;
  readonly pkgJsonDirs: ReadonlySet<string>;
  readonly composerDirs: ReadonlySet<string>;
  readonly jsWorkspaces: (dir: string) => JsWorkspaceInfo;
  readonly phpUnitConfig: (configPath: string) => PhpUnitConfigInfo | null;
}

const DOT_DIR_SEGMENT = /(?:^|\/)(\.[^/]+)\//u;
const BENCHMARK_GROUP = /^benchmarks?$/iu;
const PHPUNIT_CONFIG_NAMES = ['phpunit.xml', 'phpunit.dist.xml', 'phpunit.xml.dist'] as const;
const PLAYWRIGHT_CONFIG_NAMES = [
  'playwright.config.ts',
  'playwright.config.mts',
  'playwright.config.cts',
  'playwright.config.js',
  'playwright.config.mjs',
  'playwright.config.cjs',
] as const;
const JEST_CONFIG_NAMES = [
  'jest.config.json',
  'jest.config.js',
  'jest.config.cjs',
  'jest.config.mjs',
  'jest.config.ts',
  'jest.config.cts',
  'jest.config.mts',
] as const;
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
] as const;
const VITEST_WORKSPACE_NAMES = [
  'vitest.workspace.ts',
  'vitest.workspace.mts',
  'vitest.workspace.cts',
  'vitest.workspace.js',
  'vitest.workspace.mjs',
  'vitest.workspace.cjs',
  'vitest.workspace.json',
] as const;
const MOCHA_CONFIG_NAMES = [
  '.mocharc.json',
  '.mocharc.jsonc',
  '.mocharc.yml',
  '.mocharc.yaml',
  '.mocharc.js',
  '.mocharc.cjs',
] as const;

const JS_TEST_RUNNER_MENTION =
  /\b(?:mocha|jest|vitest|playwright|cypress|ava|tap|jasmine|karma|qunit|uvu|wtr|web-test-runner|bun\s+test|node\b[^\n]*--test)\b/iu;
const JS_STUB_TEST_SCRIPT = /^\s*(?:echo\b.*(?:no test|not?\s+specified)|exit\s+0|true|:)\s*$/iu;
const JS_ANY_TEST_FILE = /(?:(?:\.(?:spec|test)|(?:Test|Tests|Spec))\.[cm]?[jt]sx?)$/u;
const XCODEGEN_TEST_TARGET =
  /(?:^|\n)[ \t]*type:\s*['"]?bundle\.(?:unit-test|ui-testing)['"]?(?:\s|$|#)/u;

// Partial `notRun` entries describe one side script, option, lockfile, doc test, or excluded group
// and never account for arbitrary uncovered test files elsewhere in the same folder tree.
const PARTIAL_NOT_RUN_REASON =
  /^(?:filters tests through |is a competing (?:member )?lockfile|skips check steps?|declares dependsOn\b|has a separate (?:local )?"|runs .* in its separate "|runs .* in ".*", which Temrax has no preset for yet|runs .* before ".*" in "|runs separate browser or end-to-end Vitest projects|has Vitest projects \(|declares .* (?:for separate browser tests|but no test script|which Temrax has no preset)|has doc tests,|has tests that wait for features|has a task of its own for Cucumber|excludes PHPUnit test groups?|requires build tag "|is switched off by the tag ")/u;

const SCOPED_SRC_SET_REASON =
  /^(?:has (?:device|platform|integration) tests in|does not add the tests in) "(src\/[^"]+)"/u;

const NODE_VALUE_FLAG =
  /^-(?:r|C)$|^--(?:import|require|loader|conditions|test-reporter(?:-destination)?|test-(?:global-setup|name-pattern|skip-pattern|concurrency|timeout|shard|isolation))$/u;

const JEST_VALUE_FLAG =
  /^-(?:c|t|w)$|^--(?:config|outputFile|rootDir|roots|testMatch|testRegex|testPathPatterns?|testPathIgnorePatterns|testNamePattern|selectProjects|projects|env|testEnvironment|reporters|coverageDirectory|maxWorkers|testTimeout|setupFiles|setupFilesAfterEnv|preset|cacheDirectory|moduleNameMapper|transform|testRunner|shard|changedSince|filter|globals|haste|moduleDirectories|moduleFileExtensions|modulePathIgnorePatterns|resolver|snapshotSerializers|testLocationInResults|transformIgnorePatterns|unmockedModulePathPatterns|watchPathIgnorePatterns)$/u;

const VITEST_VALUE_FLAG =
  /^-(?:c|r|t)$|^--(?:config|root|dir|reporter|outputFile|testNamePattern|project|environment|pool|mode|maxWorkers|minWorkers|maxConcurrency|testTimeout|hookTimeout|teardownTimeout|shard|retry|bail|exclude|include|setupFiles|sequence\.seed|api|browser\.name)$/u;
const VITEST_SUBCOMMANDS = new Set([
  'run',
  'watch',
  'dev',
  'related',
  'bench',
  'typecheck',
  'list',
]);

const MOCHA_VALUE_FLAG =
  /^-(?:r|R|O|t|s|g|f|u|j)$|^--(?:require|reporter|reporter-options?|timeout|slow|grep|fgrep|ui|jobs|config|spec|file|extension|node-option|retries|globals|ignore|exclude|loader|import|package)$/u;

const BUN_TEST_VALUE_FLAG =
  /^-(?:c|r|t)$|^--(?:config|reporter|reporter-outfile|timeout|rerun-each|preload|env-file|cwd|root|test-name-pattern|bail|concurrency|max-concurrency|coverage-dir|coverage-reporter)$/u;

const PLAYWRIGHT_VALUE_FLAG =
  /^-(?:c|g|j)$|^--(?:config|reporter|output|project|grep|grep-invert|workers|retries|timeout|max-failures|shard|update-snapshots|repeat-each|global-timeout|pass-with-no-tests)$/u;

export const isWithin = (folder: string, parent: string) =>
  parent === '.' || folder === parent || folder.startsWith(`${parent}/`);

/** Strips JS/TS line and block comments while keeping string literals (e.g. glob strings) intact. */
export function stripJsComments(source: string): string {
  let out = '';
  let quote: '"' | "'" | '`' | null = null;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (quote !== null) {
      out += ch;
      if (ch === '\\' && next !== undefined) {
        out += next;
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
      if (i < source.length) out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

export function markerFolders(paths: readonly string[], fileName: string): ReadonlySet<string> {
  const dirs = new Set<string>();
  for (const path of paths) {
    if (posix.basename(path) === fileName) dirs.add(posix.dirname(path));
  }
  return dirs;
}

export function nearestMarkerFolder(folder: string, dirs: ReadonlySet<string>): string | null {
  let current = folder;
  while (true) {
    if (dirs.has(current)) return current;
    if (current === '.' || !current.includes('/')) return dirs.has('.') ? '.' : null;
    current = posix.dirname(current);
  }
}

function joinRelative(base: string, rel: string): string | null {
  const clean = rel.replaceAll('\\', '/').replace(/^\.\/(?=.)|\/+$/gu, '');
  if (clean.startsWith('/') || /^[A-Za-z]:/u.test(clean)) return null;
  const joined = posix.normalize(
    clean === '' || clean === '.' ? base : base === '.' ? clean : `${base}/${clean}`,
  );
  if (joined === '..' || joined.startsWith('../') || joined.startsWith('/')) return null;
  return joined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readJsonRecord(
  read: (path: string) => string | null,
  path: string,
): Record<string, unknown> | null {
  const text = read(path);
  if (text === null) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function expandBraces(pattern: string, limit = 128): readonly string[] {
  const match = /\{([^{}]+)\}/u.exec(pattern);
  if (!match) return [pattern];
  const prefix = pattern.slice(0, match.index);
  const suffix = pattern.slice(match.index + match[0].length);
  const parts = match[1]!.split(',');
  const out: string[] = [];
  for (const part of parts) {
    for (const tail of expandBraces(prefix + part + suffix, limit)) {
      out.push(tail);
      if (out.length >= limit) return out;
    }
  }
  return out;
}

function globBodyToRegex(raw: string): string | null {
  let body = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (
      (ch === '?' || ch === '@' || ch === '+' || ch === '*' || ch === '!') &&
      raw[i + 1] === '('
    ) {
      if (ch === '!') return null;
      let depth = 0;
      let end = -1;
      const branches: string[] = [];
      let branchStart = i + 2;
      for (let j = i + 2; j < raw.length; j += 1) {
        const c = raw[j]!;
        if (c === '\\') {
          j += 1;
          continue;
        }
        if (c === '(') depth += 1;
        else if (c === ')') {
          if (depth === 0) {
            branches.push(raw.slice(branchStart, j));
            end = j;
            break;
          }
          depth -= 1;
        } else if (c === '|' && depth === 0) {
          branches.push(raw.slice(branchStart, j));
          branchStart = j + 1;
        }
      }
      if (end === -1) return null;
      const converted: string[] = [];
      for (const branch of branches) {
        const sub = globBodyToRegex(branch);
        if (sub === null) return null;
        converted.push(sub);
      }
      const quant = ch === '@' ? '' : ch;
      body += `(?:${converted.join('|')})${quant}`;
      i = end;
      continue;
    }
    if (ch === '[') {
      const close = raw.indexOf(']', i + 1);
      if (close !== -1 && !raw.slice(i + 1, close).includes('/')) {
        let inner = raw.slice(i + 1, close);
        if (inner.startsWith('!')) inner = `^${inner.slice(1)}`;
        body += `[${inner}]`;
        i = close;
        continue;
      }
    }
    if (ch === '*' && raw[i + 1] === '*') {
      if (raw[i + 2] === '/') {
        body += '(?:.*/)?';
        i += 2;
      } else {
        body += '.*';
        i += 1;
      }
    } else if (ch === '*') {
      body += '[^/]*';
    } else if (ch === '?') {
      body += '[^/]';
    } else {
      body += ch.replace(/[\\^$+()[\]{}|.]/gu, '\\$&');
    }
  }
  return body;
}

function globSegmentToRegex(raw: string): RegExp | null {
  const body = globBodyToRegex(raw);
  if (body === null) return null;
  try {
    return new RegExp(`^${body}$`, 'u');
  } catch {
    return null;
  }
}

function globMatchesAny(candidate: string, patterns: readonly string[]): boolean {
  for (const raw of patterns) {
    const clean = raw.replaceAll('\\', '/').replace(/^\.\/|\/+$/gu, '');
    if (!clean || clean === '.') {
      if (candidate === '.') return true;
      continue;
    }
    for (const expanded of expandBraces(clean)) {
      const re = globSegmentToRegex(expanded);
      if (re !== null && re.test(candidate)) return true;
    }
  }
  return false;
}

function pathPatternMatches(pattern: string, relPath: string): boolean {
  const clean = pattern.replaceAll('\\', '/').replace(/^\.\/|\/+$/gu, '');
  if (!clean || clean === '.') return true;
  if (clean.startsWith('/') || clean.startsWith('..')) return false;
  if (!/[*?{[\]()@+!]/u.test(clean)) return relPath === clean || relPath.startsWith(`${clean}/`);
  for (const expanded of expandBraces(clean)) {
    const regex = globSegmentToRegex(expanded);
    if (regex === null) return true;
    if (regex.test(relPath)) return true;
    for (let slash = relPath.indexOf('/'); slash !== -1; slash = relPath.indexOf('/', slash + 1)) {
      if (regex.test(relPath.slice(0, slash))) return true;
    }
  }
  return false;
}

/** Matches an include-glob list that may contain `!` negated patterns; returns `true` when covered. */
function globListMatchesFile(patterns: readonly string[], candidates: readonly string[]): boolean {
  const positive = patterns.filter((p) => !p.startsWith('!'));
  const negative = patterns.filter((p) => p.startsWith('!')).map((p) => p.slice(1));
  if (positive.length > 0) {
    const included = positive.some((pat) =>
      candidates.some((candidate) => pathPatternMatches(pat, candidate)),
    );
    if (!included) return false;
  }
  for (const neg of negative) {
    if (candidates.some((candidate) => pathPatternMatches(neg, candidate))) return false;
  }
  return true;
}

/** Matches an exclude-glob list that may contain `!` re-include patterns; returns `true` when excluded. */
function excludeGlobListExcludesFile(
  patterns: readonly string[],
  candidates: readonly string[],
): boolean {
  const positive = patterns.filter((p) => !p.startsWith('!'));
  const reinclude = patterns.filter((p) => p.startsWith('!')).map((p) => p.slice(1));
  if (!positive.some((pat) => candidates.some((c) => pathPatternMatches(pat, c)))) return false;
  if (reinclude.some((pat) => candidates.some((c) => pathPatternMatches(pat, c)))) return false;
  return true;
}

function readPnpmWorkspacePatterns(text: string): readonly string[] {
  const lines = text.split(/\r?\n/u);
  const patterns: string[] = [];
  let inPackages = false;
  for (const raw of lines) {
    const line = raw.replace(/#.*$/u, '');
    if (/^\s*packages\s*:/u.test(line)) {
      inPackages = true;
      continue;
    }
    if (!inPackages) continue;
    if (/^\S/u.test(line)) break;
    const item = /^\s*-\s*(['"]?)([^'"]+)\1\s*$/u.exec(line);
    if (item?.[2]) patterns.push(item[2].trim());
  }
  return patterns;
}

export function readJsWorkspaces(
  dir: string,
  pkgJsonDirs: ReadonlySet<string>,
  read: (path: string) => string | null,
): JsWorkspaceInfo {
  const patterns: string[] = [];
  const manifestPath = dir === '.' ? 'package.json' : `${dir}/package.json`;
  const manifest = readJsonRecord(read, manifestPath);
  const rawWs = manifest?.['workspaces'];
  if (Array.isArray(rawWs)) {
    for (const item of rawWs) if (typeof item === 'string') patterns.push(item);
  } else if (isRecord(rawWs) && Array.isArray(rawWs['packages'])) {
    for (const item of rawWs['packages']) if (typeof item === 'string') patterns.push(item);
  }
  const pnpmPath = dir === '.' ? 'pnpm-workspace.yaml' : `${dir}/pnpm-workspace.yaml`;
  const pnpmText = read(pnpmPath);
  if (pnpmText !== null) patterns.push(...readPnpmWorkspacePatterns(pnpmText));

  const positive = patterns.filter((p) => !p.startsWith('!'));
  const negative = patterns.filter((p) => p.startsWith('!')).map((p) => p.slice(1));
  const members = new Set<string>();
  const folderByName = new Map<string, string>();
  if (positive.length === 0) return { members, folderByName };

  for (const pkgDir of pkgJsonDirs) {
    if (pkgDir === dir || !isWithin(pkgDir, dir)) continue;
    const rel = dir === '.' ? pkgDir : pkgDir.slice(dir.length + 1);
    if (!globMatchesAny(rel, positive)) continue;
    if (negative.length > 0 && globMatchesAny(rel, negative)) continue;
    members.add(pkgDir);
    const pkg = readJsonRecord(read, `${pkgDir}/package.json`);
    if (typeof pkg?.['name'] === 'string' && !folderByName.has(pkg['name'])) {
      folderByName.set(pkg['name'], pkgDir);
    }
  }
  return { members, folderByName };
}

function splitAndChainSimple(script: string): readonly string[] | null {
  const parts: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < script.length; i += 1) {
    const ch = script[i]!;
    if (quote) {
      if (quote === '"' && (ch === '$' || ch === '`')) return null;
      current += ch;
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
    } else if (ch === '&' && script[i + 1] === '&') {
      if (!current.trim()) return null;
      parts.push(current.trim());
      current = '';
      i += 1;
    } else if (/[|&;<>$`()\r\n]/u.test(ch)) {
      return null;
    } else {
      current += ch;
    }
  }
  return quote === null && current.trim() ? [...parts, current.trim()] : null;
}

function splitFlag(token: string): readonly [string, string | undefined] {
  const eq = token.indexOf('=');
  return eq === -1 ? [token, undefined] : [token.slice(0, eq), token.slice(eq + 1)];
}

function resolveWorkspaceOrDir(
  base: string,
  raw: string,
  ctx: AccountCoverageContext,
): string | null {
  const ws = ctx.jsWorkspaces(base);
  const byName = ws.folderByName.get(raw);
  if (byName !== undefined) return byName;
  if (/[*?]|\.\.\./u.test(raw)) return null;
  const candidate = joinRelative(base, raw);
  if (candidate !== null && ctx.pkgJsonDirs.has(candidate)) return candidate;
  return candidate;
}

export function jsCommandTargetDir(command: PresetCommand, ctx: AccountCoverageContext): string {
  const base = command.cwd ?? '.';
  const args = command.args ?? [];
  const tool = command.tool;

  if (tool === 'yarn' && args[0] === 'workspace' && args[1]) {
    return resolveWorkspaceOrDir(base, args[1], ctx) ?? base;
  }

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === '--') break;
    if (tool === 'bun' && token === 'test') break;
    const [flag, inline] = splitFlag(token);
    if (tool === 'bun' && flag === '--cwd') {
      const val = inline ?? args[i + 1];
      if (val) return joinRelative(base, val) ?? base;
    }
    if (tool === 'pnpm' && (flag === '--dir' || flag === '-C')) {
      const val = inline ?? args[i + 1];
      if (val) return joinRelative(base, val) ?? base;
    }
    if (tool === 'pnpm' && (flag === '--filter' || flag === '-F')) {
      const val = inline ?? args[i + 1];
      if (val && !val.startsWith('!') && !val.includes('...')) {
        const resolved = resolveWorkspaceOrDir(base, val, ctx);
        if (resolved !== null) return resolved;
      }
    }
    if (tool === 'npm' && (flag === '--workspace' || flag === '-w' || flag === '--prefix')) {
      const val = inline ?? args[i + 1];
      if (val) {
        const resolved = resolveWorkspaceOrDir(base, val, ctx);
        if (resolved !== null) return resolved;
      }
    }
  }
  return base;
}

interface ResolvedJsRunner {
  readonly runner: 'node' | 'playwright' | 'jest' | 'vitest' | 'bun' | 'mocha';
  readonly args: readonly string[];
}

function unwrapRunnerWords(words: readonly string[]): readonly string[] {
  let i = 0;
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[i]!)) i += 1;
  let rest = words.slice(i);
  for (let step = 0; step < 3; step += 1) {
    if (rest[0] === 'npx' || rest[0] === 'pnpm' || rest[0] === 'yarn' || rest[0] === 'bunx') {
      let j = 1;
      while (j < rest.length && ['--no-install', 'exec', '-s', '--silent', '-y'].includes(rest[j]!))
        j += 1;
      if ((rest[0] === 'pnpm' || rest[0] === 'yarn') && rest[j] === 'run') j += 1;
      if (
        j < rest.length &&
        /^(?:jest|vitest|playwright|mocha|node|bun|cross-env|dotenv|dotenv-cli)$/u.test(rest[j]!)
      ) {
        rest = rest.slice(j);
        continue;
      }
    }
    if (rest[0] === 'bun' && rest[1] === 'x') {
      rest = rest.slice(2);
      continue;
    }
    if (rest[0] === 'cross-env') {
      let j = 1;
      while (j < rest.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(rest[j]!)) j += 1;
      rest = rest.slice(rest[j] === '--' ? j + 1 : j);
      continue;
    }
    if (rest[0] === 'dotenv' || rest[0] === 'dotenv-cli') {
      const sep = rest.indexOf('--');
      if (sep !== -1) {
        rest = rest.slice(sep + 1);
        continue;
      }
    }
    break;
  }
  return rest;
}

function classifyRunnerWords(words: readonly string[]): ResolvedJsRunner | null {
  const rest = unwrapRunnerWords(words);
  const head = rest[0];
  if (!head) return null;
  if (head === 'node' && rest.includes('--test')) {
    return { runner: 'node', args: rest.slice(1) };
  }
  if (head === 'playwright') {
    const args = rest[1] === 'test' ? rest.slice(2) : rest.slice(1);
    return { runner: 'playwright', args };
  }
  if (head === 'jest') return { runner: 'jest', args: rest.slice(1) };
  if (head === 'vitest') return { runner: 'vitest', args: rest.slice(1) };
  if (head === 'mocha') return { runner: 'mocha', args: rest.slice(1) };
  if (head === 'bun' && rest[1] === 'test') return { runner: 'bun', args: rest.slice(2) };
  return null;
}

function extractRunScript(
  tool: string,
  args: readonly string[],
): { readonly scriptKey: string; readonly extraArgs: readonly string[] } | null {
  if (tool !== 'npm' && tool !== 'pnpm' && tool !== 'yarn' && tool !== 'bun') return null;
  let i = 0;
  if (tool === 'yarn' && args[0] === 'workspace' && args[1]) i = 2;
  while (i < args.length) {
    const token = args[i]!;
    if (token === '--') return null;
    if (token === 'run') {
      const key = args[i + 1];
      if (!key || key.startsWith('-')) return null;
      const tail = args.slice(i + 2);
      return { scriptKey: key, extraArgs: tail[0] === '--' ? tail.slice(1) : tail };
    }
    if (token.startsWith('-')) {
      const [flag, inline] = splitFlag(token);
      if (
        inline === undefined &&
        /^-(?:C|F|w)$|^--(?:cwd|dir|filter|workspace|prefix)$/u.test(flag)
      ) {
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    return null;
  }
  return null;
}

function resolvePackageScript(
  scripts: Readonly<Record<string, string>>,
  key: string,
  extraArgs: readonly string[],
  depth = 0,
): readonly ResolvedJsRunner[] | null {
  if (depth > 4) return null;
  const raw = scripts[key];
  if (typeof raw !== 'string') return null;
  const links = splitAndChainSimple(raw);
  if (links === null || links.length === 0) return null;

  const found: ResolvedJsRunner[] = [];
  for (const [idx, link] of links.entries()) {
    const words = commandWords(link);
    if (words === null) return null;
    const isLast = idx === links.length - 1;
    const tailExtra = isLast ? extraArgs : [];
    const direct = classifyRunnerWords(words);
    if (direct !== null) {
      found.push({ runner: direct.runner, args: [...direct.args, ...tailExtra] });
      continue;
    }
    const unwrapped = unwrapRunnerWords(words);
    const hop = extractRunScript(unwrapped[0] ?? '', unwrapped.slice(1));
    if (hop && hop.scriptKey !== key && typeof scripts[hop.scriptKey] === 'string') {
      const nested = resolvePackageScript(
        scripts,
        hop.scriptKey,
        [...hop.extraArgs, ...tailExtra],
        depth + 1,
      );
      if (nested !== null) found.push(...nested);
    }
  }
  return found.length > 0 ? found : null;
}

function resolveJsRunners(
  command: PresetCommand,
  targetDir: string,
  read: (path: string) => string | null,
): readonly ResolvedJsRunner[] | null {
  const args = command.args ?? [];
  const direct = classifyRunnerWords([command.tool, ...args]);
  if (direct !== null) return [direct];

  const run = extractRunScript(command.tool, args);
  if (run === null) return null;
  const manifest = readJsonRecord(
    read,
    targetDir === '.' ? 'package.json' : `${targetDir}/package.json`,
  );
  const scriptsField = manifest?.['scripts'];
  if (!isRecord(scriptsField)) return null;
  const scripts: Record<string, string> = {};
  for (const [k, v] of Object.entries(scriptsField)) {
    if (typeof v === 'string') scripts[k] = v;
  }
  return resolvePackageScript(scripts, run.scriptKey, run.extraArgs);
}

function configArgFrom(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === '--') break;
    const [flag, inline] = splitFlag(token);
    if (flag === '--config' || flag === '-c') {
      const value = inline ?? args[i + 1];
      if (value && !value.startsWith('-')) return value;
    }
  }
  return null;
}

const nodeDefaults = readNodeTestScript('node --test');

export function isNodeTestFile(path: string): boolean {
  return (
    path.includes('test') &&
    nodeDefaults.outcome === 'read' &&
    nodeDefaults.patterns.some((pattern) => posix.matchesGlob(path, pattern))
  );
}

function nodePositionalTestArgs(args: readonly string[]): readonly string[] {
  const positionals: string[] = [];
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (afterDoubleDash) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (token.startsWith('-')) {
      const [flag, inline] = splitFlag(token);
      if (inline === undefined && NODE_VALUE_FLAG.test(flag)) i += 1;
      continue;
    }
    positionals.push(token);
  }
  return positionals;
}

interface ParsedPattern {
  readonly kind: 'string' | 'regex';
  readonly value: string;
}

interface ExtractedObject {
  readonly entries: ReadonlyMap<string, string>;
  readonly hasSpread: boolean;
}

const REGEX_PRECEDER = /^$|[:=,([!&|?{};\n]$/u;

function findMatchingDelimiter(source: string, openIdx: number): number {
  const open = source[openIdx];
  const close = open === '{' ? '}' : open === '[' ? ']' : open === '(' ? ')' : '';
  if (!close) return -1;
  let depth = 0;
  let quote: '"' | "'" | '`' | null = null;
  let prevNonWs = '';
  for (let i = openIdx; i < source.length; i += 1) {
    const ch = source[i]!;
    if (quote !== null) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === quote) {
        quote = null;
        prevNonWs = ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (
      ch === '/' &&
      source[i + 1] !== '/' &&
      source[i + 1] !== '*' &&
      REGEX_PRECEDER.test(prevNonWs)
    ) {
      let inClass = false;
      i += 1;
      while (i < source.length) {
        const rc = source[i]!;
        if (rc === '\\') {
          i += 1;
        } else if (rc === '[') {
          inClass = true;
        } else if (rc === ']') {
          inClass = false;
        } else if (rc === '/' && !inClass) {
          break;
        }
        i += 1;
      }
      prevNonWs = '/';
      continue;
    }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
    if (!/\s/u.test(ch)) prevNonWs = ch;
  }
  return -1;
}

function splitTopLevelCommas(body: string): readonly string[] {
  const parts: string[] = [];
  let start = 0;
  let brace = 0;
  let bracket = 0;
  let paren = 0;
  let quote: '"' | "'" | '`' | null = null;
  let prevNonWs = '';
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (quote !== null) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === quote) {
        quote = null;
        prevNonWs = ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (
      ch === '/' &&
      body[i + 1] !== '/' &&
      body[i + 1] !== '*' &&
      REGEX_PRECEDER.test(prevNonWs)
    ) {
      let inClass = false;
      i += 1;
      while (i < body.length) {
        const rc = body[i]!;
        if (rc === '\\') {
          i += 1;
        } else if (rc === '[') {
          inClass = true;
        } else if (rc === ']') {
          inClass = false;
        } else if (rc === '/' && !inClass) {
          break;
        }
        i += 1;
      }
      prevNonWs = '/';
      continue;
    }
    if (ch === '{') brace += 1;
    else if (ch === '}') brace -= 1;
    else if (ch === '[') bracket += 1;
    else if (ch === ']') bracket -= 1;
    else if (ch === '(') paren += 1;
    else if (ch === ')') paren -= 1;
    else if (ch === ',' && brace === 0 && bracket === 0 && paren === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
    if (!/\s/u.test(ch)) prevNonWs = ch;
  }
  parts.push(body.slice(start));
  return parts;
}

function extractObjectEntries(objectLiteral: string): ExtractedObject | null {
  const trimmed = objectLiteral.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  const entries = new Map<string, string>();
  let hasSpread = false;
  for (const rawPart of splitTopLevelCommas(trimmed.slice(1, -1))) {
    const part = rawPart.trim();
    if (!part) continue;
    if (part.startsWith('...')) {
      hasSpread = true;
      continue;
    }
    const keyMatch =
      /^(?:(['"])([A-Za-z0-9_$-]+)\1|([A-Za-z_$][A-Za-z0-9_$]*))\s*:\s*([\s\S]+)$/u.exec(part);
    if (!keyMatch) continue;
    const key = keyMatch[2] ?? keyMatch[3]!;
    entries.set(key, keyMatch[4]!.trim());
  }
  return { entries, hasSpread };
}

function resolveConstDeclExpr(source: string, ident: string): string | null {
  const declRe = new RegExp(`\\b(?:const|let|var)\\s+${ident}(?:\\s*:[^=]+)?\\s*=\\s*`, 'u');
  const match = declRe.exec(source);
  if (!match) return null;
  return source.slice(match.index + match[0].length);
}

function unwrapConfigExprToObject(expr: string, fullSource: string, depth = 0): string | null {
  if (depth > 6) return null;
  let current = expr
    .trim()
    .replace(/;+\s*$/u, '')
    .trim();
  // Strip outer parentheses wrapping an expression (e.g. `({ ... })`) when they wrap the whole expr.
  while (current.startsWith('(')) {
    const close = findMatchingDelimiter(current, 0);
    if (close === -1) break;
    const tail = current.slice(close + 1).trim();
    if (tail === '' || /^(?:as|satisfies)\b/u.test(tail)) {
      current = current.slice(1, close).trim();
      continue;
    }
    if (tail.startsWith('=>')) {
      return unwrapConfigExprToObject(tail.slice(2), fullSource, depth + 1);
    }
    break;
  }

  // `async (...) => ...` or `ident => ...`
  const asyncArrow = /^async\s+/u.exec(current);
  if (asyncArrow) {
    return unwrapConfigExprToObject(current.slice(asyncArrow[0].length), fullSource, depth + 1);
  }
  const identArrow = /^[A-Za-z_$][A-Za-z0-9_$]*\s*=>\s*([\s\S]+)$/u.exec(current);
  if (identArrow) return unwrapConfigExprToObject(identArrow[1]!, fullSource, depth + 1);

  // `function (...) { ... return { ... }; }`
  const fnMatch = /^function\b[^(]*\(/u.exec(current);
  if (fnMatch) {
    const closeParen = findMatchingDelimiter(current, fnMatch[0].length - 1);
    if (closeParen !== -1) {
      const rest = current.slice(closeParen + 1).trim();
      if (rest.startsWith('{')) return unwrapReturnObjectFromBlock(rest, fullSource, depth + 1);
    }
    return null;
  }

  // `defineConfig(...)`, `defineProject(...)`, `mergeConfig(base, override)`
  const callMatch = /^([A-Za-z_$][A-Za-z0-9_$.]*)\s*\(/u.exec(current);
  if (callMatch) {
    const closeParen = findMatchingDelimiter(current, callMatch[0].length - 1);
    if (closeParen !== -1) {
      const inner = current.slice(callMatch[0].length, closeParen).trim();
      const args = splitTopLevelCommas(inner)
        .map((s) => s.trim())
        .filter(Boolean);
      const fnName = callMatch[1]!.split('.').at(-1);
      if (fnName === 'mergeConfig' && args.length >= 2) {
        return unwrapConfigExprToObject(args[1]!, fullSource, depth + 1);
      }
      if (args.length >= 1) {
        return unwrapConfigExprToObject(args[0]!, fullSource, depth + 1);
      }
    }
    return null;
  }

  if (current.startsWith('{')) {
    const close = findMatchingDelimiter(current, 0);
    if (close === -1) return null;
    const candidate = current.slice(0, close + 1);
    // If this block contains a top-level `return`, treat it as a function block rather than an object.
    if (
      /\breturn\s+[{([A-Za-z]/u.test(candidate) &&
      !/^\{\s*[A-Za-z0-9_'"$-]+\s*:/u.test(candidate)
    ) {
      return unwrapReturnObjectFromBlock(candidate, fullSource, depth + 1);
    }
    return candidate;
  }

  const identMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+(?:as|satisfies)\b|\s*;|\s*$)/u.exec(
    current,
  );
  if (identMatch) {
    const resolved = resolveConstDeclExpr(fullSource, identMatch[1]!);
    if (resolved !== null) return unwrapConfigExprToObject(resolved, fullSource, depth + 1);
  }
  return null;
}

function unwrapReturnObjectFromBlock(
  block: string,
  fullSource: string,
  depth: number,
): string | null {
  const inner = block.slice(1, -1);
  for (const match of inner.matchAll(/\breturn\s+/gu)) {
    const start = match.index! + match[0].length;
    const candidate = unwrapConfigExprToObject(inner.slice(start), fullSource, depth + 1);
    if (candidate !== null) return candidate;
  }
  return null;
}

function extractExportedConfigObject(stripped: string): ExtractedObject | null {
  const markers = [/\bexport\s+default\s+/gu, /\bmodule\.exports\s*=\s*/gu];
  for (const marker of markers) {
    const matches = [...stripped.matchAll(marker)];
    const last = matches.at(-1);
    if (!last) continue;
    const objLiteral = unwrapConfigExprToObject(
      stripped.slice(last.index! + last[0].length),
      stripped,
    );
    if (objLiteral !== null) return extractObjectEntries(objLiteral);
  }
  return null;
}

function parseJsStringLiteral(expr: string): string | null {
  const trimmed = expr
    .trim()
    .replace(/\s+(?:as|satisfies)\s+[\s\S]+$/u, '')
    .trim();
  const quoted = /^(['"])((?:\\.|[^\\])*)\1$/u.exec(trimmed);
  if (quoted) {
    return quoted[2]!.replace(/\\(['"\\])/gu, '$1');
  }
  const tpl = /^`([^`$\\]*)`$/u.exec(trimmed);
  return tpl ? tpl[1]! : null;
}

function parseJsRegexLiteral(expr: string): string | null {
  const trimmed = expr.trim();
  const match = /^\/((?:\\.|[^/\\\n])+)\/[a-z]*$/u.exec(trimmed);
  return match ? match[1]! : null;
}

function parseJsPathExpr(
  expr: string,
  dirnameBase: string,
  targetDir: string,
  stringBase = dirnameBase,
): string | null {
  const lit = parseJsStringLiteral(expr);
  if (lit !== null) return joinRelative(stringBase, lit);
  const trimmed = expr.trim();

  // `path.resolve(__dirname, 'a', 'b')` / `resolve(import.meta.dirname, 'a')` / `path.join(process.cwd(), 'a')`
  const callMatch = /^(?:[A-Za-z_$][A-Za-z0-9_$]*\.)?(?:resolve|join)\s*\(([\s\S]*)\)$/u.exec(
    trimmed,
  );
  if (callMatch) {
    const args = splitTopLevelCommas(callMatch[1]!)
      .map((s) => s.trim())
      .filter(Boolean);
    if (args.length < 2) return null;
    const anchorExpr = args[0]!;
    const anchor =
      anchorExpr === '__dirname' || anchorExpr === 'import.meta.dirname'
        ? dirnameBase
        : anchorExpr === 'process.cwd()'
          ? targetDir
          : null;
    if (anchor === null) return null;
    let current = anchor;
    for (const partExpr of args.slice(1)) {
      const seg = parseJsStringLiteral(partExpr);
      if (seg === null) return null;
      const next = joinRelative(current, seg);
      if (next === null) return null;
      current = next;
    }
    return current;
  }

  // `fileURLToPath(new URL('./test/unit', import.meta.url))`
  const urlMatch =
    /^(?:fileURLToPath\s*\(\s*)?new\s+URL\s*\(\s*(['"])([^'"]+)\1\s*,\s*import\.meta\.url\s*\)\s*(?:\)\s*)?(?:\.pathname)?$/u.exec(
      trimmed,
    );
  if (urlMatch) return joinRelative(dirnameBase, urlMatch[2]!);
  return null;
}

function parseJsArrayItems(expr: string): readonly string[] | null {
  const trimmed = expr
    .trim()
    .replace(/\s+(?:as|satisfies)\s+[\s\S]+$/u, '')
    .trim();
  if (!trimmed.startsWith('[')) return null;
  const close = findMatchingDelimiter(trimmed, 0);
  if (close === -1) return null;
  return splitTopLevelCommas(trimmed.slice(1, close))
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseJsStrictStringArray(expr: string): readonly string[] | null {
  const items = parseJsArrayItems(expr);
  if (items === null) return null;
  const out: string[] = [];
  for (const item of items) {
    if (item.startsWith('...')) return null;
    const lit = parseJsStringLiteral(item);
    if (lit === null) return null;
    out.push(lit);
  }
  return out;
}

function parseJsExclusionPatterns(expr: string): readonly ParsedPattern[] | null {
  const items = parseJsArrayItems(expr);
  if (items === null) {
    const str = parseJsStringLiteral(expr);
    if (str !== null) return [{ kind: 'string', value: str }];
    const reg = parseJsRegexLiteral(expr);
    if (reg !== null) return [{ kind: 'regex', value: reg }];
    return null;
  }
  const out: ParsedPattern[] = [];
  for (const item of items) {
    if (item.startsWith('...')) continue;
    const str = parseJsStringLiteral(item);
    if (str !== null) {
      out.push({ kind: 'string', value: str });
      continue;
    }
    const reg = parseJsRegexLiteral(item);
    if (reg !== null) out.push({ kind: 'regex', value: reg });
  }
  return out.length > 0 ? out : null;
}

function parseJsStrictPatterns(expr: string): readonly ParsedPattern[] | null {
  const items = parseJsArrayItems(expr);
  if (items === null) {
    const str = parseJsStringLiteral(expr);
    if (str !== null) return [{ kind: 'string', value: str }];
    const reg = parseJsRegexLiteral(expr);
    if (reg !== null) return [{ kind: 'regex', value: reg }];
    return null;
  }
  const out: ParsedPattern[] = [];
  for (const item of items) {
    if (item.startsWith('...')) return null;
    const str = parseJsStringLiteral(item);
    if (str !== null) {
      out.push({ kind: 'string', value: str });
      continue;
    }
    const reg = parseJsRegexLiteral(item);
    if (reg !== null) {
      out.push({ kind: 'regex', value: reg });
      continue;
    }
    return null;
  }
  return out;
}

function stringListOrNull(value: unknown): readonly string[] | null {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    return value as string[];
  }
  return null;
}

/** Extracts literal `testDir` directories from a Playwright config file, or `null` if dynamic/absent. */
export function readPlaywrightTestDirs(
  configPath: string,
  read: (path: string) => string | null,
): readonly string[] | null {
  const raw = read(configPath);
  if (raw === null) return null;
  const stripped = stripJsComments(raw);
  const allOccurrences = [...stripped.matchAll(/\btestDir\s*:\s*([^\n,}\]]+)/gu)];
  if (allOccurrences.length === 0) return null;
  const configDir = posix.dirname(configPath);
  const dirs: string[] = [];
  for (const match of allOccurrences) {
    const resolved = parseJsPathExpr(match[1]!.trim(), configDir, configDir);
    if (resolved === null) return null;
    if (!dirs.includes(resolved)) dirs.push(resolved);
  }
  return dirs.length > 0 ? dirs : null;
}

interface PlaywrightConfigRules {
  readonly testDirs: readonly string[] | null;
  readonly testMatch: readonly ParsedPattern[] | null;
  readonly testIgnore: readonly ParsedPattern[] | null;
}

function readPlaywrightConfigRules(
  configPath: string,
  read: (path: string) => string | null,
): PlaywrightConfigRules | null {
  const testDirs = readPlaywrightTestDirs(configPath, read);
  const raw = read(configPath);
  if (raw === null)
    return testDirs !== null ? { testDirs, testMatch: null, testIgnore: null } : null;
  const obj = extractExportedConfigObject(stripJsComments(raw));
  if (obj === null || obj.entries.has('projects')) {
    return testDirs !== null ? { testDirs, testMatch: null, testIgnore: null } : null;
  }
  const matchExpr = obj.entries.get('testMatch');
  const ignoreExpr = obj.entries.get('testIgnore');
  const testMatch = matchExpr !== undefined ? parseJsStrictPatterns(matchExpr) : null;
  const testIgnore = ignoreExpr !== undefined ? parseJsExclusionPatterns(ignoreExpr) : null;
  if (testDirs === null && testMatch === null && testIgnore === null) return null;
  return { testDirs, testMatch, testIgnore };
}

function playwrightPatternMatches(pat: ParsedPattern, candidates: readonly string[]): boolean {
  if (pat.kind === 'regex') {
    const re = compileSafeRegex(pat.value);
    return re !== null && candidates.some((c) => re.test(c) || re.test(`/${c}`));
  }
  if (!pat.value.includes('/')) {
    return candidates.some(
      (c) => pathPatternMatches(pat.value, c) || pathPatternMatches(pat.value, posix.basename(c)),
    );
  }
  return candidates.some((c) => pathPatternMatches(pat.value, c));
}

interface JestLiteralRules {
  readonly rootDir: string;
  readonly rootDirKnown: boolean;
  readonly roots: readonly string[] | null;
  readonly projects: readonly string[] | null;
  readonly testRegex: readonly string[] | null;
  readonly testMatch: readonly string[] | null;
  readonly testPathIgnorePatterns: readonly string[] | null;
}

function readJestRules(
  configPath: string | null,
  targetDir: string,
  read: (path: string) => string | null,
): JestLiteralRules | null {
  const resolveObj = (obj: Record<string, unknown>, baseDir: string): JestLiteralRules | null => {
    const hasRootDir = typeof obj['rootDir'] === 'string';
    const rootDir = hasRootDir
      ? (joinRelative(baseDir, obj['rootDir'] as string) ?? baseDir)
      : baseDir;
    const rootDirKnown = hasRootDir || baseDir === targetDir;
    let projects: readonly string[] | null = null;
    if ('projects' in obj) {
      projects = Array.isArray(obj['projects']) ? stringListOrNull(obj['projects']) : null;
      if (projects === null || projects.length === 0) return null;
      return {
        rootDir,
        rootDirKnown,
        roots: null,
        projects,
        testRegex: null,
        testMatch: null,
        testPathIgnorePatterns: null,
      };
    }
    const roots = Array.isArray(obj['roots']) ? stringListOrNull(obj['roots']) : null;
    const testRegex = stringListOrNull(obj['testRegex']);
    const testMatch = Array.isArray(obj['testMatch']) ? stringListOrNull(obj['testMatch']) : null;
    const testPathIgnorePatterns = Array.isArray(obj['testPathIgnorePatterns'])
      ? stringListOrNull(obj['testPathIgnorePatterns'])
      : null;
    if (
      !roots &&
      !testRegex &&
      !testMatch &&
      !testPathIgnorePatterns &&
      (!rootDirKnown || rootDir === targetDir)
    ) {
      return null;
    }
    return {
      rootDir,
      rootDirKnown,
      roots,
      projects: null,
      testRegex,
      testMatch,
      testPathIgnorePatterns,
    };
  };

  if (configPath !== null) {
    const baseDir = posix.dirname(configPath);
    if (configPath.endsWith('.json')) {
      const obj = readJsonRecord(read, configPath);
      return obj ? resolveObj(obj, baseDir) : null;
    }
    const raw = read(configPath);
    if (raw === null) return null;
    const stripped = stripJsComments(raw);
    const obj = extractExportedConfigObject(stripped);
    if (obj === null) return null;

    let rootDir = baseDir;
    let rootDirKnown = !obj.hasSpread && !obj.entries.has('preset');
    const rootExpr = obj.entries.get('rootDir');
    if (rootExpr !== undefined) {
      const parsed = parseJsPathExpr(rootExpr, baseDir, targetDir);
      if (parsed !== null) {
        rootDir = parsed;
        rootDirKnown = true;
      } else {
        rootDir = targetDir;
        rootDirKnown = false;
      }
    }

    const projectsExpr = obj.entries.get('projects');
    if (projectsExpr !== undefined) {
      const items = parseJsArrayItems(projectsExpr);
      if (items === null || items.length === 0 || items.some((it) => it.startsWith('...'))) {
        return null;
      }
      const projects: string[] = [];
      for (const item of items) {
        const lit = parseJsStringLiteral(item);
        if (lit !== null) {
          projects.push(lit);
          continue;
        }
        const pathVal = parseJsPathExpr(item, baseDir, targetDir);
        if (pathVal !== null) {
          projects.push(pathVal);
          continue;
        }
        return null;
      }
      return {
        rootDir,
        rootDirKnown,
        roots: null,
        projects,
        testRegex: null,
        testMatch: null,
        testPathIgnorePatterns: null,
      };
    }

    let roots: readonly string[] | null = null;
    const rootsExpr = obj.entries.get('roots');
    if (rootsExpr !== undefined) {
      const items = parseJsArrayItems(rootsExpr);
      if (items !== null && items.every((it) => !it.startsWith('...'))) {
        const resolved: string[] = [];
        let ok = true;
        for (const item of items) {
          const lit = parseJsStringLiteral(item);
          if (lit !== null) {
            resolved.push(lit);
            continue;
          }
          const pathVal = parseJsPathExpr(item, baseDir, targetDir);
          if (pathVal !== null) {
            resolved.push(pathVal);
            continue;
          }
          ok = false;
          break;
        }
        if (ok) roots = resolved;
      }
    }

    const testRegexExpr = obj.entries.get('testRegex');
    const testRegexParsed =
      testRegexExpr !== undefined ? parseJsStrictPatterns(testRegexExpr) : null;
    const testRegex = testRegexParsed !== null ? testRegexParsed.map((p) => p.value) : null;

    const testMatchExpr = obj.entries.get('testMatch');
    const testMatch = testMatchExpr !== undefined ? parseJsStrictStringArray(testMatchExpr) : null;

    const ignoreExpr = obj.entries.get('testPathIgnorePatterns');
    const ignoreParsed = ignoreExpr !== undefined ? parseJsExclusionPatterns(ignoreExpr) : null;
    const testPathIgnorePatterns = ignoreParsed !== null ? ignoreParsed.map((p) => p.value) : null;

    if (
      !roots &&
      !testRegex &&
      !testMatch &&
      !testPathIgnorePatterns &&
      (!rootDirKnown || rootDir === targetDir)
    ) {
      return null;
    }
    return {
      rootDir,
      rootDirKnown,
      roots,
      projects: null,
      testRegex,
      testMatch,
      testPathIgnorePatterns,
    };
  }

  const pkg = readJsonRecord(
    read,
    targetDir === '.' ? 'package.json' : `${targetDir}/package.json`,
  );
  if (pkg && isRecord(pkg['jest'])) return resolveObj(pkg['jest'], targetDir);
  return null;
}

function expandJestRootDir(pattern: string, rootDir: string): string {
  const prefix = rootDir === '.' ? '' : `${rootDir}/`;
  return pattern
    .replaceAll('<rootDir>/', prefix)
    .replaceAll('<rootDir>', rootDir === '.' ? '.' : rootDir);
}

function resolveJestRootEntry(entry: string, rootDir: string): string | null {
  if (entry.includes('<rootDir>')) {
    return joinRelative('.', expandJestRootDir(entry, rootDir));
  }
  return joinRelative(rootDir, entry);
}

function compileSafeRegex(raw: string): RegExp | null {
  try {
    return new RegExp(raw, 'u');
  } catch {
    return null;
  }
}

function vitestOrBunPositionalMatches(pattern: string, relPath: string): boolean {
  const clean = pattern.replaceAll('\\', '/').replace(/^\.\/|\/+$/gu, '');
  if (!clean || clean === '.') return true;
  if (/[*?{/]/u.test(clean) || clean.includes('.')) {
    return pathPatternMatches(clean, relPath) || relPath.includes(clean);
  }
  const re = compileSafeRegex(clean);
  return re !== null ? re.test(relPath) : relPath.includes(clean);
}

function mochaSpecMatches(spec: string, relPath: string, recursive: boolean): boolean {
  const clean = spec.replaceAll('\\', '/').replace(/^\.\/|\/+$/gu, '');
  if (!clean || clean === '.') return true;
  if (clean.startsWith('/') || clean.startsWith('..')) return false;
  if (/[*?{[\]()@+]/u.test(clean)) {
    return expandBraces(clean).some((expanded) => {
      const re = globSegmentToRegex(expanded);
      return re === null || re.test(relPath);
    });
  }
  if (relPath === clean) return true;
  if (!relPath.startsWith(`${clean}/`)) return false;
  return recursive || posix.dirname(relPath) === clean;
}

interface ParsedJestCli {
  readonly configPath: string | null;
  readonly rootDir: string | null;
  readonly roots: readonly string[];
  readonly projects: readonly string[];
  readonly runTestsByPath: boolean;
  readonly positionals: readonly string[];
  readonly testPathPatterns: readonly string[];
  readonly testRegexes: readonly string[];
  readonly testMatches: readonly string[];
  readonly ignorePatterns: readonly string[];
}

function parseJestCli(args: readonly string[], targetDir: string): ParsedJestCli {
  let configPath: string | null = null;
  let rootDir: string | null = null;
  const roots: string[] = [];
  const projects: string[] = [];
  let runTestsByPath = false;
  const positionals: string[] = [];
  const testPathPatterns: string[] = [];
  const testRegexes: string[] = [];
  const testMatches: string[] = [];
  const ignorePatterns: string[] = [];

  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (afterDoubleDash) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (token.startsWith('-')) {
      const [flag, inline] = splitFlag(token);
      if (flag === '--runTestsByPath') {
        runTestsByPath = true;
        continue;
      }
      const nextVal = (): string | undefined => {
        if (inline !== undefined) return inline;
        const val = args[i + 1];
        if (val !== undefined && !val.startsWith('-')) {
          i += 1;
          return val;
        }
        return undefined;
      };
      const collectArray = (target: string[]) => {
        if (inline !== undefined) {
          if (inline) target.push(inline);
          return;
        }
        while (args[i + 1] !== undefined && !args[i + 1]!.startsWith('-')) {
          i += 1;
          target.push(args[i]!);
        }
      };
      if (flag === '--config' || flag === '-c') {
        const val = nextVal();
        if (val) configPath = joinRelative(targetDir, val);
      } else if (flag === '--rootDir') {
        const val = nextVal();
        if (val) rootDir = joinRelative(targetDir, val);
      } else if (flag === '--roots') {
        collectArray(roots);
      } else if (flag === '--projects') {
        collectArray(projects);
      } else if (flag === '--testPathPattern' || flag === '--testPathPatterns') {
        const val = nextVal();
        if (val) testPathPatterns.push(val);
      } else if (flag === '--testRegex') {
        const val = nextVal();
        if (val) testRegexes.push(val);
      } else if (flag === '--testMatch') {
        collectArray(testMatches);
      } else if (flag === '--testPathIgnorePatterns') {
        collectArray(ignorePatterns);
      } else if (inline === undefined && JEST_VALUE_FLAG.test(flag)) {
        if (args[i + 1] !== undefined && !args[i + 1]!.startsWith('-')) i += 1;
      }
      continue;
    }
    positionals.push(token);
  }

  return {
    configPath,
    rootDir,
    roots,
    projects,
    runTestsByPath,
    positionals,
    testPathPatterns,
    testRegexes,
    testMatches,
    ignorePatterns,
  };
}

function jestCoversFile(
  args: readonly string[],
  targetDir: string,
  filePath: string,
  fileDir: string,
  relPath: string,
  ctx: AccountCoverageContext,
): boolean {
  const cli = parseJestCli(args, targetDir);
  const configPath =
    cli.configPath !== null
      ? cli.configPath
      : (JEST_CONFIG_NAMES.map((name) => (targetDir === '.' ? name : `${targetDir}/${name}`)).find(
          (candidate) => ctx.pathSet.has(candidate),
        ) ?? null);
  const config = readJestRules(configPath, targetDir, ctx.read);

  const effectiveRootDir = cli.rootDir ?? (config?.rootDirKnown ? config.rootDir : targetDir);
  const effectiveRoots = cli.roots.length > 0 ? cli.roots : (config?.roots ?? null);
  const relFromRoot =
    effectiveRootDir === '.'
      ? filePath
      : filePath.startsWith(`${effectiveRootDir}/`)
        ? filePath.slice(effectiveRootDir.length + 1)
        : relPath;

  const effectiveProjects = cli.projects.length > 0 ? cli.projects : (config?.projects ?? null);
  if (effectiveProjects !== null && effectiveProjects.length > 0) {
    const projectPatterns: string[] = [];
    let allResolved = true;
    for (const rawProj of effectiveProjects) {
      const expanded = resolveJestRootEntry(rawProj, effectiveRootDir);
      if (expanded === null) {
        allResolved = false;
        break;
      }
      projectPatterns.push(ctx.pathSet.has(expanded) ? posix.dirname(expanded) : expanded);
    }
    if (
      allResolved &&
      !projectPatterns.some((pat) =>
        /[*?{[\]()@+]/u.test(pat)
          ? pathPatternMatches(pat, fileDir) || pathPatternMatches(pat, filePath)
          : isWithin(fileDir, pat),
      )
    ) {
      return false;
    }
  }

  if (effectiveRoots !== null && effectiveRoots.length > 0) {
    const inRoot = effectiveRoots.some((entry) => {
      const normalized = resolveJestRootEntry(entry, effectiveRootDir);
      return normalized !== null && isWithin(fileDir, normalized);
    });
    if (!inRoot) return false;
  } else if (effectiveRootDir !== targetDir && !isWithin(fileDir, effectiveRootDir)) {
    return false;
  }

  const effectiveIgnore =
    cli.ignorePatterns.length > 0 ? cli.ignorePatterns : (config?.testPathIgnorePatterns ?? null);
  if (effectiveIgnore !== null && effectiveIgnore.length > 0) {
    for (const raw of effectiveIgnore) {
      const expanded = expandJestRootDir(raw, effectiveRootDir);
      const re = compileSafeRegex(expanded);
      if (
        re &&
        (re.test(`/${filePath}`) ||
          re.test(filePath) ||
          re.test(`/${relFromRoot}`) ||
          re.test(relPath))
      ) {
        return false;
      }
    }
  }

  if (cli.positionals.length > 0) {
    if (cli.runTestsByPath) {
      if (
        !cli.positionals.some(
          (p) => pathPatternMatches(p, relPath) || pathPatternMatches(p, relFromRoot),
        )
      ) {
        return false;
      }
    } else {
      const matched = cli.positionals.some((p) => {
        if (pathPatternMatches(p, relPath) || pathPatternMatches(p, relFromRoot)) return true;
        const re = compileSafeRegex(p);
        return re !== null && (re.test(`/${filePath}`) || re.test(relPath) || re.test(relFromRoot));
      });
      if (!matched) return false;
    }
  }

  if (cli.testPathPatterns.length > 0) {
    const compiled = cli.testPathPatterns.map(compileSafeRegex);
    if (
      compiled.every((re) => re !== null) &&
      !compiled.some((re) => re!.test(`/${filePath}`) || re!.test(relPath) || re!.test(relFromRoot))
    ) {
      return false;
    }
  }

  const effectiveRegex =
    cli.testRegexes.length > 0
      ? cli.testRegexes
      : cli.testMatches.length > 0
        ? null
        : (config?.testRegex ?? null);
  if (effectiveRegex !== null && effectiveRegex.length > 0) {
    const compiled = effectiveRegex.map(compileSafeRegex);
    if (
      compiled.every((re) => re !== null) &&
      !compiled.some((re) => re!.test(`/${filePath}`) || re!.test(`/${relFromRoot}`))
    ) {
      return false;
    }
  }

  const effectiveMatch =
    cli.testMatches.length > 0
      ? cli.testMatches
      : cli.testRegexes.length > 0
        ? null
        : (config?.testMatch ?? null);
  if (effectiveMatch !== null && effectiveMatch.length > 0) {
    const expanded = effectiveMatch.map((raw) => {
      const negated = raw.startsWith('!');
      const body = expandJestRootDir(negated ? raw.slice(1) : raw, effectiveRootDir).replace(
        /^\//u,
        '',
      );
      return negated ? `!${body}` : body;
    });
    if (!globListMatchesFile(expanded, [filePath, relFromRoot])) return false;
  }

  return true;
}

interface VitestConfigRules {
  readonly root: string | null;
  readonly dirRaw: string | null;
  readonly dirResolved: string | null;
  readonly includes: readonly string[] | null;
  readonly excludes: readonly string[] | null;
}

function resolveVitestBaseConfigPath(
  configPath: string,
  stripped: string,
  pathSet: ReadonlySet<string>,
): string | null {
  const mergeMatch = /\bexport\s+default\s+mergeConfig\s*\(\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*,/u.exec(
    stripped,
  );
  if (!mergeMatch) return null;
  const ident = mergeMatch[1]!;
  const escaped = ident.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const importMatch =
    new RegExp(`\\bimport\\s+${escaped}\\s+from\\s+['"](\\.\\.?/[^'"]+)['"]`, 'u').exec(stripped) ??
    new RegExp(
      `\\b(?:const|let|var)\\s+${escaped}\\s*=\\s*require\\(\\s*['"](\\.\\.?/[^'"]+)['"]\\s*\\)`,
      'u',
    ).exec(stripped);
  if (!importMatch) return null;
  const configDir = posix.dirname(configPath);
  const raw = joinRelative(configDir, importMatch[1]!);
  if (!raw) return null;
  if (raw !== configPath && pathSet.has(raw)) return raw;
  const stem = raw.replace(/\.(?:[cm]?js)$/u, '');
  const extensions = ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'];
  for (const base of stem === raw ? [raw] : [raw, stem]) {
    for (const ext of extensions) {
      const candidate = `${base}.${ext}`;
      if (candidate !== configPath && pathSet.has(candidate)) return candidate;
    }
  }
  return null;
}

function readVitestConfigRules(
  configPath: string,
  targetDir: string,
  read: (path: string) => string | null,
  pathSet: ReadonlySet<string>,
  depth = 0,
): VitestConfigRules | null {
  const raw = read(configPath);
  if (raw === null) return null;
  const stripped = stripJsComments(raw);
  const obj = extractExportedConfigObject(stripped);
  if (obj === null) return null;
  const configDir = posix.dirname(configPath);

  const topRootExpr = obj.entries.get('root');
  const topRoot =
    topRootExpr !== undefined
      ? parseJsPathExpr(topRootExpr, configDir, targetDir, targetDir)
      : null;

  let testRoot: string | null = null;
  let dirRaw: string | null = null;
  let dirResolved: string | null = null;
  let includes: readonly string[] | null = null;
  let excludes: readonly string[] | null = null;

  const testExpr = obj.entries.get('test');
  if (testExpr !== undefined) {
    const testObj = extractObjectEntries(testExpr);
    if (testObj !== null) {
      if (testObj.entries.has('projects') || testObj.entries.has('workspace')) return null;
      const testRootExpr = testObj.entries.get('root');
      if (testRootExpr !== undefined) {
        testRoot = parseJsPathExpr(testRootExpr, configDir, targetDir, targetDir);
      }
      const dirExpr = testObj.entries.get('dir');
      if (dirExpr !== undefined) {
        const lit = parseJsStringLiteral(dirExpr);
        if (lit !== null) {
          dirRaw = lit;
        } else {
          dirResolved = parseJsPathExpr(dirExpr, configDir, targetDir);
        }
      }
      const includeExpr = testObj.entries.get('include');
      if (includeExpr !== undefined) {
        includes = parseJsStrictStringArray(includeExpr);
      }
      const excludeExpr = testObj.entries.get('exclude');
      if (excludeExpr !== undefined) {
        const parsed = parseJsExclusionPatterns(excludeExpr);
        if (parsed !== null) {
          const strings = parsed.filter((p) => p.kind === 'string').map((p) => p.value);
          if (strings.length > 0) excludes = strings;
        }
      }
    }
  }

  const basePath = depth < 3 ? resolveVitestBaseConfigPath(configPath, stripped, pathSet) : null;
  const baseRules =
    basePath !== null ? readVitestConfigRules(basePath, targetDir, read, pathSet, depth + 1) : null;

  const root = testRoot ?? topRoot ?? baseRules?.root ?? null;
  const mergedDirRaw = dirRaw ?? baseRules?.dirRaw ?? null;
  const mergedDirResolved = dirResolved ?? baseRules?.dirResolved ?? null;
  const mergedIncludes =
    baseRules?.includes && includes
      ? [...baseRules.includes, ...includes]
      : (includes ?? baseRules?.includes ?? null);
  const mergedExcludes =
    baseRules?.excludes && excludes
      ? [...baseRules.excludes, ...excludes]
      : (excludes ?? baseRules?.excludes ?? null);

  if (
    root === null &&
    mergedDirRaw === null &&
    mergedDirResolved === null &&
    mergedIncludes === null &&
    mergedExcludes === null
  ) {
    return null;
  }
  return {
    root,
    dirRaw: mergedDirRaw,
    dirResolved: mergedDirResolved,
    includes: mergedIncludes,
    excludes: mergedExcludes,
  };
}

interface ParsedVitestCli {
  readonly configPath: string | null;
  readonly root: string | null;
  readonly dirRaw: string | null;
  readonly includes: readonly string[];
  readonly excludes: readonly string[];
  readonly positionals: readonly string[];
}

function parseVitestCli(args: readonly string[], targetDir: string): ParsedVitestCli {
  let configPath: string | null = null;
  let root: string | null = null;
  let dirRaw: string | null = null;
  const includes: string[] = [];
  const excludes: string[] = [];
  const positionals: string[] = [];
  let sawSubcommand = false;
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (afterDoubleDash) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!sawSubcommand && positionals.length === 0 && VITEST_SUBCOMMANDS.has(token)) {
      sawSubcommand = true;
      continue;
    }
    if (token.startsWith('-')) {
      const [flag, inline] = splitFlag(token);
      const nextVal = (): string | undefined => {
        if (inline !== undefined) return inline;
        const val = args[i + 1];
        if (val !== undefined && !val.startsWith('-')) {
          i += 1;
          return val;
        }
        return undefined;
      };
      if (flag === '--config' || flag === '-c') {
        const val = nextVal();
        if (val) configPath = joinRelative(targetDir, val);
      } else if (flag === '--root' || flag === '-r') {
        const val = nextVal();
        if (val) root = joinRelative(targetDir, val);
      } else if (flag === '--dir') {
        const val = nextVal();
        if (val) dirRaw = val;
      } else if (flag === '--exclude') {
        const val = nextVal();
        if (val) excludes.push(val);
      } else if (flag === '--include') {
        const val = nextVal();
        if (val) includes.push(val);
      } else if (inline === undefined && VITEST_VALUE_FLAG.test(flag)) {
        if (args[i + 1] !== undefined && !args[i + 1]!.startsWith('-')) i += 1;
      }
      continue;
    }
    positionals.push(token);
  }

  return { configPath, root, dirRaw, includes, excludes, positionals };
}

function vitestCoversFile(
  args: readonly string[],
  targetDir: string,
  filePath: string,
  fileDir: string,
  relPath: string,
  ctx: AccountCoverageContext,
): boolean {
  const cli = parseVitestCli(args, targetDir);
  const configBase = cli.root ?? targetDir;
  const hasWorkspace =
    cli.configPath === null &&
    VITEST_WORKSPACE_NAMES.some((name) =>
      ctx.pathSet.has(configBase === '.' ? name : `${configBase}/${name}`),
    );
  const configPath = hasWorkspace
    ? null
    : (cli.configPath ??
      VITEST_CONFIG_NAMES.map((name) => (configBase === '.' ? name : `${configBase}/${name}`)).find(
        (candidate) => ctx.pathSet.has(candidate),
      ) ??
      (configBase !== targetDir
        ? (VITEST_CONFIG_NAMES.map((name) =>
            targetDir === '.' ? name : `${targetDir}/${name}`,
          ).find((candidate) => ctx.pathSet.has(candidate)) ?? null)
        : null));
  const config =
    configPath !== null
      ? readVitestConfigRules(configPath, targetDir, ctx.read, ctx.pathSet)
      : null;

  const effectiveRoot = cli.root ?? config?.root ?? targetDir;
  const effectiveScanDir =
    cli.dirRaw !== null
      ? (joinRelative(effectiveRoot, cli.dirRaw) ?? effectiveRoot)
      : config?.dirRaw !== null && config?.dirRaw !== undefined
        ? (joinRelative(effectiveRoot, config.dirRaw) ?? effectiveRoot)
        : (config?.dirResolved ?? effectiveRoot);

  if (!isWithin(fileDir, effectiveScanDir)) return false;

  const relFromScan =
    effectiveScanDir === '.'
      ? filePath
      : filePath.startsWith(`${effectiveScanDir}/`)
        ? filePath.slice(effectiveScanDir.length + 1)
        : relPath;
  const relFromRoot =
    effectiveRoot === '.'
      ? filePath
      : filePath.startsWith(`${effectiveRoot}/`)
        ? filePath.slice(effectiveRoot.length + 1)
        : relFromScan;

  const effectiveExcludes = [...(config?.excludes ?? []), ...cli.excludes];
  if (
    effectiveExcludes.length > 0 &&
    excludeGlobListExcludesFile(effectiveExcludes, [relFromScan, relFromRoot])
  ) {
    return false;
  }

  const effectiveIncludes = cli.includes.length > 0 ? cli.includes : (config?.includes ?? null);
  if (
    effectiveIncludes !== null &&
    effectiveIncludes.length > 0 &&
    !globListMatchesFile(effectiveIncludes, [relFromScan, relFromRoot])
  ) {
    return false;
  }

  if (cli.positionals.length > 0) {
    return cli.positionals.some(
      (pat) =>
        vitestOrBunPositionalMatches(pat, relFromScan) ||
        vitestOrBunPositionalMatches(pat, relFromRoot) ||
        vitestOrBunPositionalMatches(pat, relPath),
    );
  }
  return true;
}

interface MochaConfigRules {
  readonly specs: readonly string[];
  readonly excludes: readonly string[];
  readonly recursive: boolean;
}

function parseMochaYaml(text: string): MochaConfigRules | null {
  const lines = text.split(/\r?\n/u);
  const specs: string[] = [];
  const excludes: string[] = [];
  let recursive = false;
  let activeKey: 'spec' | 'exclude' | null = null;
  for (const raw of lines) {
    const line = raw.replace(/#.*$/u, '');
    if (!line.trim()) continue;
    if (/^\s*-\s+/u.test(line) && activeKey !== null) {
      const val = line
        .replace(/^\s*-\s+/u, '')
        .trim()
        .replace(/^(['"])(.*)\1$/u, '$2');
      if (val) (activeKey === 'spec' ? specs : excludes).push(val);
      continue;
    }
    activeKey = null;
    const kv = /^\s*(spec|exclude|ignore|recursive)\s*:\s*(.*)$/u.exec(line);
    if (!kv) continue;
    const key = kv[1]!;
    const rest = kv[2]!.trim();
    if (key === 'recursive') {
      recursive = rest === 'true';
      continue;
    }
    const target = key === 'spec' ? specs : excludes;
    if (!rest) {
      activeKey = key === 'spec' ? 'spec' : 'exclude';
    } else if (rest.startsWith('[') && rest.endsWith(']')) {
      for (const item of splitTopLevelCommas(rest.slice(1, -1))) {
        const clean = item.trim().replace(/^(['"])(.*)\1$/u, '$2');
        if (clean) target.push(clean);
      }
    } else {
      const clean = rest.replace(/^(['"])(.*)\1$/u, '$2');
      if (clean) target.push(clean);
    }
  }
  return specs.length > 0 || excludes.length > 0 || recursive
    ? { specs, excludes, recursive }
    : null;
}

function readMochaConfigRules(
  configPath: string | null,
  targetDir: string,
  read: (path: string) => string | null,
): MochaConfigRules | null {
  const fromRecord = (obj: Record<string, unknown>): MochaConfigRules | null => {
    const specs = stringListOrNull(obj['spec']) ?? [];
    const excludes = [
      ...(stringListOrNull(obj['exclude']) ?? []),
      ...(stringListOrNull(obj['ignore']) ?? []),
    ];
    const recursive = obj['recursive'] === true;
    return specs.length > 0 || excludes.length > 0 || recursive
      ? { specs, excludes, recursive }
      : null;
  };

  if (configPath !== null) {
    const raw = read(configPath);
    if (raw === null) return null;
    if (configPath.endsWith('.json') || configPath.endsWith('.jsonc')) {
      try {
        const parsed: unknown = JSON.parse(stripJsComments(raw));
        return isRecord(parsed) ? fromRecord(parsed) : null;
      } catch {
        return null;
      }
    }
    if (configPath.endsWith('.yml') || configPath.endsWith('.yaml')) {
      return parseMochaYaml(raw);
    }
    const obj = extractExportedConfigObject(stripJsComments(raw));
    if (obj === null) return null;
    const specExpr = obj.entries.get('spec');
    const specs =
      specExpr !== undefined
        ? (parseJsStrictStringArray(specExpr) ??
          (parseJsStringLiteral(specExpr) !== null ? [parseJsStringLiteral(specExpr)!] : []))
        : [];
    const excludes: string[] = [];
    for (const key of ['exclude', 'ignore']) {
      const exExpr = obj.entries.get(key);
      const parsed = exExpr !== undefined ? parseJsExclusionPatterns(exExpr) : null;
      if (parsed !== null) {
        for (const p of parsed) if (p.kind === 'string') excludes.push(p.value);
      }
    }
    const recursive = obj.entries.get('recursive')?.trim() === 'true';
    return specs.length > 0 || excludes.length > 0 || recursive
      ? { specs, excludes, recursive }
      : null;
  }

  const pkg = readJsonRecord(
    read,
    targetDir === '.' ? 'package.json' : `${targetDir}/package.json`,
  );
  if (pkg && isRecord(pkg['mocha'])) return fromRecord(pkg['mocha']);
  return null;
}

function readTsConfigLayout(
  targetDir: string,
  ctx: AccountCoverageContext,
): { readonly outDir: string; readonly rootDir: string | null } | null {
  let current: string | null = targetDir === '.' ? 'tsconfig.json' : `${targetDir}/tsconfig.json`;
  let outDir: string | null = null;
  let rootDir: string | null = null;
  const visited = new Set<string>();

  for (let hop = 0; hop < 4 && current && !visited.has(current); hop += 1) {
    visited.add(current);
    if (!ctx.pathSet.has(current)) break;
    const raw = ctx.read(current);
    if (raw === null) break;
    let obj: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(stripJsComments(raw).replace(/,\s*([}\]])/gu, '$1'));
      obj = isRecord(parsed) ? parsed : null;
    } catch {
      break;
    }
    if (!obj) break;
    const opts = isRecord(obj['compilerOptions']) ? obj['compilerOptions'] : null;
    if (opts) {
      if (outDir === null && typeof opts['outDir'] === 'string' && opts['outDir'].trim()) {
        outDir = opts['outDir']
          .trim()
          .replaceAll('\\', '/')
          .replace(/^\.\//u, '')
          .replace(/\/+$/u, '');
      }
      if (rootDir === null && typeof opts['rootDir'] === 'string' && opts['rootDir'].trim()) {
        rootDir = opts['rootDir']
          .trim()
          .replaceAll('\\', '/')
          .replace(/^\.\//u, '')
          .replace(/\/+$/u, '');
      }
    }
    const ext = typeof obj['extends'] === 'string' ? obj['extends'].trim() : null;
    if (!ext || !ext.startsWith('.')) break;
    const dir = posix.dirname(current);
    let next = posix.normalize(dir === '.' ? ext : `${dir}/${ext}`);
    if (!next.endsWith('.json') && ctx.pathSet.has(`${next}.json`)) next = `${next}.json`;
    current = next;
  }

  if (!outDir || outDir === '.' || outDir.startsWith('..') || outDir.startsWith('/')) return null;
  return { outDir, rootDir };
}

function compiledTsOutputPaths(
  targetDir: string,
  relPath: string,
  ctx: AccountCoverageContext,
): string[] {
  if (/\.d\.[cm]?ts$/u.test(relPath) || !/\.[cm]?tsx?$/u.test(relPath)) return [];
  const layout = readTsConfigLayout(targetDir, ctx);
  if (!layout) return [];
  const compiledExt = relPath
    .replace(/\.mts$/u, '.mjs')
    .replace(/\.cts$/u, '.cjs')
    .replace(/\.tsx?$/u, '.js');
  const candidates: string[] = [];
  if (layout.rootDir && layout.rootDir !== '.') {
    if (compiledExt.startsWith(`${layout.rootDir}/`)) {
      candidates.push(`${layout.outDir}/${compiledExt.slice(layout.rootDir.length + 1)}`);
    }
  } else if (layout.rootDir === '.') {
    candidates.push(`${layout.outDir}/${compiledExt}`);
  } else {
    candidates.push(`${layout.outDir}/${compiledExt}`);
    if (compiledExt.startsWith('src/')) {
      candidates.push(`${layout.outDir}/${compiledExt.slice(4)}`);
    }
  }
  return candidates;
}

function mochaCoversFile(
  args: readonly string[],
  targetDir: string,
  relPath: string,
  ctx: AccountCoverageContext,
): boolean {
  let configPath: string | null = null;
  let noConfig = false;
  const specs: string[] = [];
  const excludes: string[] = [];
  let recursive = false;
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (afterDoubleDash) {
      specs.push(token);
      continue;
    }
    if (token === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (token.startsWith('-')) {
      const [flag, inline] = splitFlag(token);
      if (flag === '--recursive') {
        recursive = true;
        continue;
      }
      if (flag === '--no-config') {
        noConfig = true;
        continue;
      }
      const nextVal = (): string | undefined => {
        if (inline !== undefined) return inline;
        const val = args[i + 1];
        if (val !== undefined) {
          i += 1;
          return val;
        }
        return undefined;
      };
      if (flag === '--config') {
        const val = nextVal();
        if (val) configPath = joinRelative(targetDir, val);
      } else if (flag === '--spec') {
        const val = nextVal();
        if (val) specs.push(val);
      } else if (flag === '--exclude' || flag === '--ignore') {
        const val = nextVal();
        if (val) excludes.push(val);
      } else if (inline === undefined && MOCHA_VALUE_FLAG.test(flag)) {
        if (args[i + 1] !== undefined) i += 1;
      }
      continue;
    }
    specs.push(token);
  }

  const resolvedConfig = noConfig
    ? null
    : (configPath ??
      MOCHA_CONFIG_NAMES.map((name) => (targetDir === '.' ? name : `${targetDir}/${name}`)).find(
        (candidate) => ctx.pathSet.has(candidate),
      ) ??
      null);
  const config = noConfig ? null : readMochaConfigRules(resolvedConfig, targetDir, ctx.read);

  const effectiveExcludes = excludes.length > 0 ? excludes : (config?.excludes ?? []);
  const effectiveSpecs = specs.length > 0 ? specs : (config?.specs ?? []);
  const effectiveRecursive = recursive || (config?.recursive ?? false);

  const candidates = [relPath, ...compiledTsOutputPaths(targetDir, relPath, ctx)];
  const activeCandidates =
    effectiveExcludes.length > 0
      ? candidates.filter(
          (candidate) => !excludeGlobListExcludesFile(effectiveExcludes, [candidate]),
        )
      : candidates;
  if (activeCandidates.length === 0) return false;
  if (effectiveSpecs.length > 0) {
    return effectiveSpecs.some((spec) =>
      activeCandidates.some((candidate) => mochaSpecMatches(spec, candidate, effectiveRecursive)),
    );
  }
  return true;
}

function readBunfigTestRoot(
  configPath: string,
  read: (path: string) => string | null,
): string | null {
  const text = read(configPath);
  if (text === null) return null;
  let inTest = false;
  for (const raw of text.split(/\r?\n/u)) {
    const trimmed = raw.replace(/#.*$/u, '').trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      inTest = trimmed === '[test]';
      continue;
    }
    if (!inTest) continue;
    const match = /^root\s*=\s*(['"])([^'"]+)\1$/u.exec(trimmed);
    if (match) return joinRelative(posix.dirname(configPath), match[2]!);
  }
  return null;
}

function bunTestCoversFile(
  args: readonly string[],
  targetDir: string,
  filePath: string,
  fileDir: string,
  relPath: string,
  ctx: AccountCoverageContext,
): boolean {
  let configPath: string | null = null;
  let cliCwd: string | null = null;
  let cliRoot: string | null = null;
  const positionals: string[] = [];
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (afterDoubleDash) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (token.startsWith('-')) {
      const [flag, inline] = splitFlag(token);
      const nextVal = (): string | undefined => {
        if (inline !== undefined) return inline;
        const val = args[i + 1];
        if (val !== undefined && !val.startsWith('-')) {
          i += 1;
          return val;
        }
        return undefined;
      };
      if (flag === '--config' || flag === '-c') {
        const val = nextVal();
        if (val) configPath = joinRelative(targetDir, val);
      } else if (flag === '--cwd') {
        const val = nextVal();
        if (val) cliCwd = joinRelative(targetDir, val);
      } else if (flag === '--root') {
        const val = nextVal();
        if (val) cliRoot = val;
      } else if (inline === undefined && BUN_TEST_VALUE_FLAG.test(flag)) {
        if (args[i + 1] !== undefined && !args[i + 1]!.startsWith('-')) i += 1;
      }
      continue;
    }
    positionals.push(token);
  }

  const effectiveCwd = cliCwd ?? targetDir;
  const defaultCfg = effectiveCwd === '.' ? 'bunfig.toml' : `${effectiveCwd}/bunfig.toml`;
  const resolvedCfg = configPath ?? (ctx.pathSet.has(defaultCfg) ? defaultCfg : null);
  const configRoot = resolvedCfg !== null ? readBunfigTestRoot(resolvedCfg, ctx.read) : null;
  const effectiveRoot =
    cliRoot !== null
      ? (joinRelative(effectiveCwd, cliRoot) ?? effectiveCwd)
      : (configRoot ?? effectiveCwd);

  if (!isWithin(fileDir, effectiveRoot)) return false;

  const relFromRoot =
    effectiveRoot === '.'
      ? filePath
      : filePath.startsWith(`${effectiveRoot}/`)
        ? filePath.slice(effectiveRoot.length + 1)
        : relPath;

  if (positionals.length > 0) {
    return positionals.some(
      (pat) =>
        vitestOrBunPositionalMatches(pat, relFromRoot) ||
        vitestOrBunPositionalMatches(pat, relPath),
    );
  }
  return true;
}

function playwrightCliPositionals(args: readonly string[]): readonly string[] {
  const positionals: string[] = [];
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (afterDoubleDash) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (token.startsWith('-')) {
      const [flag, inline] = splitFlag(token);
      if (inline === undefined && PLAYWRIGHT_VALUE_FLAG.test(flag)) {
        if (args[i + 1] !== undefined && !args[i + 1]!.startsWith('-')) i += 1;
      }
      continue;
    }
    positionals.push(token);
  }
  return positionals;
}

function singleJsRunnerCoversFile(
  resolved: ResolvedJsRunner,
  targetDir: string,
  filePath: string,
  fileDir: string,
  relPath: string,
  ctx: AccountCoverageContext,
): boolean {
  if (resolved.runner === 'node') {
    const positionals = nodePositionalTestArgs(resolved.args);
    if (positionals.length > 0) {
      const candidates = [relPath, ...compiledTsOutputPaths(targetDir, relPath, ctx)];
      return positionals.some((pat) =>
        candidates.some((candidate) => pathPatternMatches(pat, candidate)),
      );
    }
    return isNodeTestFile(relPath);
  }

  if (resolved.runner === 'playwright') {
    const positionals = playwrightCliPositionals(resolved.args);
    if (positionals.length > 0) {
      if (!positionals.some((pat) => vitestOrBunPositionalMatches(pat, relPath))) return false;
    }
    const explicitCfg = configArgFrom(resolved.args);
    const configPath =
      explicitCfg !== null
        ? joinRelative(targetDir, explicitCfg)
        : (PLAYWRIGHT_CONFIG_NAMES.map((name) =>
            targetDir === '.' ? name : `${targetDir}/${name}`,
          ).find((candidate) => ctx.pathSet.has(candidate)) ?? null);
    if (configPath !== null) {
      const rules = readPlaywrightConfigRules(configPath, ctx.read);
      if (rules !== null) {
        if (rules.testDirs !== null && !rules.testDirs.some((td) => isWithin(fileDir, td))) {
          return false;
        }
        const relFromTestDir =
          rules.testDirs?.find((td) => isWithin(fileDir, td)) !== undefined
            ? (() => {
                const matched = rules.testDirs!.find((td) => isWithin(fileDir, td))!;
                return matched === '.' ? filePath : filePath.slice(matched.length + 1);
              })()
            : relPath;
        const candidates = [relFromTestDir, relPath];
        if (
          rules.testIgnore !== null &&
          rules.testIgnore.some((pat) => playwrightPatternMatches(pat, candidates))
        ) {
          return false;
        }
        if (
          rules.testMatch !== null &&
          rules.testMatch.length > 0 &&
          !rules.testMatch.some((pat) => playwrightPatternMatches(pat, candidates))
        ) {
          return false;
        }
      }
    }
    return true;
  }

  if (resolved.runner === 'jest') {
    return jestCoversFile(resolved.args, targetDir, filePath, fileDir, relPath, ctx);
  }

  if (resolved.runner === 'vitest') {
    return vitestCoversFile(resolved.args, targetDir, filePath, fileDir, relPath, ctx);
  }

  if (resolved.runner === 'mocha') {
    return mochaCoversFile(resolved.args, targetDir, relPath, ctx);
  }

  if (resolved.runner === 'bun') {
    return bunTestCoversFile(resolved.args, targetDir, filePath, fileDir, relPath, ctx);
  }

  return true;
}

/** Whether a planned JavaScript command genuinely covers `filePath`. */
export function jsCommandCoversFile(
  command: PresetCommand,
  filePath: string,
  ctx: AccountCoverageContext,
): boolean {
  const targetDir = jsCommandTargetDir(command, ctx);
  const fileDir = posix.dirname(filePath);
  if (!isWithin(fileDir, targetDir)) return false;

  const relPath = targetDir === '.' ? filePath : filePath.slice(targetDir.length + 1);
  const runners = resolveJsRunners(command, targetDir, ctx.read);

  // Standard JavaScript runners ignore hidden dot-directories (such as `.github/`) unless
  // explicitly targeted by path or configuration arguments.
  const dotMatch = DOT_DIR_SEGMENT.exec(relPath);
  if (dotMatch) {
    const dotSegment = dotMatch[1]!;
    const allArgs = runners ? runners.flatMap((r) => r.args) : (command.args ?? []);
    const explicitDot = allArgs.some((arg) => arg.includes(dotSegment));
    if (!explicitDot) return false;
  }

  if (runners === null) return true;
  return runners.some((runner) =>
    singleJsRunnerCoversFile(runner, targetDir, filePath, fileDir, relPath, ctx),
  );
}

export function phpCommandConfigPath(
  command: PresetCommand,
  ctx: AccountCoverageContext,
): string | null {
  const cwd = command.cwd ?? '.';
  const args = command.args ?? [];
  for (let i = 0; i < args.length; i += 1) {
    const [flag, inline] = splitFlag(args[i]!);
    if (flag === '--configuration' || flag === '-c') {
      const val = inline ?? args[i + 1];
      if (val) return joinRelative(cwd, val);
    }
  }
  for (const name of PHPUNIT_CONFIG_NAMES) {
    const candidate = cwd === '.' ? name : `${cwd}/${name}`;
    if (ctx.pathSet.has(candidate)) return candidate;
  }
  return null;
}

function hasExplicitPhpUnitTestSuite(args: readonly string[]): boolean {
  return args.some((arg) => arg === '--testsuite' || arg.startsWith('--testsuite='));
}

export function parsePhpUnitConfig(
  configPath: string,
  read: (path: string) => string | null,
): PhpUnitConfigInfo | null {
  const raw = read(configPath);
  if (raw === null) return null;
  const xml = raw.replace(/<!--[\s\S]*?-->/gu, '');
  const configDir = posix.dirname(configPath);

  const phpunitAttrs = /<phpunit(?=[\s/>])([^>]*)>/iu.exec(xml)?.[1] ?? '';
  const defaultTestSuiteRaw =
    /\bdefaultTestSuite\s*=\s*(["'])(.*?)\1/iu.exec(phpunitAttrs)?.[2]?.trim() ?? '';
  const defaultSuiteNames = defaultTestSuiteRaw
    ? defaultTestSuiteRaw
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean)
    : [];

  const namedSuites: { readonly name: string; readonly suite: PhpUnitSuite }[] = [];
  for (const suiteMatch of xml.matchAll(/<testsuite(?=[\s/>])([^>]*)>([\s\S]*?)<\/testsuite>/giu)) {
    const attrs = suiteMatch[1]!;
    const suiteName = /\bname\s*=\s*(["'])(.*?)\1/iu.exec(attrs)?.[2]?.trim() ?? '';
    const body = suiteMatch[2]!;
    const directories: PhpUnitDirectory[] = [];
    const files: string[] = [];
    const excludes: string[] = [];
    for (const dirMatch of body.matchAll(/<directory\b([^>]*)>([^<]+)<\/directory>/giu)) {
      const path = joinRelative(configDir, dirMatch[2]!.trim());
      if (path === null) continue;
      const attributes = dirMatch[1]!;
      const prefix = /\bprefix\s*=\s*(["'])(.*?)\1/u.exec(attributes)?.[2] ?? '';
      const suffix = /\bsuffix\s*=\s*(["'])(.*?)\1/u.exec(attributes)?.[2] ?? '';
      directories.push({ path, prefix, suffix });
    }
    for (const fileMatch of body.matchAll(/<file\b[^>]*>([^<]+)<\/file>/giu)) {
      const resolved = joinRelative(configDir, fileMatch[1]!.trim());
      if (resolved !== null && !files.includes(resolved)) files.push(resolved);
    }
    for (const exMatch of body.matchAll(/<exclude\b[^>]*>([^<]+)<\/exclude>/giu)) {
      const resolved = joinRelative(configDir, exMatch[1]!.trim());
      if (resolved !== null && !excludes.includes(resolved)) excludes.push(resolved);
    }
    if (directories.length > 0 || files.length > 0) {
      namedSuites.push({ name: suiteName, suite: { directories, files, excludes } });
    }
  }

  const suites = namedSuites.map((entry) => entry.suite);
  const selected =
    defaultSuiteNames.length > 0
      ? namedSuites
          .filter((entry) => defaultSuiteNames.includes(entry.name))
          .map((entry) => entry.suite)
      : null;
  const narrowsSuites = selected !== null && suites.length > 0 && selected.length < suites.length;

  const excludedGroups: string[] = [];
  for (const groupsMatch of xml.matchAll(/<groups\b[^>]*>([\s\S]*?)<\/groups>/giu)) {
    for (const exMatch of groupsMatch[1]!.matchAll(/<exclude\b[^>]*>([\s\S]*?)<\/exclude>/giu)) {
      for (const groupMatch of exMatch[1]!.matchAll(/<group\b[^>]*>([^<]+)<\/group>/giu)) {
        const name = groupMatch[1]!.trim();
        if (name && !BENCHMARK_GROUP.test(name) && !excludedGroups.includes(name)) {
          excludedGroups.push(name);
        }
      }
    }
  }

  return {
    configPath,
    suites,
    excludedGroups,
    defaultTestSuite: narrowsSuites ? defaultTestSuiteRaw : null,
    defaultSuites: narrowsSuites ? selected : null,
  };
}

function phpPatternMatchesDir(pattern: string, fileDir: string): boolean {
  if (!/[*?]/u.test(pattern)) return isWithin(fileDir, pattern);
  const regex = new RegExp(
    `^${pattern
      .replace(/[\\^$+()[\]{}|.]/gu, '\\$&')
      .replace(/\*\*/gu, '\0')
      .replace(/\*/gu, '[^/]*')
      .replace(/\?/gu, '[^/]')
      .replaceAll('\0', '.*')}(?:/|$)`,
    'u',
  );
  return regex.test(fileDir);
}

/** Whether a planned PHP command genuinely covers `filePath`. */
export function phpCommandCoversFile(
  command: PresetCommand,
  filePath: string,
  ctx: AccountCoverageContext,
): boolean {
  const cwd = command.cwd ?? '.';
  const fileDir = posix.dirname(filePath);
  if (!isWithin(fileDir, cwd)) return false;

  const configPath = phpCommandConfigPath(command, ctx);
  const config = configPath !== null ? ctx.phpUnitConfig(configPath) : null;
  const args = command.args ?? [];
  const activeSuites =
    config === null
      ? null
      : config.defaultSuites !== null && !hasExplicitPhpUnitTestSuite(args)
        ? config.defaultSuites
        : config.suites;
  if (
    config !== null &&
    activeSuites !== null &&
    (activeSuites.length > 0 || config.defaultSuites !== null)
  ) {
    const name = posix.basename(filePath);
    return activeSuites.some(({ directories, files, excludes }) => {
      const included =
        files.includes(filePath) ||
        directories.some(
          ({ path, prefix, suffix }) =>
            name.startsWith(prefix) && name.endsWith(suffix) && phpPatternMatchesDir(path, fileDir),
        );
      return (
        included && !excludes.some((ex) => ex === filePath || phpPatternMatchesDir(ex, fileDir))
      );
    });
  }

  const lastArg = args.at(-1);
  if (
    lastArg &&
    !lastArg.startsWith('-') &&
    args.length > 1 &&
    args.at(-2) !== '--log-junit' &&
    args.at(-2) !== '--configuration'
  ) {
    const explicitDir = joinRelative(cwd, lastArg);
    if (explicitDir !== null) return isWithin(fileDir, explicitDir);
  }

  const owner = nearestMarkerFolder(fileDir, ctx.composerDirs);
  return owner === null || owner === cwd;
}

function jsProjectOwnsFile(
  projectFolder: string,
  filePath: string,
  ctx: AccountCoverageContext,
): boolean {
  const fileDir = posix.dirname(filePath);
  if (!isWithin(fileDir, projectFolder)) return false;
  if (filePath.startsWith('.github/') && !projectFolder.startsWith('.github/')) return false;
  const owner = nearestMarkerFolder(fileDir, ctx.pkgJsonDirs);
  if (owner === null || owner === projectFolder) return true;
  return ctx.jsWorkspaces(projectFolder).members.has(owner);
}

/** Whether an existing `notRun` entry genuinely accounts for `filePath`. */
export function notRunCoversFile(
  entry: AccountNotRun,
  filePath: string,
  technology: string,
  ctx: AccountCoverageContext,
): boolean {
  if (entry.technology !== technology) return false;
  const fileDir = posix.dirname(filePath);
  if (!isWithin(fileDir, entry.folder)) return false;
  if (PARTIAL_NOT_RUN_REASON.test(entry.reason)) return false;

  const srcSet = SCOPED_SRC_SET_REASON.exec(entry.reason)?.[1];
  if (srcSet !== undefined) {
    const target = entry.folder === '.' ? srcSet : posix.join(entry.folder, srcSet);
    return isWithin(fileDir, target);
  }

  if (technology === 'Go' && entry.folder === '.' && posix.basename(entry.file) !== 'go.work') {
    const owner = nearestMarkerFolder(fileDir, ctx.goModDirs);
    return owner === null || owner === '.';
  }
  if (technology === 'JavaScript') {
    return jsProjectOwnsFile(entry.folder, filePath, ctx);
  }
  if (technology === 'PHP') {
    const owner = nearestMarkerFolder(fileDir, ctx.composerDirs);
    return owner === null || owner === entry.folder;
  }
  return true;
}

/** Whether a preset refused during setup already accounts for `filePath` (preventing duplicates). */
export function refusedPresetCoversFile(
  refused: RefusedPreset,
  filePath: string,
  technology: string,
  ctx: AccountCoverageContext,
): boolean {
  if (refused.technology !== technology) return false;
  const fileDir = posix.dirname(filePath);
  if (!isWithin(fileDir, refused.folder)) return false;
  if (technology === 'JavaScript') {
    if (filePath.startsWith('.github/') && !refused.folder.startsWith('.github/')) return false;
    const hasManifest = ctx.pkgJsonDirs.has(refused.folder);
    if (hasManifest) return jsProjectOwnsFile(refused.folder, filePath, ctx);
    // Root lockfile refusal (e.g. `bun.lock` with nested `electron/package.json`): cover only the
    // nested package named in the refusal reason so unrelated packages still get accounted for.
    const mentioned = /([A-Za-z0-9_./-]+)\/package\.json\b/u.exec(refused.reason)?.[1];
    if (mentioned) {
      const target = joinRelative(refused.folder, mentioned);
      if (target !== null) return isWithin(fileDir, target);
    }
    return false;
  }
  if (technology === 'PHP') {
    const owner = nearestMarkerFolder(fileDir, ctx.composerDirs);
    return owner === null || owner === refused.folder;
  }
  return true;
}

/** Finds excluded non-benchmark PHPUnit groups and active `defaultTestSuite` filters declared by planned PHP commands. */
export function findExcludedPhpUnitGroups(
  observed: readonly ObservedPreset[],
  ctx: AccountCoverageContext,
): readonly AccountNotRun[] {
  const out: AccountNotRun[] = [];
  const seenGroups = new Set<string>();
  const seenDefaultSuites = new Set<string>();
  for (const obs of observed) {
    if (obs.technology !== 'PHP') continue;
    for (const command of obs.commands) {
      const configPath = phpCommandConfigPath(command, ctx);
      if (configPath === null) continue;
      const info = ctx.phpUnitConfig(configPath);
      if (info === null) continue;
      const configName = posix.basename(configPath);
      if (
        info.defaultTestSuite !== null &&
        !hasExplicitPhpUnitTestSuite(command.args ?? []) &&
        !seenDefaultSuites.has(configPath)
      ) {
        seenDefaultSuites.add(configPath);
        out.push({
          technology: 'PHP',
          ...filteredTestsNotRun(
            command.cwd ?? '.',
            configPath,
            `defaultTestSuite "${info.defaultTestSuite}" in ${configName}`,
          ),
        });
      }
      if (info.excludedGroups.length === 0 || seenGroups.has(configPath)) continue;
      seenGroups.add(configPath);
      const groups = info.excludedGroups;
      out.push({
        technology: 'PHP',
        folder: command.cwd ?? '.',
        file: configPath,
        reason:
          groups.length === 1
            ? `excludes PHPUnit test group "${groups[0]}" in ${configName}`
            : `excludes PHPUnit test groups in ${configName}: ${groups.join(', ')}`,
      });
    }
  }
  return out;
}

export interface XcodeGenSuite {
  readonly entry: AccountNotRun;
  readonly sourceFolders: readonly string[];
}

/** Finds XcodeGen `project.yml` manifests defining Xcode unit/UI test targets. */
export function findXcodeGenSuites(
  paths: readonly string[],
  read: (path: string) => string | null,
  ignored: RegExp,
  isDataPath: (path: string) => boolean,
): readonly XcodeGenSuite[] {
  const suites: XcodeGenSuite[] = [];
  for (const path of paths) {
    if (ignored.test(path) || isDataPath(path) || !/(?:^|\/)project\.yml$/u.test(path)) continue;
    const text = read(path);
    if (text === null || !XCODEGEN_TEST_TARGET.test(text)) continue;
    const dir = posix.dirname(path);
    const sourceFolders: string[] = [];
    for (const match of text.matchAll(
      /(?:^|\n)[ \t]*(?:-\s*)?(?:path:\s*)?['"]?(\.\.?\/[A-Za-z0-9_./-]+(?:Tests?|UITests?))['"]?(?:\s|$|#)/gu,
    )) {
      const resolved = joinRelative(dir, match[1]!);
      if (resolved !== null && !sourceFolders.includes(resolved)) sourceFolders.push(resolved);
    }
    suites.push({
      entry: {
        technology: 'Swift',
        folder: dir,
        file: path,
        reason:
          'has XcodeGen test targets that swift test does not run (Xcode projects need xcodebuild on macOS)',
      },
      sourceFolders,
    });
  }
  return suites;
}

const TEST_FOLDER_PKG = /(?:^|\/)tests?\/.+\/package\.json$/iu;
const NESTED_PKG_EXCLUDED =
  /(?:^|\/)(?:\.git|\.github|\.?venv|node_modules|vendor|_vendored|third_party|testdata|fixtures|examples?|samples?|docs|templates|__snapshots__|__fixtures__|__mocks__|bin|obj|target|build|dist|out)\//iu;

/**
 * Finds `package.json` files inside `tests?/` with a real test script that presets skip because
 * `passedOver` ignores markers inside `tests?/`.
 */
export function findNestedTestFolderPackages(
  paths: readonly string[],
  read: (path: string) => string | null,
  isCovered: (path: string, technology: string) => boolean,
): readonly { readonly entry: AccountNotRun; readonly dir: string }[] {
  const found: { readonly entry: AccountNotRun; readonly dir: string }[] = [];
  for (const path of paths) {
    if (!TEST_FOLDER_PKG.test(path) || NESTED_PKG_EXCLUDED.test(path)) continue;
    if (isCovered(path, 'JavaScript')) continue;
    const manifest = readJsonRecord(read, path);
    const scripts = manifest && isRecord(manifest['scripts']) ? manifest['scripts'] : null;
    const testScript = typeof scripts?.['test'] === 'string' ? scripts['test'].trim() : '';
    if (!testScript || JS_STUB_TEST_SCRIPT.test(testScript)) continue;
    const dir = posix.dirname(path);
    const hasTestFile = paths.some(
      (candidate) =>
        candidate.startsWith(`${dir}/`) &&
        !NESTED_PKG_EXCLUDED.test(candidate) &&
        JS_ANY_TEST_FILE.test(candidate),
    );
    if (!JS_TEST_RUNNER_MENTION.test(testScript) && !hasTestFile) continue;
    found.push({
      dir,
      entry: {
        technology: 'JavaScript',
        folder: dir,
        file: path,
        reason: 'has a JavaScript test script inside a test folder that no configured command runs',
      },
    });
  }
  return found;
}
