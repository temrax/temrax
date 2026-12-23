// Package manager, workspace, manifest, and nested-project helpers for the JavaScript preset
// (`docs/technologies/javascript.md`). Reads tracked files only and never starts processes.
import { posix } from 'node:path';
import type { TestCommandConfig } from '@temrax/schema/config';
import { javaSetupNotes } from './java-gradle-settings.ts';
import type { PresetProject } from './types.ts';

export type PackageManager = 'npm' | 'pnpm' | 'yarn1' | 'yarn4' | 'bun';
export type TestRunner = 'jest' | 'vitest' | 'playwright' | 'bun' | 'node';
export type Manifest = Readonly<Record<string, unknown>>;

export interface WorkspaceMember {
  readonly folder: string;
  readonly name: string | null;
  readonly manifest: Manifest;
  readonly deps: ReadonlySet<string>;
  readonly jestConfig?: string;
  readonly vitestConfig?: string;
  readonly playwrightConfig?: string;
}

export interface ScriptFilter {
  readonly negated: boolean;
  readonly expr: string;
}

export interface TaskRunnerSpec {
  readonly tool: 'turbo' | 'lage' | 'pnpm';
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
  /(?:^|\/)(?:\.github|node_modules|vendor|third_party|testdata|fixtures|examples?|samples?|docs)(?:\/|$)/u;
export const JEST_CONFIG = /^jest\.config\.(?:[cm]?[jt]s|json)$/u;
export const VITEST_CONFIG = /^vitest\.(?:config|workspace)\.(?:[cm]?[jt]s|json)$/u;
export const PLAYWRIGHT_CONFIG = /^playwright(?:-ct)?\.config\.[cm]?[jt]s$/u;
export const JS_TEST_FILE = /(?:^|\/)(?:.+[._](?:test|spec)|__tests__\/[^/]+)\.[cm]?[jt]sx?$/u;
export const RUNNER_MENTION =
  /\b(?:jest|vitest|playwright|mocha|ava|cypress|karma|jasmine|tap|uvu|tape|qunit|nightwatch|testcafe|codeceptjs|bun\s+test|node\s+[^\n]*--test)\b/u;
export const NON_TEST_SCRIPT =
  /^(?:build|compile|bundle|typecheck|type-check|check-types|types|lint|format|fmt|prettier|eslint|biome|oxlint|clean|codegen|generate|prisma:generate|db:generate)(?:[:_-].*)?$|^test:(?:typecheck|types|lint|code|other|format|check|style)$/u;
export const UNSUPPORTED_RUNNERS = [
  'mocha',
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
): { pm: PackageManager } | string {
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
    return { pm: 'pnpm' };
  }
  return { pm: 'npm' };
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
      findConfigFile(paths, dir, PLAYWRIGHT_CONFIG);
    if (
      isRealTestScript(testScript) ||
      runnerDeps.some((name) => deps.has(name)) ||
      hasConfig ||
      paths.includes(`${dir}/bunfig.toml`) ||
      findJsTestFile(paths, `${dir}/`)
    ) {
      return refuse(`Found a nested JavaScript project with tests in "${dir}" outside workspaces.`);
    }
  }
  return null;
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
  lines.push(...javaSetupNotes(configured, paths, read));
  return lines.length > 0 ? lines.join('\n') : null;
}
