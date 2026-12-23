// Package manager, workspace, manifest, and nested-project helpers for the JavaScript preset
// (`docs/technologies/javascript.md`). Reads tracked files only and never starts processes.
import { posix } from 'node:path';
import type { TestCommandConfig } from '@temrax/schema/config';
import type { PresetProject } from './types.ts';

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
  readonly tool: 'turbo' | 'lage' | 'pnpm' | 'bun';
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
  readonly coverage?: boolean;
  readonly config?: string;
  readonly projects?: readonly string[];
}

export interface ScriptContext {
  readonly members: readonly WorkspaceMember[];
  readonly rootScripts: Readonly<Record<string, string>>;
  readonly turboRootTasks: ReadonlySet<string>;
}

export const MAX_COMMANDS = 32;
const EXAMPLES: Readonly<Record<TestRunner, string>> = {
  jest: 'Name its test command, for example --test-command "npx --no-install jest --ci --no-cache --no-watchman --json --outputFile={reports}/jest.json" --test-format jest-json --test-reports "{reports}/jest.json".',
  vitest:
    'Name its test command, for example --test-command "npx --no-install vitest run --reporter=junit --outputFile={reports}/vitest.xml" --test-reports "{reports}/vitest.xml".',
  playwright:
    'Name its test command, for example --test-command "npx --no-install playwright test --reporter=junit" --test-reports stdout.',
  bun: 'Name its test command, for example --test-command "bun test --reporter=junit --reporter-outfile={reports}/bun.xml" --test-reports "{reports}/bun.xml".',
  node: 'Name its test command, for example --test-command "node --test --test-reporter=junit --test-reporter-destination={reports}/node.xml" --test-reports "{reports}/node.xml".',
  mocha:
    'Name its test command, for example --test-command "npx --no-install mocha --reporter xunit --reporter-options output={reports}/mocha.xml" --test-reports "{reports}/mocha.xml".',
};
const GENERIC_EXAMPLE = 'Name its test command with --test-command and --test-reports.';
const EXAMPLE = EXAMPLES.jest;
export const refuse = (message: string) => `${message} ${EXAMPLE}`;
export function fitRefusalAdvice(message: string, runner: TestRunner | 'generic' | null): string {
  if (!message.endsWith(` ${EXAMPLE}`) || runner === null || runner === 'jest') return message;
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
  /(?:^|\/)(?:node_modules|vendor|third_party|testdata|fixtures|examples?|samples?|docs)(?:\/|$)/u;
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
export const NON_TEST_SCRIPT =
  /^(?:build|compile|bundle|typecheck|type-check|check-types|types|lint|format|fmt|prettier|eslint|biome|oxlint|clean|codegen|generate|prisma:generate|db:generate)(?:[:_-].*)?$|^test:(?:typecheck|types|lint|code|other|format|check|style)$/u;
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
): { pm: PackageManager; disablePnpmVersionManage?: boolean } | string {
  const has = (path: string) => paths.includes(path);
  const lockfiles = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'];
  const rootLocks = lockfiles.filter(has);
  if (rootLocks.length > 1) return refuse(`Competing lockfiles found (${rootLocks.join(', ')}).`);
  if (has('package-lock.json') && (has('npm-shrinkwrap.json') || has('pnpm-workspace.yaml'))) {
    return refuse('Competing lockfiles or package manager files found.');
  }
  for (const member of members) {
    const extra = lockfiles.find((name) => name !== rootLocks[0] && has(`${member}/${name}`));
    if (extra) return refuse(`Competing lockfile "${member}/${extra}" found in workspace.`);
  }
  const pnpRefusal = (why: string) =>
    refuse(`${why} Set "nodeLinker: node-modules" in .yarnrc.yml.`);
  if (has('.pnp.cjs') || has('.pnp.mjs')) return pnpRefusal("Yarn Plug'n'Play is not supported.");

  const declared = typeof root?.['packageManager'] === 'string' ? root['packageManager'] : '';
  if (rootLocks[0] === 'yarn.lock' || /^yarn@/u.test(declared)) {
    if (has('.yarnrc.yml')) {
      const match = /^\s*nodeLinker\s*:\s*['"]?([A-Za-z0-9_-]+)['"]?/mu.exec(
        read('.yarnrc.yml') ?? '',
      );
      const linker = match?.[1] ?? 'pnp';
      return linker === 'node-modules'
        ? { pm: 'yarn4' }
        : pnpRefusal(`Yarn Berry with nodeLinker "${linker}" is not supported.`);
    }
    const isBerry =
      (has('yarn.lock') && /^__metadata:\s*$/mu.test(read('yarn.lock') ?? '')) ||
      /^yarn@(?:[2-9]|[1-9]\d+)\./u.test(declared) ||
      paths.some(
        (entry) => entry.startsWith('.yarn/releases/') || entry.startsWith('.yarn/cache/'),
      );
    return isBerry
      ? pnpRefusal("Yarn Berry defaults to Plug'n'Play, which is not supported.")
      : { pm: 'yarn1' };
  }
  if (rootLocks[0]?.startsWith('bun.') || has('bunfig.toml') || /^bun@/u.test(declared)) {
    return { pm: 'bun' };
  }
  if (rootLocks[0] === 'pnpm-lock.yaml' || has('pnpm-workspace.yaml') || /^pnpm@/u.test(declared)) {
    const major = /^pnpm@(\d+)\./u.exec(declared)?.[1];
    const disablePnpmVersionManage = major !== undefined && Number(major) >= 10;
    return disablePnpmVersionManage
      ? { pm: 'pnpm', disablePnpmVersionManage: true }
      : { pm: 'pnpm' };
  }
  return { pm: 'npm' };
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
  const found = explicitConfig ?? findConfigFile(paths, scope, MOCHA_CONFIG);
  if (!found) return null;
  const fullPath = scope === '.' ? found : posix.normalize(`${scope}/${found}`);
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
      if (/^watch\s*:\s*true$/iu.test(line)) {
        return refuse(`Mocha configuration in "${fullPath}" enables watch mode.`);
      }
      if (
        /^(?:dry-run|dryRun|pass-on-failing-test-suite|passOnFailingTestSuite)\s*:\s*true$/iu.test(
          line,
        )
      ) {
        return refuse(
          `Mocha configuration in "${fullPath}" sets a flag that contradicts a single run.`,
        );
      }
      if (/^(?:reporter-options?|reporterOptions?)\s*:/u.test(line)) {
        return refuse(
          `Mocha configuration in "${fullPath}" sets reporter options that can conflict with Temrax's xunit report.`,
        );
      }
      const reporterMatch = /^reporter\s*:\s*(.*)$/u.exec(line);
      if (reporterMatch) {
        const value = reporterMatch[1]!.trim().replace(/^(['"])(.*)\1$/u, '$2');
        if (!value || !MOCHA_BUILTIN_REPORTERS.has(value.toLowerCase())) {
          return refuse(`Mocha configuration in "${fullPath}" sets custom reporter "${value}".`);
        }
      }
    }
    return null;
  }
  // JS / CJS / MJS config: statically reject watch, contradicting flags, reporter options, or
  // non-builtin / dynamic reporter settings.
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
  readonly unitProjects: readonly string[];
  readonly browserProjects: readonly string[];
}

/** Extracts top-level named projects and browser-enabled projects from a Vitest config. */
export function vitestProjectInfo(configText: string | null): VitestProjectInfo {
  if (!configText) {
    return { hasBrowserProject: false, unitProjects: [], browserProjects: [] };
  }
  const hasBrowser =
    /\bbrowser\s*:\s*\{[\s\S]*?\benabled\s*:\s*true\b/u.test(configText) ||
    /\bprovider\s*:\s*playwright\s*\(/u.test(configText);
  if (!hasBrowser) {
    return { hasBrowserProject: false, unitProjects: [], browserProjects: [] };
  }
  const projectsStart = /(?:^|[{,\s])['"]?projects['"]?\s*:\s*\[/mu.exec(configText);
  if (!projectsStart) {
    return { hasBrowserProject: true, unitProjects: [], browserProjects: [] };
  }
  // Walk top-level `{ ... }` blocks inside `projects: [ ... ]` to classify each named project.
  const unitProjects: string[] = [];
  const browserProjects: string[] = [];
  let index = projectsStart.index + projectsStart[0].length;
  let bracketDepth = 1;
  let braceDepth = 0;
  let blockStart = -1;
  let quote: '"' | "'" | '`' | null = null;
  let escaped = false;
  for (; index < configText.length && bracketDepth > 0; index += 1) {
    const ch = configText[index]!;
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && configText[index + 1] === '/') {
      while (index < configText.length && configText[index] !== '\n') index += 1;
      continue;
    }
    if (ch === '/' && configText[index + 1] === '*') {
      index += 2;
      while (
        index < configText.length &&
        !(configText[index] === '*' && configText[index + 1] === '/')
      ) {
        index += 1;
      }
      index += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth -= 1;
    else if (ch === '{') {
      if (bracketDepth === 1 && braceDepth === 0) blockStart = index;
      braceDepth += 1;
    } else if (ch === '}') {
      braceDepth -= 1;
      if (bracketDepth === 1 && braceDepth === 0 && blockStart !== -1) {
        const block = configText.slice(blockStart, index + 1);
        const name = /(?:^|[{,\s])['"]?name['"]?\s*:\s*['"]([^'"]+)['"]/mu.exec(block)?.[1];
        if (name) {
          const isBrowser =
            /\bbrowser\s*:\s*\{[\s\S]*?\benabled\s*:\s*true\b/u.test(block) ||
            /\bprovider\s*:\s*playwright\s*\(/u.test(block);
          if (isBrowser) browserProjects.push(name);
          else if (!/^e2e(?:[-_]|$)/iu.test(name)) unitProjects.push(name);
        }
        blockStart = -1;
      }
    }
  }
  return { hasBrowserProject: true, unitProjects, browserProjects };
}

export function nestedProjectProblem(
  paths: readonly string[],
  read: PresetProject['read'],
  members: readonly string[],
): string | null {
  const memberSet = new Set(members);
  const nestedDirs = new Set<string>();
  for (const entry of paths) {
    if (IGNORED_DIR.test(posix.dirname(entry))) continue;
    if (/(?:^|\/)deno\.jsonc?$/u.test(entry) && !/(?:^|\/)(?:tests?|__tests__)\//u.test(entry)) {
      return `Found Deno configuration (${entry}). Temrax has no preset for Deno yet. Name its test command, for example --test-command "deno test --junit-path={reports}/deno.xml" --test-reports "{reports}/deno.xml".`;
    }
    if (posix.basename(entry) === 'package.json') {
      const dir = posix.dirname(entry);
      if (dir !== '.' && !memberSet.has(dir)) nestedDirs.add(dir);
    }
  }
  const runnerDeps = ['jest', 'vitest', '@playwright/test', ...UNSUPPORTED_RUNNERS];
  for (const dir of [...nestedDirs].sort()) {
    const insideTests = /(?:^|\/)(?:tests?|__tests__)\//u.test(`${dir}/`);
    const manifest = readManifest(read, `${dir}/package.json`);
    if (!manifest) {
      if (!insideTests) return refuse(`Its ${dir}/package.json is unreadable.`);
      continue;
    }
    const testScript = scriptsOf(manifest)['test'];
    if (insideTests) {
      if (isRealTestScript(testScript)) {
        return refuse(`Found a nested JavaScript project with tests in "${dir}".`);
      }
      continue;
    }
    const deps = dependenciesOf(manifest);
    const hasConfig =
      findConfigFile(paths, dir, JEST_CONFIG) ||
      findConfigFile(paths, dir, VITEST_CONFIG) ||
      findConfigFile(paths, dir, PLAYWRIGHT_CONFIG) ||
      findConfigFile(paths, dir, MOCHA_CONFIG) ||
      manifest['mocha'] !== undefined;
    if (
      isRealTestScript(testScript) ||
      runnerDeps.some((name) => deps.has(name)) ||
      deps.has('mocha') ||
      hasConfig ||
      paths.includes(`${dir}/bunfig.toml`) ||
      findJsTestFile(paths, `${dir}/`)
    ) {
      return refuse(`Found a nested JavaScript project with tests in "${dir}" outside workspaces.`);
    }
  }
  return null;
}

/** One-line `temrax init` note when JavaScript test scripts expect `.env` or local services. */
export function javascriptExternalNote(
  configured: readonly TestCommandConfig[],
  paths: readonly string[],
  read: (path: string) => string | null,
): string | null {
  if (!configured.some((entry) => /^(?:npm|pnpm|yarn|bun)$/u.test(entry.tool))) return null;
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
  return usesDotenv || hasServiceConfig
    ? 'Some JavaScript test scripts expect an untracked .env file or local database/services and will fail loudly without them.'
    : null;
}
