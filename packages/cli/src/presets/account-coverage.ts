// Command-to-file coverage checks and unconfigured suite inspectors for the unified repository
// test account (`account.ts`). Decides whether a configured command, `notRun` entry, or refused
// preset genuinely covers a candidate test file, and inspects PHPUnit configs, XcodeGen manifests,
// and nested `package.json` files inside `tests?/` folders.
import { posix } from 'node:path';
import { commandWords } from '../commands/command-line.ts';
import type { PresetCommand } from './types.ts';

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

export interface PhpUnitConfigInfo {
  readonly configPath: string;
  readonly directories: readonly string[];
  readonly files: readonly string[];
  readonly excludes: readonly string[];
  readonly excludedGroups: readonly string[];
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

const JS_TEST_RUNNER_MENTION =
  /\b(?:mocha|jest|vitest|playwright|cypress|ava|tap|jasmine|karma|qunit|uvu|wtr|web-test-runner|bun\s+test|node\b[^\n]*--test)\b/iu;
const JS_STUB_TEST_SCRIPT = /^\s*(?:echo\b.*(?:no test|not?\s+specified)|exit\s+0|true|:)\s*$/iu;
const JS_ANY_TEST_FILE = /(?:(?:\.(?:spec|test)|(?:Test|Tests|Spec))\.[cm]?[jt]sx?)$/u;
const XCODEGEN_TEST_TARGET =
  /(?:^|\n)[ \t]*type:\s*['"]?bundle\.(?:unit-test|ui-testing)['"]?(?:\s|$|#)/u;

// Partial `notRun` entries describe one side script, option, lockfile, doc test, or excluded group
// and never account for arbitrary uncovered test files elsewhere in the same folder tree.
const PARTIAL_NOT_RUN_REASON =
  /^(?:is a competing (?:member )?lockfile|skips check steps?|declares dependsOn\b|has a separate (?:local )?"|runs .* in its separate "|runs .* in ".*", which Temrax has no preset for yet|runs .* before ".*" in "|runs separate browser or end-to-end Vitest projects|has Vitest projects \(|declares .* (?:for separate browser tests|but no test script|which Temrax has no preset)|has doc tests,|has tests that wait for features|has a task of its own for Cucumber|excludes PHPUnit test groups?|requires build tag "|is switched off by the tag ")/u;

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
  /^-(?:r|t)$|^--(?:reporter|reporter-outfile|timeout|rerun-each|preload|env-file|cwd|root|test-name-pattern|bail|concurrency|max-concurrency|coverage-dir|coverage-reporter)$/u;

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

function expandBraces(pattern: string): readonly string[] {
  const match = /\{([^{}]+)\}/u.exec(pattern);
  if (!match) return [pattern];
  const prefix = pattern.slice(0, match.index);
  const suffix = pattern.slice(match.index + match[0].length);
  const parts = match[1]!.split(',');
  const out: string[] = [];
  for (const part of parts) {
    for (const tail of expandBraces(prefix + part + suffix)) out.push(tail);
  }
  return out;
}

function globSegmentToRegex(raw: string): RegExp {
  let body = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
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
  return new RegExp(`^${body}$`, 'u');
}

function globMatchesAny(candidate: string, patterns: readonly string[]): boolean {
  for (const raw of patterns) {
    const clean = raw.replaceAll('\\', '/').replace(/^\.\/|\/+$/gu, '');
    if (!clean || clean === '.') {
      if (candidate === '.') return true;
      continue;
    }
    for (const expanded of expandBraces(clean)) {
      if (globSegmentToRegex(expanded).test(candidate)) return true;
    }
  }
  return false;
}

function pathPatternMatches(pattern: string, relPath: string): boolean {
  const clean = pattern.replaceAll('\\', '/').replace(/^\.\/|\/+$/gu, '');
  if (!clean || clean === '.') return true;
  if (clean.startsWith('/') || clean.startsWith('..')) return false;
  if (!/[*?{]/u.test(clean)) return relPath === clean || relPath.startsWith(`${clean}/`);
  for (const expanded of expandBraces(clean)) {
    const regex = globSegmentToRegex(expanded);
    if (regex.test(relPath)) return true;
    for (let slash = relPath.indexOf('/'); slash !== -1; slash = relPath.indexOf('/', slash + 1)) {
      if (regex.test(relPath.slice(0, slash))) return true;
    }
  }
  return false;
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
    if ((tool === 'npx' || tool === 'vitest') && flag === '--root') {
      const val = inline ?? args[i + 1];
      if (val) return joinRelative(base, val) ?? base;
    }
  }
  return base;
}

interface ResolvedJsRunner {
  readonly runner: 'node' | 'playwright' | 'jest' | 'vitest' | 'bun' | 'mocha' | 'other';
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
): ResolvedJsRunner | null {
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
      if (nested !== null) found.push(nested);
    }
  }
  if (found.length === 1) return found[0]!;
  if (found.length > 1) {
    return { runner: 'other', args: found.flatMap((item) => item.args) };
  }
  return null;
}

function resolveJsRunner(
  command: PresetCommand,
  targetDir: string,
  read: (path: string) => string | null,
): ResolvedJsRunner | null {
  const args = command.args ?? [];
  const direct = classifyRunnerWords([command.tool, ...args]);
  if (direct !== null) return direct;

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
    const rhs = match[1]!.trim();
    const literal = /^(['"])([^'"]+)\1/u.exec(rhs);
    if (!literal) return null;
    const resolved = joinRelative(configDir, literal[2]!);
    if (resolved === null) return null;
    if (!dirs.includes(resolved)) dirs.push(resolved);
  }
  return dirs.length > 0 ? dirs : null;
}

interface JestLiteralRules {
  readonly rootDir: string;
  readonly roots: readonly string[] | null;
  readonly testRegex: readonly string[] | null;
  readonly testMatch: readonly string[] | null;
  readonly testPathIgnorePatterns: readonly string[] | null;
}

function stringListOrNull(value: unknown): readonly string[] | null {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    return value as string[];
  }
  return null;
}

function parseJsStringArrayLiteral(source: string, key: string): readonly string[] | null {
  const match = new RegExp(`\\b${key}\\s*:\\s*\\[([^\\]]*)\\]`, 'u').exec(source);
  if (!match) return null;
  const inner = match[1]!.trim();
  if (!inner) return [];
  const items: string[] = [];
  const parts = inner
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const part of parts) {
    const lit = /^(['"])((?:\\.|[^\\])*)\1$/u.exec(part);
    if (!lit) return null;
    items.push(lit[2]!.replace(/\\\\/gu, '\\'));
  }
  return items;
}

function parseJsStringOrRegexLiteral(source: string, key: string): readonly string[] | null {
  const arr = parseJsStringArrayLiteral(source, key);
  if (arr !== null) return arr;
  const str = new RegExp(`\\b${key}\\s*:\\s*(['"])((?:\\\\.|[^\\\\])*)\\1`, 'u').exec(source);
  if (str) return [str[2]!.replace(/\\\\/gu, '\\')];
  const reg = new RegExp(`\\b${key}\\s*:\\s*/([^/\\n]+)/[a-z]*`, 'u').exec(source);
  if (reg) return [reg[1]!];
  return null;
}

function readJestRules(
  configPath: string | null,
  targetDir: string,
  read: (path: string) => string | null,
): JestLiteralRules | null {
  const resolveObj = (obj: Record<string, unknown>, baseDir: string): JestLiteralRules | null => {
    if ('projects' in obj) return null;
    const rawRoot = typeof obj['rootDir'] === 'string' ? obj['rootDir'] : '.';
    const rootDir = joinRelative(baseDir, rawRoot) ?? baseDir;
    const roots = Array.isArray(obj['roots']) ? stringListOrNull(obj['roots']) : null;
    const testRegex = stringListOrNull(obj['testRegex']);
    const testMatch = Array.isArray(obj['testMatch']) ? stringListOrNull(obj['testMatch']) : null;
    const testPathIgnorePatterns = Array.isArray(obj['testPathIgnorePatterns'])
      ? stringListOrNull(obj['testPathIgnorePatterns'])
      : null;
    if (!roots && !testRegex && !testMatch && !testPathIgnorePatterns) return null;
    return { rootDir, roots, testRegex, testMatch, testPathIgnorePatterns };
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
    if (/\bprojects\s*:/u.test(stripped)) return null;
    const rootMatch = /\brootDir\s*:\s*(['"])([^'"]+)\1/u.exec(stripped);
    const rootDir = rootMatch ? (joinRelative(baseDir, rootMatch[2]!) ?? baseDir) : baseDir;
    const roots = parseJsStringArrayLiteral(stripped, 'roots');
    const testRegex = parseJsStringOrRegexLiteral(stripped, 'testRegex');
    const testMatch = parseJsStringArrayLiteral(stripped, 'testMatch');
    const testPathIgnorePatterns = parseJsStringArrayLiteral(stripped, 'testPathIgnorePatterns');
    if (!roots && !testRegex && !testMatch && !testPathIgnorePatterns) return null;
    return { rootDir, roots, testRegex, testMatch, testPathIgnorePatterns };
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

function jestRulesMatchFile(rules: JestLiteralRules, filePath: string): boolean {
  const fileDir = posix.dirname(filePath);
  const relFromRoot =
    rules.rootDir === '.'
      ? filePath
      : filePath.startsWith(`${rules.rootDir}/`)
        ? filePath.slice(rules.rootDir.length + 1)
        : filePath;

  if (rules.roots !== null && rules.roots.length > 0) {
    const inRoot = rules.roots.some((entry) => {
      const expanded = expandJestRootDir(entry, rules.rootDir);
      const normalized = joinRelative('.', expanded);
      return normalized !== null && isWithin(fileDir, normalized);
    });
    if (!inRoot) return false;
  }

  if (rules.testPathIgnorePatterns !== null && rules.testPathIgnorePatterns.length > 0) {
    for (const raw of rules.testPathIgnorePatterns) {
      const expanded = expandJestRootDir(raw, rules.rootDir);
      try {
        const re = new RegExp(expanded, 'u');
        if (re.test(`/${filePath}`) || re.test(filePath) || re.test(`/${relFromRoot}`)) {
          return false;
        }
      } catch {
        // Ignore unparseable pattern rather than misclassifying.
      }
    }
  }

  if (rules.testRegex !== null && rules.testRegex.length > 0) {
    const compiled: RegExp[] = [];
    for (const raw of rules.testRegex) {
      try {
        compiled.push(new RegExp(raw, 'u'));
      } catch {
        return true;
      }
    }
    if (!compiled.some((re) => re.test(`/${filePath}`) || re.test(`/${relFromRoot}`))) {
      return false;
    }
  }

  if (rules.testMatch !== null && rules.testMatch.length > 0) {
    const matched = rules.testMatch.some((raw) => {
      const expanded = expandJestRootDir(raw, rules.rootDir).replace(/^\//u, '');
      return pathPatternMatches(expanded, filePath) || pathPatternMatches(expanded, relFromRoot);
    });
    if (!matched) return false;
  }

  return true;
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
  if (/[*?{]/u.test(clean)) {
    return expandBraces(clean).some((expanded) => globSegmentToRegex(expanded).test(relPath));
  }
  if (relPath === clean) return true;
  if (!relPath.startsWith(`${clean}/`)) return false;
  return recursive || posix.dirname(relPath) === clean;
}

function jestCliCoversFile(args: readonly string[], filePath: string, relPath: string): boolean {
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
      if (flag === '--testPathPattern' || flag === '--testPathPatterns') {
        const val = nextVal();
        if (val) testPathPatterns.push(val);
      } else if (flag === '--testRegex') {
        const val = nextVal();
        if (val) testRegexes.push(val);
      } else if (flag === '--testMatch') {
        const val = nextVal();
        if (val) testMatches.push(val);
      } else if (flag === '--testPathIgnorePatterns') {
        const val = nextVal();
        if (val) ignorePatterns.push(val);
      } else if (inline === undefined && JEST_VALUE_FLAG.test(flag)) {
        if (args[i + 1] !== undefined && !args[i + 1]!.startsWith('-')) i += 1;
      }
      continue;
    }
    positionals.push(token);
  }

  for (const raw of ignorePatterns) {
    const re = compileSafeRegex(raw);
    if (re && (re.test(`/${filePath}`) || re.test(relPath))) return false;
  }

  if (positionals.length > 0) {
    if (runTestsByPath) {
      if (!positionals.some((p) => pathPatternMatches(p, relPath))) return false;
    } else {
      const matched = positionals.some((p) => {
        if (pathPatternMatches(p, relPath)) return true;
        const re = compileSafeRegex(p);
        return re !== null && (re.test(`/${filePath}`) || re.test(relPath));
      });
      if (!matched) return false;
    }
  }

  if (testPathPatterns.length > 0) {
    const compiled = testPathPatterns.map(compileSafeRegex);
    if (
      compiled.every((re) => re !== null) &&
      !compiled.some((re) => re!.test(`/${filePath}`) || re!.test(relPath))
    ) {
      return false;
    }
  }

  if (testRegexes.length > 0) {
    const compiled = testRegexes.map(compileSafeRegex);
    if (
      compiled.every((re) => re !== null) &&
      !compiled.some((re) => re!.test(`/${filePath}`) || re!.test(relPath))
    ) {
      return false;
    }
  }

  if (testMatches.length > 0) {
    if (!testMatches.some((pat) => pathPatternMatches(pat, relPath))) return false;
  }

  return true;
}

function vitestCliCoversFile(
  args: readonly string[],
  targetDir: string,
  fileDir: string,
  relPath: string,
): boolean {
  const positionals: string[] = [];
  const excludes: string[] = [];
  let dirFilter: string | null = null;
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
      if (flag === '--dir') {
        const val = nextVal();
        if (val) dirFilter = joinRelative(targetDir, val);
      } else if (flag === '--exclude') {
        const val = nextVal();
        if (val) excludes.push(val);
      } else if (inline === undefined && VITEST_VALUE_FLAG.test(flag)) {
        if (args[i + 1] !== undefined && !args[i + 1]!.startsWith('-')) i += 1;
      }
      continue;
    }
    positionals.push(token);
  }

  if (dirFilter !== null && !isWithin(fileDir, dirFilter)) return false;
  if (excludes.some((pat) => pathPatternMatches(pat, relPath))) return false;
  if (positionals.length > 0) {
    return positionals.some((pat) => vitestOrBunPositionalMatches(pat, relPath));
  }
  return true;
}

function mochaCliCoversFile(args: readonly string[], relPath: string): boolean {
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
      const nextVal = (): string | undefined => {
        if (inline !== undefined) return inline;
        const val = args[i + 1];
        if (val !== undefined) {
          i += 1;
          return val;
        }
        return undefined;
      };
      if (flag === '--spec') {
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

  if (excludes.some((pat) => pathPatternMatches(pat, relPath))) return false;
  if (specs.length > 0) {
    return specs.some((spec) => mochaSpecMatches(spec, relPath, recursive));
  }
  return true;
}

function bunTestCliCoversFile(args: readonly string[], relPath: string): boolean {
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
      if (inline === undefined && BUN_TEST_VALUE_FLAG.test(flag)) {
        if (args[i + 1] !== undefined && !args[i + 1]!.startsWith('-')) i += 1;
      }
      continue;
    }
    positionals.push(token);
  }
  if (positionals.length > 0) {
    return positionals.some((pat) => vitestOrBunPositionalMatches(pat, relPath));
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
  const resolved = resolveJsRunner(command, targetDir, ctx.read);

  // Standard JavaScript runners ignore hidden dot-directories (such as `.github/`) unless
  // explicitly targeted by path or configuration arguments.
  const dotMatch = DOT_DIR_SEGMENT.exec(relPath);
  if (dotMatch) {
    const dotSegment = dotMatch[1]!;
    const explicitDot = (resolved?.args ?? command.args ?? []).some((arg) =>
      arg.includes(dotSegment),
    );
    if (!explicitDot) return false;
  }

  if (resolved === null) return true;

  if (resolved.runner === 'node') {
    const positionals = nodePositionalTestArgs(resolved.args);
    if (positionals.length > 0) {
      return positionals.some((pat) => pathPatternMatches(pat, relPath));
    }
    return true;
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
      const testDirs = readPlaywrightTestDirs(configPath, ctx.read);
      if (testDirs !== null) {
        return testDirs.some((td) => isWithin(fileDir, td));
      }
    }
    return true;
  }

  if (resolved.runner === 'jest') {
    if (!jestCliCoversFile(resolved.args, filePath, relPath)) return false;
    const explicitCfg = configArgFrom(resolved.args);
    const configPath =
      explicitCfg !== null
        ? joinRelative(targetDir, explicitCfg)
        : (JEST_CONFIG_NAMES.map((name) =>
            targetDir === '.' ? name : `${targetDir}/${name}`,
          ).find((candidate) => ctx.pathSet.has(candidate)) ?? null);
    const rules = readJestRules(configPath, targetDir, ctx.read);
    if (rules !== null) return jestRulesMatchFile(rules, filePath);
    return true;
  }

  if (resolved.runner === 'vitest') {
    return vitestCliCoversFile(resolved.args, targetDir, fileDir, relPath);
  }

  if (resolved.runner === 'mocha') {
    return mochaCliCoversFile(resolved.args, relPath);
  }

  if (resolved.runner === 'bun') {
    return bunTestCliCoversFile(resolved.args, relPath);
  }

  return true;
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

export function parsePhpUnitConfig(
  configPath: string,
  read: (path: string) => string | null,
): PhpUnitConfigInfo | null {
  const raw = read(configPath);
  if (raw === null) return null;
  const xml = raw.replace(/<!--[\s\S]*?-->/gu, '');
  const configDir = posix.dirname(configPath);

  const directories: string[] = [];
  const files: string[] = [];
  const excludes: string[] = [];

  for (const suiteMatch of xml.matchAll(/<testsuite\b[^>]*>([\s\S]*?)<\/testsuite>/giu)) {
    const body = suiteMatch[1]!;
    for (const dirMatch of body.matchAll(/<directory\b[^>]*>([^<]+)<\/directory>/giu)) {
      const resolved = joinRelative(configDir, dirMatch[1]!.trim());
      if (resolved !== null && !directories.includes(resolved)) directories.push(resolved);
    }
    for (const fileMatch of body.matchAll(/<file\b[^>]*>([^<]+)<\/file>/giu)) {
      const resolved = joinRelative(configDir, fileMatch[1]!.trim());
      if (resolved !== null && !files.includes(resolved)) files.push(resolved);
    }
    for (const exMatch of body.matchAll(/<exclude\b[^>]*>([^<]+)<\/exclude>/giu)) {
      const resolved = joinRelative(configDir, exMatch[1]!.trim());
      if (resolved !== null && !excludes.includes(resolved)) excludes.push(resolved);
    }
  }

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

  return { configPath, directories, files, excludes, excludedGroups };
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
  if (config !== null && (config.directories.length > 0 || config.files.length > 0)) {
    const included =
      config.files.some((f) => f === filePath) ||
      config.directories.some((dirPat) => phpPatternMatchesDir(dirPat, fileDir));
    if (!included) return false;
    const excluded = config.excludes.some(
      (ex) => ex === filePath || phpPatternMatchesDir(ex, fileDir),
    );
    return !excluded;
  }

  const args = command.args ?? [];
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

/** Finds excluded non-benchmark PHPUnit groups declared by planned PHP commands. */
export function findExcludedPhpUnitGroups(
  observed: readonly ObservedPreset[],
  ctx: AccountCoverageContext,
): readonly AccountNotRun[] {
  const out: AccountNotRun[] = [];
  const seen = new Set<string>();
  for (const obs of observed) {
    if (obs.technology !== 'PHP') continue;
    for (const command of obs.commands) {
      const configPath = phpCommandConfigPath(command, ctx);
      if (configPath === null || seen.has(configPath)) continue;
      seen.add(configPath);
      const info = ctx.phpUnitConfig(configPath);
      if (info === null || info.excludedGroups.length === 0) continue;
      const groups = info.excludedGroups;
      const configName = posix.basename(configPath);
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
