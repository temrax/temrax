// Package manager, workspace, manifest, and nested-project helpers for the JavaScript preset
// (`docs/technologies/javascript.md`). Reads tracked files only and never starts processes.
import { posix } from 'node:path';
import type { TestCommandConfig } from '@temrax/schema/config';
import { dotnetSetupNotes } from './dotnet.ts';
import { environmentSetupNotes } from './environment-notes.ts';
import { javaSetupNotes } from './java-gradle-settings.ts';
import type { NotRun, PresetProject } from './types.ts';

export type PackageManager = 'npm' | 'pnpm' | 'yarn1' | 'yarn4' | 'bun';
export type TestRunner = 'jest' | 'vitest' | 'playwright' | 'bun' | 'node' | 'mocha';
export type Manifest = Readonly<Record<string, unknown>>;

export interface WorkspaceMember {
  readonly folder: string;
  readonly name: string | null;
  readonly manifest: Manifest;
  readonly deps: ReadonlySet<string>;
  readonly jestConfig?: string;
  readonly vitestConfig?: string;
  readonly playwrightConfig?: string;
  readonly mochaConfig?: string;
}

export interface ScriptFilter {
  readonly negated: boolean;
  readonly expr: string;
}

export interface TaskRunnerSpec {
  readonly tool: 'turbo' | 'lage' | 'pnpm' | 'npm' | 'bun';
  readonly tasks: readonly string[];
  readonly filters: readonly ScriptFilter[];
  readonly passthrough: readonly string[];
  readonly unsupportedFlag?: string;
}

export interface PlannedTarget {
  readonly runner: TestRunner;
  readonly scope: string;
  readonly scriptKey?: string;
  readonly args?: readonly string[];
  readonly passthrough?: readonly string[];
  readonly addRun?: boolean;
  readonly nodePositional?: boolean;
  readonly wrapped?: boolean;
  readonly fromWorkspaceRoot?: boolean;
  readonly coverage?: boolean;
  readonly config?: string;
  readonly projects?: readonly string[];
}

export interface ScriptContext {
  readonly members: readonly WorkspaceMember[];
  readonly rootScripts: Readonly<Record<string, string>>;
  readonly turboRootTasks: ReadonlySet<string>;
  readonly turboTaskDependsOn?: ReadonlyMap<string, readonly string[]>;
  readonly pm?: PackageManager;
  readonly paths?: readonly string[];
  readonly read?: PresetProject['read'];
  readonly notRun?: NotRun[];
  readonly coveredNested?: Set<string>;
  readonly skippedRootScripts?: Set<string>;
}

export const OWN_LAUNCHER_REFUSAL =
  '`test` is a launcher of your own and Temrax cannot tell whether it writes a JUnit XML report it reads; name the test command and report path with --test-command and --test-reports (adding a JUnit XML report option first if it does not write one).';

export const MAX_COMMANDS = 32;
const EXAMPLES: Readonly<Record<TestRunner, string>> = {
  jest: 'Name its test command, for example --test-command "npx --no-install jest --ci --no-cache --no-watchman --bail=0 --json --outputFile={reports}/jest.json" --test-format jest-json --test-reports "{reports}/jest.json".',
  vitest:
    'Name its test command, for example --test-command "npx --no-install vitest run --reporter=junit --outputFile={reports}/vitest.xml" --test-reports "{reports}/vitest.xml".',
  playwright:
    'Name its test command, for example --test-command "npx --no-install playwright test --reporter=junit" --test-reports stdout.',
  bun: 'Name its test command, for example --test-command "bun test --reporter=junit --reporter-outfile={reports}/bun.xml" --test-reports "{reports}/bun.xml".',
  node: 'Name its test command, for example --test-command "node --test --test-reporter=junit --test-reporter-destination={reports}/node.xml" --test-reports "{reports}/node.xml".',
  mocha:
    'Name its test command, for example --test-command "npx --no-install mocha --reporter xunit --reporter-options output={reports}/mocha.xml" --test-reports "{reports}/mocha.xml".',
};
export const GENERIC_EXAMPLE = 'Name its test command with --test-command and --test-reports.';
const EXAMPLE = EXAMPLES.jest;
export const refuse = (message: string) => `${message} ${EXAMPLE}`;
export function fitRefusalAdvice(
  message: string,
  runner: TestRunner | 'generic' | null,
  customAdvice?: string | null,
): string {
  if (!message.endsWith(` ${EXAMPLE}`)) return message;
  if (customAdvice) {
    return `${message.slice(0, -EXAMPLE.length)}${customAdvice}`;
  }
  if (runner === null || runner === 'jest') return message;
  const replacement = runner === 'generic' ? GENERIC_EXAMPLE : EXAMPLES[runner];
  return `${message.slice(0, -EXAMPLE.length)}${replacement}`;
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const isRealTestScript = (script: string | undefined): script is string =>
  Boolean(script) && !/no test specified/u.test(script!);

export const manifestPath = (scope: string) =>
  scope === '.' ? 'package.json' : `${scope}/package.json`;

export function splitFlag(arg: string): [string, string | undefined] {
  const index = arg.indexOf('=');
  return index === -1 ? [arg, undefined] : [arg.slice(0, index), arg.slice(index + 1)];
}

export const IGNORED_DIR =
  /(?:^|\/)(?:node_modules|vendor|third_party|testdata|fixtures|examples?|samples?|docs|\.github)(?:\/|$)/u;
export const JEST_CONFIG = /^jest\.config\.(?:[cm]?[jt]s|json)$/u;
export const VITEST_CONFIG = /^vitest\.(?:config|workspace)\.(?:[cm]?[jt]s|json)$/u;
export const PLAYWRIGHT_CONFIG = /^playwright(?:-ct)?\.config\.[cm]?[jt]s$/u;
export const MOCHA_CONFIG = /^\.mocharc\.(?:[cm]?js|ya?ml|jsonc?)$/u;
export const MOCHA_BUILTIN_REPORTERS: ReadonlySet<string> = new Set([
  'spec',
  'dot',
  'nyan',
  'tap',
  'landing',
  'list',
  'progress',
  'json',
  'json-stream',
  'min',
  'doc',
  'markdown',
  'xunit',
]);
export const JS_TEST_FILE = /(?:^|\/)(?:.+[._](?:test|spec)|__tests__\/[^/]+)\.[cm]?[jt]sx?$/u;
export const RUNNER_MENTION =
  /\b(?:jest|vitest|playwright|mocha|ava|cypress|karma|jasmine|tap|uvu|tape|qunit|nightwatch|testcafe|codeceptjs|bun\s+test|node\s+[^\n]*--test|vp\s+test)\b/u;
export const UNSUPPORTED_RUNNERS = [
  'ava',
  'karma',
  'jasmine',
  'tap',
  'cypress',
  'webdriverio',
  '@wdio/cli',
  'uvu',
  'tape',
  'qunit',
  '@web/test-runner',
  'nightwatch',
  'testcafe',
  'codeceptjs',
  '@cucumber/cucumber',
  '@hapi/lab',
];

export function readManifest(read: PresetProject['read'], path: string): Manifest | null {
  try {
    const text = read(path);
    const parsed: unknown = text === null ? null : JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function dependenciesOf(manifest: Manifest | null): Set<string> {
  const names = new Set<string>();
  for (const field of ['dependencies', 'devDependencies']) {
    if (isRecord(manifest?.[field])) {
      for (const name of Object.keys(manifest[field])) names.add(name);
    }
  }
  return names;
}

export function scriptsOf(manifest: Manifest | null): Record<string, string> {
  const scripts: Record<string, string> = {};
  if (isRecord(manifest?.['scripts'])) {
    for (const [key, value] of Object.entries(manifest['scripts'])) {
      if (typeof value === 'string') scripts[key] = value.trim();
    }
  }
  return scripts;
}

export function findConfigFile(
  paths: readonly string[],
  folder: string,
  pattern: RegExp,
): string | undefined {
  const prefix = folder === '.' ? '' : `${folder}/`;
  for (const entry of paths) {
    if (!entry.startsWith(prefix)) continue;
    const relative = entry.slice(prefix.length);
    if (!relative.includes('/') && pattern.test(relative)) return relative;
  }
  return undefined;
}

export const hasConfigKey = (text: string | null, keys: string) =>
  text !== null && new RegExp(`(?:^|[{,\\s])['"]?(?:${keys})['"]?\\s*:`, 'mu').test(text);

/**
 * Whether a Playwright configuration file fits the static literal subset read by `runner-playwright`
 * without returning `configuration_code`. Dynamic configs (`process.env`, helper imports, expressions,
 * `testMatch`/`testIgnore`) fall back to the explicit `command` preset instead of legacy `stack: "node"`.
 */
export function isStaticPlaywrightConfig(text: string | null): boolean {
  if (text === null) return false;
  if (/\r(?!\n)|[\u2028\u2029]/u.test(text)) return false;
  const noComments = text.replace(/\/\*[\s\S]*?\*\//gu, ' ').replace(/\/\/[^\r\n]*/gu, ' ');
  if (/`/u.test(noComments)) return false;
  const stripped = noComments.replace(/'[^'\\\r\n]*'|"[^"\\\r\n]*"/gu, '""');
  if (
    /[\\+*\/|&^<>~@#%-]|=>|\b(?:process|require|function|new|const|let|var|if|for|while|switch|return|testMatch|testIgnore)\b|\bimport\s*\(|\bexport\s+(?!default\b)/u.test(
      stripped,
    )
  ) {
    return false;
  }
  for (const [, specifier] of noComments.matchAll(/\bfrom\s+(['"])([^'"\r\n]*)\1/gu)) {
    if (specifier !== '@playwright/test') return false;
  }
  for (const match of noComments.matchAll(/\.\.\./gu)) {
    const after = noComments.slice(match.index + 3);
    if (!/^\s*devices\s*\[\s*(?:'[^'\\\r\n]*'|"[^"\\\r\n]*")\s*\]/u.test(after)) return false;
  }
  return true;
}

export const findJsTestFile = (paths: readonly string[], prefix = '') =>
  paths.find(
    (entry) =>
      entry.startsWith(prefix) &&
      !/(?:^|\/)node_modules\//u.test(entry) &&
      JS_TEST_FILE.test(entry),
  );

export function configArgFrom(args: readonly string[]): string | null {
  for (let index = 0; index < args.length; index += 1) {
    const [flag, value] = splitFlag(args[index]!);
    if ((flag === '--config' || flag === '-c') && (value ?? args[index + 1])) {
      return (value ?? args[index + 1]!).replace(/^\.\//u, '');
    }
  }
  return null;
}

export function globToRegExp(pattern: string): RegExp {
  const segments = pattern.replace(/^\.\/|\/+$/gu, '').split('/');
  const body = segments.map((segment, index) => {
    const isLast = index === segments.length - 1;
    if (segment === '**') return isLast ? '.*' : '(?:.+/)?';
    const escaped = segment
      .replace(/[\\^$.+()[\]{}|]/gu, '\\$&')
      .replace(/\*/gu, '[^/]*')
      .replace(/\?/gu, '[^/]');
    return escaped + (isLast ? '' : '/');
  });
  return new RegExp(`^${body.join('')}$`, 'u');
}

export function workspaceFolders(
  paths: readonly string[],
  read: PresetProject['read'],
  root: Manifest | null,
): string[] {
  const patterns: string[] = [];
  const pnpmYaml = read('pnpm-workspace.yaml');
  if (pnpmYaml !== null) {
    let inPackages = false;
    for (const line of pnpmYaml.split(/\r?\n/u)) {
      const clean = line.replace(/\s+#.*$/u, '').trimEnd();
      if (!clean.trim() || clean.trimStart().startsWith('#')) continue;
      if (!/^\s/u.test(clean)) inPackages = /^packages\s*:\s*$/u.test(clean);
      else if (inPackages) {
        const entry = /^\s+-\s+(.+)$/u
          .exec(clean)?.[1]
          ?.trim()
          .replace(/^(['"])(.*)\1$/u, '$2');
        if (entry) patterns.push(entry);
      }
    }
  } else {
    const workspaces = root?.['workspaces'];
    const entries = Array.isArray(workspaces)
      ? workspaces
      : isRecord(workspaces) && Array.isArray(workspaces['packages'])
        ? workspaces['packages']
        : [];
    for (const entry of entries) if (typeof entry === 'string') patterns.push(entry);
  }
  if (!patterns.length) return [];
  const include = patterns.filter((pattern) => !pattern.startsWith('!')).map(globToRegExp);
  const exclude = patterns
    .filter((pattern) => pattern.startsWith('!'))
    .map((p) => globToRegExp(p.slice(1)));
  const packageDirs = paths
    .filter((entry) => posix.basename(entry) === 'package.json')
    .map((entry) => posix.dirname(entry));
  return [...new Set(packageDirs)]
    .filter(
      (dir) =>
        dir !== '.' &&
        !IGNORED_DIR.test(dir) &&
        include.some((rule) => rule.test(dir)) &&
        !exclude.some((rule) => rule.test(dir)),
    )
    .sort();
}

export function classifyPackageManager(
  paths: readonly string[],
  read: PresetProject['read'],
  root: Manifest | null,
  members: readonly string[],
):
  | {
      readonly pm: PackageManager;
      readonly ignoredLockfiles: readonly NotRun[];
      readonly disablePnpmVersionManage?: boolean;
    }
  | string {
  const has = (path: string) => paths.includes(path);
  const lockfiles = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'];
  const rootLocks = lockfiles.filter(has);
  const pnpRefusal = (why: string) =>
    refuse(`${why} Set "nodeLinker: node-modules" in .yarnrc.yml.`);
  const declared = typeof root?.['packageManager'] === 'string' ? root['packageManager'] : '';

  const resolveYarn = (): { readonly pm: 'yarn1' | 'yarn4' } | { readonly refusal: string } => {
    if (has('.pnp.cjs') || has('.pnp.mjs')) {
      return { refusal: pnpRefusal("Yarn Plug'n'Play is not supported.") };
    }
    if (has('.yarnrc.yml')) {
      const match = /^\s*nodeLinker\s*:\s*['"]?([A-Za-z0-9_-]+)['"]?/mu.exec(
        read('.yarnrc.yml') ?? '',
      );
      const linker = match?.[1] ?? 'pnp';
      return linker === 'node-modules'
        ? { pm: 'yarn4' }
        : { refusal: pnpRefusal(`Yarn Berry with nodeLinker "${linker}" is not supported.`) };
    }
    const isBerry =
      (has('yarn.lock') && /^__metadata:\s*$/mu.test(read('yarn.lock') ?? '')) ||
      /^yarn@(?:[2-9]|[1-9]\d+)\./u.test(declared) ||
      paths.some(
        (entry) => entry.startsWith('.yarn/releases/') || entry.startsWith('.yarn/cache/'),
      );
    return isBerry
      ? { refusal: pnpRefusal("Yarn Berry defaults to Plug'n'Play, which is not supported.") }
      : { pm: 'yarn1' };
  };

  let pm: PackageManager;
  if (/^yarn@/u.test(declared)) {
    const yarn = resolveYarn();
    if ('refusal' in yarn) return yarn.refusal;
    pm = yarn.pm;
  } else if (/^pnpm@/u.test(declared)) {
    pm = 'pnpm';
  } else if (/^bun@/u.test(declared)) {
    pm = 'bun';
  } else if (/^npm@/u.test(declared)) {
    pm = 'npm';
  } else if (has('pnpm-workspace.yaml') && has('pnpm-lock.yaml')) {
    pm = 'pnpm';
  } else if (has('package-lock.json')) {
    pm = 'npm';
  } else if (rootLocks[0] === 'yarn.lock') {
    const yarn = resolveYarn();
    if ('refusal' in yarn) return yarn.refusal;
    pm = yarn.pm;
  } else if (rootLocks[0]?.startsWith('bun.') || has('bunfig.toml')) {
    pm = 'bun';
  } else if (rootLocks[0] === 'pnpm-lock.yaml' || has('pnpm-workspace.yaml')) {
    pm = 'pnpm';
  } else {
    if (has('.pnp.cjs') || has('.pnp.mjs')) return pnpRefusal("Yarn Plug'n'Play is not supported.");
    pm = 'npm';
  }

  const chosenLock =
    pm === 'npm'
      ? 'package-lock.json'
      : pm === 'pnpm'
        ? 'pnpm-lock.yaml'
        : pm === 'bun'
          ? has('bun.lock')
            ? 'bun.lock'
            : 'bun.lockb'
          : 'yarn.lock';
  const pmLabel = pm === 'yarn1' || pm === 'yarn4' ? 'yarn' : pm;
  const ignoredLockfiles: NotRun[] = [];
  for (const extra of rootLocks) {
    if (extra === chosenLock) continue;
    ignoredLockfiles.push({
      folder: '.',
      file: extra,
      reason: `is a competing lockfile ignored because Temrax uses ${pmLabel}`,
    });
  }
  if (pm === 'npm' && has('package-lock.json') && has('npm-shrinkwrap.json')) {
    ignoredLockfiles.push({
      folder: '.',
      file: 'npm-shrinkwrap.json',
      reason: 'is a competing lockfile ignored because Temrax uses npm with package-lock.json',
    });
  }
  for (const member of members) {
    for (const extra of lockfiles) {
      if (extra !== chosenLock && has(`${member}/${extra}`)) {
        ignoredLockfiles.push({
          folder: member,
          file: `${member}/${extra}`,
          reason: `is a competing member lockfile ignored in favor of the root ${pmLabel} workspace`,
        });
      }
    }
  }
  const pnpmMajor = pm === 'pnpm' ? /^pnpm@(\d+)\./u.exec(declared)?.[1] : undefined;
  const disablePnpmVersionManage = pnpmMajor !== undefined && Number(pnpmMajor) >= 10;
  return disablePnpmVersionManage
    ? { pm, ignoredLockfiles, disablePnpmVersionManage: true }
    : { pm, ignoredLockfiles };
}

function stripJsonComments(text: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]!;
    const next = text[index + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === '/' && next === '/') {
      while (index < text.length && text[index] !== '\n') index += 1;
      if (index < text.length) out += '\n';
    } else if (ch === '/' && next === '*') {
      index += 2;
      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) index += 1;
      index += 1;
    } else {
      out += ch;
    }
  }
  return out;
}

function checkMochaRecord(config: Record<string, unknown>, source: string): string | null {
  if (config['extends'] !== undefined) {
    return refuse(
      `Mocha configuration in "${source}" uses "extends", which Temrax cannot resolve statically.`,
    );
  }
  if (config['watch'] === true) {
    return refuse(`Mocha configuration in "${source}" enables watch mode.`);
  }
  if (
    config['dry-run'] === true ||
    config['dryRun'] === true ||
    config['pass-on-failing-test-suite'] === true ||
    config['passOnFailingTestSuite'] === true
  ) {
    return refuse(`Mocha configuration in "${source}" sets a flag that contradicts a single run.`);
  }
  for (const key of ['reporter-option', 'reporter-options', 'reporterOption', 'reporterOptions']) {
    const value = config[key];
    if (value !== undefined && value !== false && (!Array.isArray(value) || value.length > 0)) {
      return refuse(
        `Mocha configuration in "${source}" sets "${key}", which can conflict with Temrax's xunit report.`,
      );
    }
  }
  if (config['reporter'] !== undefined) {
    const reporter = config['reporter'];
    if (typeof reporter !== 'string' || !MOCHA_BUILTIN_REPORTERS.has(reporter.toLowerCase())) {
      return refuse(
        `Mocha configuration in "${source}" sets custom reporter "${String(reporter)}".`,
      );
    }
  }
  return null;
}

/** Validates `.mocharc.*`, an explicit `--config` file, and `package.json#mocha` statically. */
export function mochaConfigProblem(
  read: PresetProject['read'],
  paths: readonly string[],
  scope: string,
  manifest: Manifest | null,
  explicitConfig: string | null,
): string | null {
  const pkgMocha = manifest?.['mocha'];
  if (pkgMocha !== undefined) {
    if (!isRecord(pkgMocha)) {
      return refuse(`Mocha configuration in "${manifestPath(scope)}" is unreadable.`);
    }
    const problem = checkMochaRecord(pkgMocha, manifestPath(scope));
    if (problem) return problem;
  }
  let fullPath: string | null = null;
  if (explicitConfig) {
    fullPath = scope === '.' ? explicitConfig : posix.normalize(`${scope}/${explicitConfig}`);
  } else {
    // Mocha walks upwards from a workspace member to find the nearest .mocharc.* file.
    let dir = scope;
    while (true) {
      const local = findConfigFile(paths, dir, MOCHA_CONFIG);
      if (local) {
        fullPath = dir === '.' ? local : posix.normalize(`${dir}/${local}`);
        break;
      }
      if (dir === '.' || dir === '/') break;
      const parent = posix.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  if (!fullPath) return null;
  const text = read(fullPath);
  if (text === null) {
    return explicitConfig ? refuse(`Mocha configuration "${fullPath}" cannot be read.`) : null;
  }
  if (/\.jsonc?$/iu.test(fullPath)) {
    try {
      const parsed: unknown = JSON.parse(stripJsonComments(text));
      if (!isRecord(parsed)) return refuse(`Mocha configuration in "${fullPath}" is unreadable.`);
      return checkMochaRecord(parsed, fullPath);
    } catch {
      return refuse(`Mocha configuration in "${fullPath}" is unreadable.`);
    }
  }
  if (/\.ya?ml$/iu.test(fullPath)) {
    for (const rawLine of text.split(/\r?\n/u)) {
      const line = rawLine.replace(/\s+#.*$/u, '').trim();
      if (!line || line.startsWith('#')) continue;
      if (/^['"]?extends['"]?\s*:/iu.test(line)) {
        return refuse(
          `Mocha configuration in "${fullPath}" uses "extends", which Temrax cannot resolve statically.`,
        );
      }
      if (/^['"]?watch['"]?\s*:\s*true$/iu.test(line)) {
        return refuse(`Mocha configuration in "${fullPath}" enables watch mode.`);
      }
      if (
        /^['"]?(?:dry-run|dryRun|pass-on-failing-test-suite|passOnFailingTestSuite)['"]?\s*:\s*true$/iu.test(
          line,
        )
      ) {
        return refuse(
          `Mocha configuration in "${fullPath}" sets a flag that contradicts a single run.`,
        );
      }
      if (/^['"]?(?:reporter-options?|reporterOptions?)['"]?\s*:/u.test(line)) {
        return refuse(
          `Mocha configuration in "${fullPath}" sets reporter options that can conflict with Temrax's xunit report.`,
        );
      }
      const reporterMatch = /^['"]?reporter['"]?\s*:\s*(.*)$/u.exec(line);
      if (reporterMatch) {
        const value = reporterMatch[1]!.trim().replace(/^(['"])(.*)\1$/u, '$2');
        if (!value) {
          return refuse(
            `Mocha configuration in "${fullPath}" sets reporter to a list or non-string value.`,
          );
        }
        if (!MOCHA_BUILTIN_REPORTERS.has(value.toLowerCase())) {
          return refuse(`Mocha configuration in "${fullPath}" sets custom reporter "${value}".`);
        }
      }
    }
    return null;
  }
  // JS / CJS / MJS config: statically reject extends, dynamic composition (spread/require/import),
  // watch, contradicting flags, reporter options, or non-builtin / dynamic reporter settings.
  if (/(?:^|[{,\s])['"]?extends['"]?\s*:/mu.test(text)) {
    return refuse(
      `Mocha configuration in "${fullPath}" uses "extends", which Temrax cannot resolve statically.`,
    );
  }
  if (
    /\.\.\./u.test(text) ||
    /\brequire\s*\(/u.test(text) ||
    /^\s*import\b/mu.test(text) ||
    /\bimport\s*\(/u.test(text)
  ) {
    return refuse(
      `Mocha configuration in "${fullPath}" loads or spreads external settings that Temrax cannot read statically.`,
    );
  }
  if (/(?:^|[{,\s])['"]?watch['"]?\s*:\s*true\b/mu.test(text)) {
    return refuse(`Mocha configuration in "${fullPath}" enables watch mode.`);
  }
  if (
    /(?:^|[{,\s])['"]?(?:dry-run|dryRun|pass-on-failing-test-suite|passOnFailingTestSuite)['"]?\s*:\s*true\b/mu.test(
      text,
    )
  ) {
    return refuse(
      `Mocha configuration in "${fullPath}" sets a flag that contradicts a single run.`,
    );
  }
  if (/(?:^|[{,\s])['"]?(?:reporter-options?|reporterOptions?)['"]?\s*:/mu.test(text)) {
    return refuse(
      `Mocha configuration in "${fullPath}" sets reporter options that can conflict with Temrax's xunit report.`,
    );
  }
  const jsReporter = /(?:^|[{,\s])['"]?reporter['"]?\s*:\s*([^,\r\n}]+)/mu.exec(text);
  if (jsReporter) {
    const literal = /^(['"])([^'"]+)\1$/u.exec(jsReporter[1]!.trim());
    if (!literal || !MOCHA_BUILTIN_REPORTERS.has(literal[2]!.toLowerCase())) {
      return refuse(
        `Mocha configuration in "${fullPath}" sets custom reporter "${jsReporter[1]!.trim()}".`,
      );
    }
  }
  return null;
}

export interface VitestProjectInfo {
  readonly hasBrowserProject: boolean;
  readonly complete: boolean;
  readonly unitProjects: readonly string[];
  readonly omittedProjects: readonly string[];
}

export function stripJsComments(text: string): string {
  let out = '';
  let quote: '"' | "'" | '`' | null = null;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]!;
    const next = text[index + 1];
    if (quote) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (index < text.length && text[index] !== '\n') index += 1;
      if (index < text.length) out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      index += 2;
      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) index += 1;
      index += 1;
      out += ' ';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    out += ch;
  }
  return out;
}

function splitTopLevelItems(body: string): string[] | null {
  const items: string[] = [];
  let start = 0;
  let brace = 0;
  let bracket = 0;
  let paren = 0;
  let quote: '"' | "'" | '`' | null = null;
  let escaped = false;
  for (let index = 0; index < body.length; index += 1) {
    const ch = body[index]!;
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') brace += 1;
    else if (ch === '}') brace -= 1;
    else if (ch === '[') bracket += 1;
    else if (ch === ']') bracket -= 1;
    else if (ch === '(') paren += 1;
    else if (ch === ')') paren -= 1;
    else if (ch === ',' && brace === 0 && bracket === 0 && paren === 0) {
      items.push(body.slice(start, index).trim());
      start = index + 1;
    }
    if (brace < 0 || bracket < 0 || paren < 0) return null;
  }
  if (quote !== null || brace !== 0 || bracket !== 0 || paren !== 0) return null;
  const last = body.slice(start).trim();
  if (last) items.push(last);
  return items.filter((item) => item.length > 0);
}

function extractTopLevelProps(objectLiteral: string): Map<string, string> | null {
  const trimmed = objectLiteral.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  const entries = splitTopLevelItems(trimmed.slice(1, -1));
  if (!entries) return null;
  const props = new Map<string, string>();
  for (const entry of entries) {
    if (entry.startsWith('...')) return null;
    const colon = /^(['"]?)([A-Za-z_$][\w$-]*)\1\s*:\s*([\s\S]+)$/u.exec(entry);
    if (!colon) continue;
    props.set(colon[2]!, colon[3]!.trim());
  }
  return props;
}

function extractBalancedDelim(
  text: string,
  openIndex: number,
  openChar: '[' | '{' | '(',
  closeChar: ']' | '}' | ')',
): string | null {
  let depth = 0;
  let quote: '"' | "'" | '`' | null = null;
  let escaped = false;
  for (let index = openIndex; index < text.length; index += 1) {
    const ch = text[index]!;
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return text.slice(openIndex + 1, index);
    }
  }
  return null;
}

function extractModeGateFromCondition(expr: string): string | null {
  const clean = expr.trim();
  const left = /^(?:[A-Za-z_$][\w$]*\.)?mode\s*===?\s*(['"])([^'"]+)\1$/u.exec(clean);
  if (left && left[2] !== 'test') return left[2]!;
  const right = /^(['"])([^'"]+)\1\s*===?\s*(?:[A-Za-z_$][\w$]*\.)?mode$/u.exec(clean);
  if (right && right[2] !== 'test') return right[2]!;
  return null;
}

function browserObjectGateMode(rawBrowser: string): string | null {
  const browserProps = extractTopLevelProps(rawBrowser);
  if (!browserProps) return null;
  const enabled = browserProps.get('enabled');
  return enabled ? extractModeGateFromCondition(enabled) : null;
}

function browserObjectEnabled(rawBrowser: string): boolean {
  const browserProps = extractTopLevelProps(rawBrowser);
  if (!browserProps) return false;
  const enabled = browserProps.get('enabled');
  const provider = browserProps.get('provider') ?? '';
  if (enabled && extractModeGateFromCondition(enabled) !== null) return false;
  return enabled !== 'false' && (enabled === 'true' || /\bplaywright\s*\(/u.test(provider));
}

function extractWholeConditionBefore(stripped: string, opEndPos: number): string | null {
  // Walk backward from right before `?` or `&&` to the opening boundary (`(`, `{`, `,`, `;`, `=`, `?`, `:`).
  let depth = 0;
  let quote: '"' | "'" | '`' | null = null;
  let start = 0;
  for (let i = opEndPos - 1; i >= 0; i -= 1) {
    const ch = stripped[i]!;
    if (quote) {
      if (ch === quote && stripped[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === ')' || ch === '}' || ch === ']') {
      depth += 1;
      continue;
    }
    if (ch === '(' || ch === '{' || ch === '[') {
      if (depth > 0) {
        depth -= 1;
        continue;
      }
      start = i + 1;
      break;
    }
    if (depth === 0 && (ch === ',' || ch === ';' || ch === '?' || ch === ':')) {
      start = i + 1;
      break;
    }
  }
  let cond = stripped.slice(start, opEndPos).trim();
  while (cond.startsWith('(') && cond.endsWith(')')) {
    const inner = extractBalancedDelim(cond, 0, '(', ')');
    if (inner === null || inner.length !== cond.length - 2) break;
    cond = inner.trim();
  }
  return cond || null;
}

function enclosingBlockModeGate(stripped: string, index: number): string | null {
  let depth = 0;
  let quote: '"' | "'" | '`' | null = null;
  for (let pos = index - 1; pos >= 0; pos -= 1) {
    const ch = stripped[pos]!;
    if (quote) {
      if (ch === quote && stripped[pos - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '}' || ch === ')' || ch === ']') {
      depth += 1;
      continue;
    }
    if (ch === '{' || ch === '(' || ch === '[') {
      if (depth > 0) {
        depth -= 1;
        continue;
      }
      if (ch !== '{') continue;
      // Inspect immediately before this enclosing `{` (allowing optional `(` after `?`/`&&`).
      let end = pos;
      while (end > 0 && /\s/u.test(stripped[end - 1]!)) end -= 1;
      if (end > 0 && stripped[end - 1] === '(') {
        end -= 1;
        while (end > 0 && /\s/u.test(stripped[end - 1]!)) end -= 1;
      }
      if (end > 0 && stripped[end - 1] === '?') {
        const cond = extractWholeConditionBefore(stripped, end - 1);
        const mode = cond ? extractModeGateFromCondition(cond) : null;
        if (mode !== null) return mode;
      } else if (end > 1 && stripped[end - 2] === '&' && stripped[end - 1] === '&') {
        const cond = extractWholeConditionBefore(stripped, end - 2);
        const mode = cond ? extractModeGateFromCondition(cond) : null;
        if (mode !== null) return mode;
      } else if (end > 0 && stripped[end - 1] === ')') {
        // Check `if (<cond>) { ... }`
        let pDepth = 1;
        let openParen = -1;
        for (let i = end - 2; i >= 0; i -= 1) {
          const c = stripped[i]!;
          if (c === ')') pDepth += 1;
          else if (c === '(') {
            pDepth -= 1;
            if (pDepth === 0) {
              openParen = i;
              break;
            }
          }
        }
        if (
          openParen >= 0 &&
          /\bif\s*$/u.test(stripped.slice(Math.max(0, openParen - 16), openParen))
        ) {
          const cond = stripped.slice(openParen + 1, end - 1).trim();
          const mode = extractModeGateFromCondition(cond);
          if (mode !== null) return mode;
        }
      }
    }
  }
  return null;
}

/** Extracts `--mode <m>` or `-m <m>` from Vitest CLI arguments. */
export function vitestModeArg(args: readonly string[]): string | null {
  for (let index = 0; index < args.length; index += 1) {
    const [flag, inline] = splitFlag(args[index]!);
    if ((flag === '--mode' || flag === '-m') && (inline ?? args[index + 1])) {
      return inline ?? args[index + 1]!;
    }
  }
  return null;
}

/**
 * Classifies top-level Vitest `browser` configuration blocks (outside inline `projects`) as
 * unconditionally enabled vs gated on a specific non-default `--mode <name>` (e.g. `--mode browser`).
 */
export function vitestBrowserConfigState(configText: string | null): {
  readonly unconditional: boolean;
  readonly gatedModes: readonly string[];
} {
  if (!configText) return { unconditional: false, gatedModes: [] };
  const stripped = stripJsComments(configText);
  if (/(?:^|[{,\s])['"]?projects['"]?\s*:\s*\[/mu.test(stripped)) {
    return { unconditional: false, gatedModes: [] };
  }
  let unconditional = false;
  const gatedModes: string[] = [];
  const browserPattern = /(?:^|[{,\s])['"]?browser['"]?\s*:\s*\{/gu;
  for (const match of stripped.matchAll(browserPattern)) {
    const openBrace = match.index + match[0].length - 1;
    const body = extractBalancedDelim(stripped, openBrace, '{', '}');
    if (body === null) continue;
    const rawBrowser = `{${body}}`;
    const propGate = browserObjectGateMode(rawBrowser);
    if (propGate !== null) {
      if (!gatedModes.includes(propGate)) gatedModes.push(propGate);
      continue;
    }
    if (!browserObjectEnabled(rawBrowser)) continue;
    const keyStart = match.index + (/[{,\s]/u.test(match[0][0]!) ? 1 : 0);
    const blockGate = enclosingBlockModeGate(stripped, keyStart);
    if (blockGate !== null) {
      if (!gatedModes.includes(blockGate)) gatedModes.push(blockGate);
    } else {
      unconditional = true;
    }
  }
  return { unconditional, gatedModes };
}

/**
 * Classifies top-level inline Vitest `projects` entries. Marks `complete: false` whenever any
 * entry is dynamic, a string glob, unnamed, or unreadable so callers never drop projects silently.
 */
export function vitestProjectInfo(configText: string | null): VitestProjectInfo {
  const empty: VitestProjectInfo = {
    hasBrowserProject: false,
    complete: false,
    unitProjects: [],
    omittedProjects: [],
  };
  if (!configText) return empty;
  const stripped = stripJsComments(configText);
  const projectsMatch = /(?:^|[{,\s])['"]?projects['"]?\s*:\s*\[/mu.exec(stripped);
  if (!projectsMatch) return empty;
  const openBracket = projectsMatch.index + projectsMatch[0].length - 1;
  const arrayBody = extractBalancedDelim(stripped, openBracket, '[', ']');
  if (arrayBody === null) return empty;
  const elements = splitTopLevelItems(arrayBody);
  if (!elements || elements.length === 0) return empty;

  const unitProjects: string[] = [];
  const omittedProjects: string[] = [];
  let hasBrowserProject = false;
  let complete = true;

  for (const element of elements) {
    if (!element.startsWith('{') || !element.endsWith('}')) {
      complete = false;
      continue;
    }
    const outerProps = extractTopLevelProps(element);
    if (!outerProps) {
      complete = false;
      continue;
    }
    const rawTest = outerProps.get('test');
    const testProps = rawTest !== undefined ? extractTopLevelProps(rawTest) : outerProps;
    if (!testProps) {
      complete = false;
      continue;
    }
    const rawName = testProps.get('name');
    const nameMatch = rawName ? /^(['"])([^'"]+)\1$/u.exec(rawName) : null;
    if (!nameMatch) {
      complete = false;
      continue;
    }
    const name = nameMatch[2]!;
    let isBrowser = false;
    const rawBrowser = testProps.get('browser');
    if (rawBrowser !== undefined) {
      const browserProps = extractTopLevelProps(rawBrowser);
      if (browserProps) isBrowser = browserObjectEnabled(rawBrowser);
      else complete = false;
    }
    if (isBrowser) {
      hasBrowserProject = true;
      omittedProjects.push(name);
    } else if (/^e2e(?:[-_]|$)/iu.test(name)) {
      omittedProjects.push(name);
    } else {
      unitProjects.push(name);
    }
  }
  return { hasBrowserProject, complete, unitProjects, omittedProjects };
}

/** Whether a Vitest config enables top-level `browser` mode for the given CLI args (outside inline `projects`). */
export function vitestHasTopLevelBrowser(
  configText: string | null,
  args: readonly string[] = [],
): boolean {
  const state = vitestBrowserConfigState(configText);
  if (state.unconditional) return true;
  if (state.gatedModes.length === 0) return false;
  const mode = vitestModeArg(args) ?? 'test';
  return state.gatedModes.includes(mode);
}

/** Whether a Vitest config enables browser mode in top-level `browser` or an inline `projects` entry. */
export function vitestHasBrowserConfig(
  configText: string | null,
  args: readonly string[] = [],
): boolean {
  if (!configText) return false;
  return (
    vitestProjectInfo(configText).hasBrowserProject || vitestHasTopLevelBrowser(configText, args)
  );
}

/**
 * Classifies an enabled Vitest browser mode as Playwright (`'playwright'`) or another browser
 * provider (`'other'`), or `null` when browser mode is not enabled in the config.
 */
export function vitestBrowserProvider(
  configText: string | null,
  args: readonly string[] = [],
): 'playwright' | 'other' | null {
  if (!configText || !vitestHasBrowserConfig(configText, args)) return null;
  const clean = stripJsComments(configText);
  return /@vitest\/browser-playwright|\bprovider\s*:\s*(?:playwright\s*\(|['"]playwright['"])/u.test(
    clean,
  )
    ? 'playwright'
    : 'other';
}

/** Extracts string patterns from Vitest `projects`/`workspace` arrays or a `vitest.workspace.*` file. */
function vitestReferencedPatterns(configPath: string, configText: string | null): string[] {
  if (!configText) return [];
  const stripped = stripJsComments(configText);
  const bodies: string[] = [];
  if (/^vitest\.workspace\./u.test(posix.basename(configPath))) {
    const open = stripped.indexOf('[');
    if (open >= 0) {
      const body = extractBalancedDelim(stripped, open, '[', ']');
      if (body !== null) bodies.push(body);
    }
  }
  for (const match of stripped.matchAll(
    /(?:^|[{,\s])['"]?(?:projects|workspace)['"]?\s*:\s*\[/gu,
  )) {
    const open = match.index + match[0].length - 1;
    const body = extractBalancedDelim(stripped, open, '[', ']');
    if (body !== null) bodies.push(body);
  }
  const patterns: string[] = [];
  for (const body of bodies) {
    for (const item of splitTopLevelItems(body) ?? []) {
      const quoted = /^(['"])([^'"]+)\1$/u.exec(item);
      if (quoted && !quoted[2]!.startsWith('!')) patterns.push(quoted[2]!);
    }
  }
  return patterns;
}

/** Returns the first nested Vitest config referenced by the root config that enables browser mode. */
export function vitestNestedBrowserConfig(
  paths: readonly string[],
  read: (path: string) => string | null,
  rootConfigPath: string | undefined,
  memberConfigs: readonly string[],
): string | null {
  const candidates = new Set<string>(memberConfigs);
  if (rootConfigPath) {
    const patterns = vitestReferencedPatterns(rootConfigPath, read(rootConfigPath));
    const matchers = patterns.map((pattern) => globToRegExp(pattern));
    if (matchers.length > 0) {
      for (const file of paths) {
        if (file === rootConfigPath) continue;
        if (!VITEST_CONFIG.test(posix.basename(file))) continue;
        const dir = posix.dirname(file);
        if (matchers.some((rx) => rx.test(file) || (dir !== '.' && rx.test(dir)))) {
          candidates.add(file);
        }
      }
    }
  }
  for (const cfgPath of [...candidates].sort()) {
    if (cfgPath === rootConfigPath) continue;
    if (vitestHasBrowserConfig(read(cfgPath))) return cfgPath;
  }
  return null;
}

const RUNNER_FLAG_EXAMPLES: Readonly<Record<TestRunner | 'deno', string>> = {
  jest: '--test-command "npx --no-install jest --ci --no-cache --no-watchman --bail=0 --json --outputFile={reports}/jest.json" --test-format jest-json --test-reports "{reports}/jest.json"',
  vitest:
    '--test-command "npx --no-install vitest run --reporter=junit --outputFile={reports}/vitest.xml" --test-reports "{reports}/vitest.xml"',
  mocha:
    '--test-command "npx --no-install mocha --reporter xunit --reporter-options output={reports}/mocha.xml" --test-reports "{reports}/mocha.xml"',
  playwright:
    '--test-command "npx --no-install playwright test --reporter=junit" --test-reports stdout',
  bun: '--test-command "bun test --reporter=junit --reporter-outfile={reports}/bun.xml" --test-reports "{reports}/bun.xml"',
  node: '--test-command "node --test --test-reporter=junit --test-reporter-destination={reports}/node.xml" --test-reports "{reports}/node.xml"',
  deno: '--test-command "deno test --junit-path={reports}/deno.xml" --test-reports "{reports}/deno.xml"',
};

export function folderExample(runner: TestRunner | 'deno' | 'generic', dir: string): string {
  return runner === 'generic'
    ? `--test-command "<command>" --test-reports "<path>" --test-folder ${dir}`
    : `${RUNNER_FLAG_EXAMPLES[runner]} --test-folder ${dir}`;
}

function hasNonEmptyRecord(value: unknown): boolean {
  return isRecord(value) && Object.keys(value).length > 0;
}

export function isBarePackageMarker(
  manifest: Manifest,
  paths: readonly string[],
  dir: string,
): boolean {
  const name = typeof manifest['name'] === 'string' ? manifest['name'].trim() : '';
  if (name.length > 0 || Object.keys(scriptsOf(manifest)).length > 0) return false;
  if (
    dependenciesOf(manifest).size > 0 ||
    hasNonEmptyRecord(manifest['peerDependencies']) ||
    hasNonEmptyRecord(manifest['optionalDependencies'])
  ) {
    return false;
  }
  return !(
    findConfigFile(paths, dir, JEST_CONFIG) ||
    findConfigFile(paths, dir, VITEST_CONFIG) ||
    findConfigFile(paths, dir, PLAYWRIGHT_CONFIG) ||
    findConfigFile(paths, dir, MOCHA_CONFIG) ||
    manifest['mocha'] !== undefined ||
    paths.includes(`${dir}/bunfig.toml`)
  );
}

export function detectNestedRunner(
  paths: readonly string[],
  dir: string,
  manifest: Manifest,
): TestRunner | 'generic' {
  const deps = dependenciesOf(manifest);
  const scripts = Object.values(scriptsOf(manifest));
  const mentions = (pattern: RegExp) => scripts.some((script) => pattern.test(script));
  if (deps.has('vitest') || findConfigFile(paths, dir, VITEST_CONFIG) || mentions(/\bvitest\b/u)) {
    return 'vitest';
  }
  if (
    deps.has('jest') ||
    findConfigFile(paths, dir, JEST_CONFIG) ||
    manifest['jest'] !== undefined ||
    mentions(/\bjest\b/u)
  ) {
    return 'jest';
  }
  if (
    deps.has('mocha') ||
    findConfigFile(paths, dir, MOCHA_CONFIG) ||
    manifest['mocha'] !== undefined ||
    mentions(/\bmocha\b/u)
  ) {
    return 'mocha';
  }
  if (
    deps.has('@playwright/test') ||
    findConfigFile(paths, dir, PLAYWRIGHT_CONFIG) ||
    mentions(/\bplaywright\b/u)
  ) {
    return 'playwright';
  }
  if (
    paths.includes(`${dir}/bunfig.toml`) ||
    paths.includes(`${dir}/bun.lock`) ||
    paths.includes(`${dir}/bun.lockb`) ||
    mentions(/\bbun\s+test\b/u)
  ) {
    return 'bun';
  }
  if (mentions(/\bnode\b[^\n]*--test\b/u)) return 'node';
  return 'generic';
}

export interface NestedProject {
  readonly folder: string;
  readonly file: string;
  readonly kind: 'package' | 'deno' | 'unreadable';
  readonly testFiles: number;
  readonly hasRealTestScript: boolean;
  readonly hasConfig: boolean;
  readonly runner: TestRunner | 'deno' | 'generic';
  readonly reason: string;
  readonly refusal: string;
}

export interface NestedScan {
  readonly rootDenoRefusal: string | null;
  readonly nested: readonly NestedProject[];
  readonly mainTestFiles: number;
  readonly nestedDirs: ReadonlySet<string>;
  readonly githubNotRun: readonly NotRun[];
}

export function inspectNestedProjects(
  paths: readonly string[],
  read: PresetProject['read'],
  members: readonly string[],
): NestedScan {
  const memberSet = new Set(members);
  let rootDenoRefusal: string | null = null;
  const denoFiles = new Map<string, string>();
  const packageDirs = new Set<string>();
  const githubPackageDirs = new Set<string>();
  for (const entry of paths) {
    const dir = posix.dirname(entry);
    if (
      posix.basename(entry) === 'package.json' &&
      /^\.github(?:\/|$)/u.test(dir) &&
      !/(?:^|\/)node_modules(?:\/|$)/u.test(dir)
    ) {
      githubPackageDirs.add(dir);
      continue;
    }
    if (IGNORED_DIR.test(dir)) continue;
    if (/(?:^|\/)deno\.jsonc?$/u.test(entry) && !/(?:^|\/)(?:tests?|__tests__)\//u.test(entry)) {
      if (dir === '.') {
        rootDenoRefusal ??= `Found Deno configuration (${entry}). Temrax has no preset for Deno yet. Name its test command, for example ${RUNNER_FLAG_EXAMPLES.deno}.`;
      } else if (!denoFiles.has(dir)) {
        denoFiles.set(dir, entry);
      }
      continue;
    }
    if (posix.basename(entry) === 'package.json') {
      if (dir !== '.' && !memberSet.has(dir)) packageDirs.add(dir);
    }
  }

  interface Candidate {
    readonly folder: string;
    readonly file: string;
    readonly kind: 'package' | 'deno' | 'unreadable';
    readonly manifest: Manifest | null;
    readonly hasRealTestScript: boolean;
    readonly hasConfig: boolean;
    readonly denoHasTestTask: boolean;
  }
  const candidates = new Map<string, Candidate>();
  for (const dir of [...packageDirs].sort()) {
    const insideTests = /(?:^|\/)(?:tests?|__tests__)\//u.test(`${dir}/`);
    const manifest = readManifest(read, `${dir}/package.json`);
    if (!manifest) {
      if (!insideTests) {
        candidates.set(dir, {
          folder: dir,
          file: `${dir}/package.json`,
          kind: 'unreadable',
          manifest: null,
          hasRealTestScript: false,
          hasConfig: false,
          denoHasTestTask: false,
        });
      }
      continue;
    }
    if (isBarePackageMarker(manifest, paths, dir)) continue;
    const hasRealTest = isRealTestScript(scriptsOf(manifest)['test']);
    if (insideTests && !hasRealTest) continue;
    const hasConfig = Boolean(
      findConfigFile(paths, dir, JEST_CONFIG) ||
      findConfigFile(paths, dir, VITEST_CONFIG) ||
      findConfigFile(paths, dir, PLAYWRIGHT_CONFIG) ||
      paths.includes(`${dir}/bunfig.toml`),
    );
    candidates.set(dir, {
      folder: dir,
      file: `${dir}/package.json`,
      kind: 'package',
      manifest,
      hasRealTestScript: hasRealTest,
      hasConfig,
      denoHasTestTask: false,
    });
  }
  for (const [dir, file] of [...denoFiles.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (candidates.has(dir)) continue;
    const text = read(file) ?? '';
    const denoHasTestTask = /"test"\s*:/u.test(text);
    candidates.set(dir, {
      folder: dir,
      file,
      kind: 'deno',
      manifest: null,
      hasRealTestScript: false,
      hasConfig: false,
      denoHasTestTask,
    });
  }

  const candidateDirs = [...candidates.keys()];
  const ownedCount = new Map<string, number>();
  let mainTestFiles = 0;
  for (const entry of paths) {
    if (IGNORED_DIR.test(posix.dirname(entry)) || !JS_TEST_FILE.test(entry)) continue;
    let bestDir: string | null = null;
    let bestIsMember = false;
    for (const member of members) {
      if (entry.startsWith(`${member}/`) && (bestDir === null || member.length > bestDir.length)) {
        bestDir = member;
        bestIsMember = true;
      }
    }
    for (const dir of candidateDirs) {
      if (entry.startsWith(`${dir}/`) && (bestDir === null || dir.length > bestDir.length)) {
        bestDir = dir;
        bestIsMember = false;
      }
    }
    if (bestDir !== null && !bestIsMember) {
      ownedCount.set(bestDir, (ownedCount.get(bestDir) ?? 0) + 1);
    } else {
      mainTestFiles += 1;
    }
  }

  const nested: NestedProject[] = [];
  const nestedDirs = new Set<string>();
  for (const dir of candidateDirs.sort()) {
    const candidate = candidates.get(dir)!;
    const testFiles = ownedCount.get(dir) ?? 0;
    if (candidate.kind === 'package') {
      if (testFiles === 0 && !candidate.hasRealTestScript && !candidate.hasConfig) continue;
      const runner = detectNestedRunner(paths, dir, candidate.manifest!);
      const add = folderExample(runner, dir);
      const reason =
        !candidate.hasRealTestScript && !candidate.hasConfig
          ? `is a separate JavaScript folder outside workspaces with no test script; to include it, pass ${add}`
          : `is a separate JavaScript project outside workspaces; to include it, pass ${add}`;
      const refusal = `Found a nested JavaScript project with tests in "${dir}" outside workspaces. Name its test command, for example ${add}.`;
      nested.push({
        folder: dir,
        file: candidate.file,
        kind: 'package',
        testFiles,
        hasRealTestScript: candidate.hasRealTestScript,
        hasConfig: candidate.hasConfig,
        runner,
        reason,
        refusal,
      });
      nestedDirs.add(dir);
    } else if (candidate.kind === 'deno') {
      if (testFiles === 0 && !candidate.denoHasTestTask) continue;
      const add = folderExample('deno', dir);
      nested.push({
        folder: dir,
        file: candidate.file,
        kind: 'deno',
        testFiles,
        hasRealTestScript: candidate.denoHasTestTask,
        hasConfig: true,
        runner: 'deno',
        reason: `uses Deno outside workspaces (no preset yet); to include it, pass ${add}`,
        refusal: `Found Deno configuration (${candidate.file}). Temrax has no preset for Deno yet. Name its test command, for example ${add}.`,
      });
      nestedDirs.add(dir);
    } else {
      nested.push({
        folder: dir,
        file: candidate.file,
        kind: 'unreadable',
        testFiles,
        hasRealTestScript: false,
        hasConfig: false,
        runner: 'generic',
        reason: 'is unreadable and could not be checked for tests',
        refusal: `Its ${dir}/package.json is unreadable. Name its test command, for example ${folderExample('generic', dir)}.`,
      });
      nestedDirs.add(dir);
    }
  }

  const githubDirs = [...githubPackageDirs].sort();
  const githubTestCount = new Map<string, number>();
  for (const entry of paths) {
    if (!entry.startsWith('.github/') || /(?:^|\/)node_modules\//u.test(entry)) continue;
    if (!JS_TEST_FILE.test(entry)) continue;
    let bestDir: string | null = null;
    for (const dir of githubDirs) {
      if (entry.startsWith(`${dir}/`) && (bestDir === null || dir.length > bestDir.length)) {
        bestDir = dir;
      }
    }
    if (bestDir !== null) githubTestCount.set(bestDir, (githubTestCount.get(bestDir) ?? 0) + 1);
  }
  const githubNotRun: NotRun[] = [];
  for (const dir of githubDirs) {
    if ((githubTestCount.get(dir) ?? 0) === 0) continue;
    const manifest = readManifest(read, `${dir}/package.json`);
    const runner = manifest ? detectNestedRunner(paths, dir, manifest) : 'generic';
    githubNotRun.push({
      folder: dir,
      file: `${dir}/package.json`,
      reason: `is a .github helper package with tests that Temrax does not run automatically; to include it, pass ${folderExample(runner, dir)}`,
    });
  }

  return { rootDenoRefusal, nested, mainTestFiles, nestedDirs, githubNotRun };
}

/** One-line `temrax init` notes for JavaScript external prerequisites and Java/Gradle overlaps. */
export function javascriptExternalNote(
  configured: readonly TestCommandConfig[],
  paths: readonly string[],
  read: (path: string) => string | null,
): string | null {
  const lines: string[] = [];
  if (configured.some((entry) => /^(?:npm|pnpm|yarn|bun)$/u.test(entry.tool))) {
    const usesDotenv = paths.some(
      (entry) =>
        posix.basename(entry) === 'package.json' &&
        !IGNORED_DIR.test(posix.dirname(entry)) &&
        Object.values(scriptsOf(readManifest(read, entry))).some((value) =>
          /\bdotenv(?:-cli)?\b/u.test(value),
        ),
    );
    const hasServiceConfig = paths.some((entry) =>
      /(?:^|\/)(?:(?:docker-)?compose\.ya?ml|prisma\/schema\.prisma|drizzle\.config\.[cm]?[jt]s)$/u.test(
        entry,
      ),
    );
    if (usesDotenv || hasServiceConfig) {
      lines.push(
        'Some JavaScript test scripts expect an untracked .env file or local database/services and will fail loudly without them.',
      );
    }
  }
  lines.push(...environmentSetupNotes(configured, paths, read));
  lines.push(...javaSetupNotes(configured, paths, read));
  lines.push(...dotnetSetupNotes(configured));
  return lines.length > 0 ? lines.join('\n') : null;
}
