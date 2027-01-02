// Package manager, workspace, manifest, and nested-project helpers for the JavaScript preset
// (`docs/technologies/javascript.md`). Reads tracked files only and never starts processes.
import { posix } from 'node:path';
import type { TestCommandConfig } from '@temrax/schema/config';
import { cmakeSetupNotes } from './cpp.ts';
import { dotnetSetupNotes } from './dotnet.ts';
import { environmentSetupNotes } from './environment-notes.ts';
import { goSetupNotes } from './go.ts';
import { javaSetupNotes } from './java-gradle-settings.ts';
import { secondLanguageJsNotes } from './second-language-js.ts';
import { shellWord } from '../shell-word.ts';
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
  readonly tool: 'turbo' | 'lage' | 'pnpm' | 'npm' | 'bun' | 'lerna' | 'vp';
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
  readonly rootDeps?: ReadonlySet<string>;
  readonly turboRootTasks: ReadonlySet<string>;
  readonly turboTaskDependsOn?: ReadonlyMap<string, readonly string[]>;
  readonly pm?: PackageManager;
  readonly paths?: readonly string[];
  readonly read?: PresetProject['read'];
  readonly notRun?: NotRun[];
  readonly coveredNested?: Set<string>;
  readonly skippedRootScripts?: Set<string>;
}

const SCRIPT_REPORT_HINT =
  'Follow the test script in package.json to the underlying runner and keep your project’s test paths and required preparation or check steps. If it writes JUnit XML to results.xml, use --test-reports "results.xml". If the runner prints plain text or TAP (for example AVA or tap), enable its JUnit XML reporter or use an adapter or wrapper script that writes JUnit XML into {reports}, then pass that command and report path together.';

const OWN_LAUNCHER_LEAD =
  '`test` is a launcher of your own and Temrax cannot tell whether it writes a JUnit XML report it reads; name the test command and report path with --test-command and --test-reports (adding a JUnit XML report option first if it does not write one).';

export const OWN_LAUNCHER_REFUSAL = `${OWN_LAUNCHER_LEAD} ${SCRIPT_REPORT_HINT}`;

export { MAXIMUM_COMMANDS as MAX_COMMANDS } from '../commands/limits.ts';
const EXAMPLES: Readonly<Record<TestRunner, string>> = {
  jest: 'Name its test command, for example --test-command "npx --no-install jest --ci --no-cache --no-watchman --bail=0 --json --outputFile={reports}/jest.json" --test-format jest-json --test-reports "{reports}/jest.json".',
  vitest:
    'Name its test command, for example --test-command "npx --no-install vitest run --reporter=junit --outputFile={reports}/vitest.xml" --test-reports "{reports}/vitest.xml".',
  playwright:
    'Name its test command, for example --test-command "npx --no-install playwright test --reporter=junit" --test-reports stdout.',
  bun: 'Name its test command, for example --test-command "bun test --reporter=junit --reporter-outfile={reports}/bun.xml" --test-reports "{reports}/bun.xml".',
  node: 'Name its test command, for example --test-command "node --test --test-reporter=junit --test-reporter-destination={reports}/node.xml" --test-reports "{reports}/node.xml". Keep your project’s test paths and required preparation or check steps, and check that the report contains your usual tests.',
  mocha:
    'Name its test command, for example --test-command "npx --no-install mocha --reporter xunit --reporter-options output={reports}/mocha.xml" --test-reports "{reports}/mocha.xml".',
};
export const GENERIC_EXAMPLE =
  'Name its test command with --test-command and --test-reports. ' + SCRIPT_REPORT_HINT;
const EXAMPLE = EXAMPLES.jest;
export const refuse = (message: string) => `${message} ${EXAMPLE}`;
export function fitRefusalAdvice(
  message: string,
  runner: TestRunner | 'generic' | null,
  customAdvice?: string | null,
): string {
  if (message === OWN_LAUNCHER_REFUSAL) {
    if (customAdvice && customAdvice !== GENERIC_EXAMPLE) {
      return `${OWN_LAUNCHER_LEAD} ${customAdvice}`;
    }
    return message;
  }
  if (!message.endsWith(` ${EXAMPLE}`)) {
    if (
      customAdvice &&
      customAdvice !== GENERIC_EXAMPLE &&
      message.endsWith('for each package with tests.')
    ) {
      return `${message} ${customAdvice}`;
    }
    return message;
  }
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
    if (text === null) return null;
    const parsed: unknown = JSON.parse(
      posix.basename(path) === 'package.json' ? text.replace(/^\uFEFF/u, '') : text,
    );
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
  purpose: 'setup' | 'installation' | 'external' = 'setup',
): string[] | string {
  const patterns: string[] = [];
  const pnpmYaml = read('pnpm-workspace.yaml');
  if (pnpmYaml !== null) {
    let inPackages = false;
    for (const line of pnpmYaml.split(/\r?\n/u)) {
      const clean = line.replace(/\s+#.*$/u, '').trimEnd();
      if (!clean.trim() || clean.trimStart().startsWith('#')) continue;
      // YAML permits a block sequence at the same indentation as its key.
      if (!/^\s/u.test(clean) && !(inPackages && /^-\s/u.test(clean))) {
        inPackages = /^packages\s*:\s*$/u.test(clean);
        if (/^packages\s*:\s*\[/u.test(clean)) {
          const body = /^packages\s*:\s*\[(.*)\]\s*(?:#.*)?$/u.exec(line)?.[1];
          const items = body === undefined ? null : splitTopLevelItems(body);
          if (!items) {
            return 'Temrax cannot read the inline packages list in pnpm-workspace.yaml, so put each pattern on its own line.';
          }
          for (const item of items) {
            patterns.push(item.replace(/^(['"])(.*)\1$/u, '$2'));
          }
        }
      } else if (inPackages) {
        const entry = /^\s*-\s+(.+)$/u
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
  // Setup skips example projects. A declared member in one of them still
  // participates in Node's installed workspace, including brace patterns.
  function matcher(pattern: string) {
    // Unlike the setup wildcard, a globstar must not consume a leading "..".
    if (purpose === 'external' || (purpose === 'installation' && pattern.includes('{'))) {
      const glob = pattern.replace(/^\.\/|\/+$/gu, '');
      return (dir: string) => posix.matchesGlob(dir, glob);
    }
    const rule = globToRegExp(pattern);
    return (dir: string) => rule.test(dir);
  }
  const include = patterns.filter((pattern) => !pattern.startsWith('!')).map(matcher);
  const exclude = patterns
    .filter((pattern) => pattern.startsWith('!'))
    .map((p) => matcher(p.slice(1)));
  const packageDirs = paths
    .filter((entry) => posix.basename(entry) === 'package.json')
    .map((entry) => posix.dirname(entry));
  const ignored = purpose === 'setup' ? IGNORED_DIR : /(?:^|\/)node_modules(?:\/|$)/u;
  return [...new Set(packageDirs)]
    .filter(
      (dir) =>
        dir !== '.' &&
        !ignored.test(dir) &&
        include.some((matches) => matches(dir)) &&
        !exclude.some((matches) => matches(dir)),
    )
    .sort();
}

type DeclaredPmName = 'npm' | 'pnpm' | 'yarn' | 'bun';

interface DeclaredPmSpec {
  readonly name: DeclaredPmName;
  readonly version: string;
}

const SUPPORTED_PM_NAMES: ReadonlySet<string> = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const SEMVER_NUM =
  'v?(\\d+)(?:\\.(?:\\d+|[xX*])(?:\\.(?:\\d+|[xX*]))?(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z._/-]+={0,2})?)?';
const LOWER_COMPARATOR = new RegExp(`^(?:>=|=|\\^|~>?)?${SEMVER_NUM}$`, 'u');
const STRICT_GREATER_COMPARATOR =
  /^>v?(\d+)(?:\.(?:(\d+)|[xX*])(?:\.(?:\d+|[xX*]))?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z._/-]+={0,2})?)?$/u;
const UPPER_COMPARATOR = new RegExp(`^<=?${SEMVER_NUM}$`, 'u');
const HYPHEN_RANGE = new RegExp(`^${SEMVER_NUM}\\s+-\\s+${SEMVER_NUM}$`, 'u');

function devEnginePackageManagers(root: Manifest | null): {
  readonly entries: readonly DeclaredPmSpec[];
  readonly hasOther: boolean;
} {
  const devEngines = root?.['devEngines'];
  if (!isRecord(devEngines)) return { entries: [], hasOther: false };
  const raw = devEngines['packageManager'];
  const list = Array.isArray(raw) ? raw : isRecord(raw) ? [raw] : [];
  const entries: DeclaredPmSpec[] = [];
  let hasOther = false;
  for (const entry of list) {
    if (!isRecord(entry) || typeof entry['name'] !== 'string') continue;
    const name = entry['name'].trim();
    if (!name) continue;
    if (!SUPPORTED_PM_NAMES.has(name)) {
      hasOther = true;
      continue;
    }
    const version = typeof entry['version'] === 'string' ? entry['version'].trim() : '';
    entries.push({ name: name as DeclaredPmName, version });
  }
  return { entries, hasOther };
}

/**
 * Whether every `||` alternative of a semver version or range requires major >= `minMajor`.
 * Accepts pinned versions, `^`/`~`/`=`/`>=`/`>` comparators, wildcards (`10.x`), pre-release tags,
 * build metadata (`11.9.0+sha512...`), hyphen ranges, and bounded ranges (`>=10.0.0 <12.0.0`).
 */
function versionMajorAtLeast(version: string, minMajor: number): boolean {
  const trimmed = version.trim();
  if (!trimmed) return false;
  for (const branch of trimmed.split('||')) {
    const normalized = branch.trim().replace(/(~>|[<>]=?|=|\^|~)\s+/gu, '$1');
    if (!normalized) return false;
    const hyphen = HYPHEN_RANGE.exec(normalized);
    if (hyphen) {
      if (Number(hyphen[1]) < minMajor) return false;
      continue;
    }
    let branchFloor: number | null = null;
    for (const token of normalized.split(/\s+/u)) {
      const lower = LOWER_COMPARATOR.exec(token);
      if (lower) {
        const floor = Number(lower[1]);
        branchFloor = branchFloor === null ? floor : Math.max(branchFloor, floor);
        continue;
      }
      const strictGreater = STRICT_GREATER_COMPARATOR.exec(token);
      if (strictGreater) {
        // `>M`, `>M.x`, `>M.*` exclude the entire major `M` (`>= (M+1).0.0`);
        // `>M.0` or `>M.0.0` still allow higher minors/patches within major `M`.
        const floor = Number(strictGreater[1]) + (strictGreater[2] === undefined ? 1 : 0);
        branchFloor = branchFloor === null ? floor : Math.max(branchFloor, floor);
        continue;
      }
      if (UPPER_COMPARATOR.test(token)) continue;
      return false;
    }
    if (branchFloor === null || branchFloor < minMajor) return false;
  }
  return true;
}

export function yarnNodeLinker(text: string | null) {
  return /^\s*nodeLinker\s*:\s*['"]?([A-Za-z0-9_-]+)['"]?/mu.exec(text ?? '')?.[1];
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
      readonly disablePnpmDepsVerify?: boolean;
    }
  | string {
  const has = (path: string) => paths.includes(path);
  const lockfiles = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'];
  const rootLocks = lockfiles.filter(has);
  const pnpRefusal = (why: string) =>
    refuse(`${why} Set "nodeLinker: node-modules" in .yarnrc.yml.`);
  const declared = typeof root?.['packageManager'] === 'string' ? root['packageManager'] : '';
  const declaredPmMatch = /^(yarn|pnpm|bun|npm)@(.*)$/u.exec(declared);
  const devEngine = devEnginePackageManagers(root);
  const devEngineNames = [...new Set(devEngine.entries.map((entry) => entry.name))];
  const uniqueDevEnginePm =
    !devEngine.hasOther && devEngineNames.length === 1 ? devEngineNames[0] : undefined;
  const declaredName = (declaredPmMatch?.[1] as DeclaredPmName | undefined) ?? uniqueDevEnginePm;
  const devEngineYarnSpecs = devEngine.entries.filter((entry) => entry.name === 'yarn');

  const resolveYarn = (): { readonly pm: 'yarn1' | 'yarn4' } | { readonly refusal: string } => {
    if (has('.pnp.cjs') || has('.pnp.mjs')) {
      return { refusal: pnpRefusal("Yarn Plug'n'Play is not supported.") };
    }
    if (has('.yarnrc.yml')) {
      const linker = yarnNodeLinker(read('.yarnrc.yml')) ?? 'pnp';
      return linker === 'node-modules'
        ? { pm: 'yarn4' }
        : { refusal: pnpRefusal(`Yarn Berry with nodeLinker "${linker}" is not supported.`) };
    }
    const isBerry =
      (has('yarn.lock') && /^__metadata:\s*$/mu.test(read('yarn.lock') ?? '')) ||
      /^yarn@(?:[2-9]|[1-9]\d+)\./u.test(declared) ||
      (declaredPmMatch === null &&
        devEngineYarnSpecs.length > 0 &&
        devEngineYarnSpecs.every((entry) => versionMajorAtLeast(entry.version, 2))) ||
      paths.some(
        (entry) => entry.startsWith('.yarn/releases/') || entry.startsWith('.yarn/cache/'),
      );
    return isBerry
      ? { refusal: pnpRefusal("Yarn Berry defaults to Plug'n'Play, which is not supported.") }
      : { pm: 'yarn1' };
  };

  let pm: PackageManager;
  if (declaredName === 'yarn') {
    const yarn = resolveYarn();
    if ('refusal' in yarn) return yarn.refusal;
    pm = yarn.pm;
  } else if (declaredName === 'pnpm') {
    pm = 'pnpm';
  } else if (declaredName === 'bun') {
    pm = 'bun';
  } else if (declaredName === 'npm') {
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
      reason:
        has('package-lock.json') &&
        has('pnpm-lock.yaml') &&
        (extra === 'package-lock.json' || extra === 'pnpm-lock.yaml')
          ? 'is a competing lockfile. Keep only the lockfile for the package manager you use'
          : `is a competing lockfile ignored because Temrax uses ${pmLabel}`,
    });
  }
  if (pm === 'npm' && has('package-lock.json') && has('npm-shrinkwrap.json')) {
    ignoredLockfiles.push({
      folder: '.',
      file: 'npm-shrinkwrap.json',
      reason: 'is a competing lockfile. Keep only one of npm-shrinkwrap.json and package-lock.json',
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
  const devEnginePnpmSpecs = devEngine.entries.filter((entry) => entry.name === 'pnpm');
  const pnpmMajorAtLeast = (minMajor: number) =>
    pm === 'pnpm' &&
    (declaredPmMatch !== null
      ? declaredPmMatch[1] === 'pnpm' && versionMajorAtLeast(declaredPmMatch[2]!, minMajor)
      : devEnginePnpmSpecs.length > 0 &&
        devEnginePnpmSpecs.every((entry) => versionMajorAtLeast(entry.version, minMajor)));
  const disablePnpmVersionManage = pnpmMajorAtLeast(10);
  const disablePnpmDepsVerify = pnpmMajorAtLeast(11);
  return {
    pm,
    ignoredLockfiles,
    ...(disablePnpmVersionManage ? { disablePnpmVersionManage: true } : {}),
    ...(disablePnpmDepsVerify ? { disablePnpmDepsVerify: true } : {}),
  };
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

function stripJsonTrailingCommas(text: string): string {
  return text.replace(/,\s*([}\]])/gu, '$1');
}

function readJsoncRecord(
  read: PresetProject['read'],
  path: string,
): Record<string, unknown> | null {
  const raw = read(path);
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(stripJsonTrailingCommas(stripJsonComments(raw)));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeScopeSubpath(scope: string, rel: string): string | null {
  const clean = rel.trim().replaceAll('\\', '/').replace(/^\.\//u, '').replace(/\/+$/u, '');
  if (!clean || clean === '.' || clean.startsWith('/') || /^[A-Za-z]:/u.test(clean)) return null;
  const joined = scope === '.' ? posix.normalize(clean) : posix.normalize(`${scope}/${clean}`);
  if (joined === '.' || joined === '..' || joined.startsWith('../') || joined.startsWith('/')) {
    return null;
  }
  return joined;
}

export interface TsConfigInfo {
  readonly configPath: string;
  readonly outDir: string | null;
  readonly rootDir: string | null;
  readonly noEmit: boolean;
  readonly emitDeclarationOnly: boolean;
  readonly hasReferences: boolean;
}

/**
 * Reads `compilerOptions.outDir`, optional `rootDir`, `noEmit`, `emitDeclarationOnly`, and
 * `references` from a tracked tsconfig file, following relative `"extends"` chains up to 3 hops.
 */
export function readTsConfigFileInfo(
  paths: readonly string[],
  read: PresetProject['read'],
  startPath: string,
): TsConfigInfo | null {
  if (!paths.includes(startPath)) return null;
  let currentPath: string | null = startPath;
  let outDir: string | null = null;
  let rootDir: string | null = null;
  let noEmitFlag: boolean | null = null;
  let emitDeclOnlyFlag: boolean | null = null;
  let hasReferences = false;
  const visited = new Set<string>();

  for (let hop = 0; hop < 4 && currentPath && !visited.has(currentPath); hop += 1) {
    visited.add(currentPath);
    if (!paths.includes(currentPath)) break;
    const obj = readJsoncRecord(read, currentPath);
    if (!obj) break;
    if (hop === 0 && Array.isArray(obj['references']) && obj['references'].length > 0) {
      hasReferences = true;
    }
    const opts = isRecord(obj['compilerOptions']) ? obj['compilerOptions'] : null;
    if (opts) {
      if (outDir === null && typeof opts['outDir'] === 'string' && opts['outDir'].trim()) {
        const clean = opts['outDir']
          .trim()
          .replaceAll('\\', '/')
          .replace(/^\.\//u, '')
          .replace(/\/+$/u, '');
        if (clean && clean !== '.' && !clean.startsWith('..') && !clean.startsWith('/')) {
          outDir = clean;
        }
      }
      if (rootDir === null && typeof opts['rootDir'] === 'string' && opts['rootDir'].trim()) {
        rootDir = opts['rootDir']
          .trim()
          .replaceAll('\\', '/')
          .replace(/^\.\//u, '')
          .replace(/\/+$/u, '');
      }
      if (noEmitFlag === null && typeof opts['noEmit'] === 'boolean') {
        noEmitFlag = opts['noEmit'];
      }
      if (emitDeclOnlyFlag === null && typeof opts['emitDeclarationOnly'] === 'boolean') {
        emitDeclOnlyFlag = opts['emitDeclarationOnly'];
      }
    }
    const rawExt = obj['extends'];
    const ext =
      typeof rawExt === 'string'
        ? rawExt.trim()
        : Array.isArray(rawExt) && typeof rawExt[rawExt.length - 1] === 'string'
          ? (rawExt[rawExt.length - 1] as string).trim()
          : null;
    if (!ext || !ext.startsWith('.')) break;
    const dir = posix.dirname(currentPath);
    let next = posix.normalize(dir === '.' ? ext : `${dir}/${ext}`);
    if (!next.endsWith('.json') && paths.includes(`${next}.json`)) next = `${next}.json`;
    currentPath = next;
  }

  return {
    configPath: startPath,
    outDir,
    rootDir,
    noEmit: Boolean(noEmitFlag),
    emitDeclarationOnly: Boolean(emitDeclOnlyFlag),
    hasReferences,
  };
}

/** Reads `<scope>/tsconfig.json` via `readTsConfigFileInfo`. */
export function readTsConfigInfo(
  paths: readonly string[],
  read: PresetProject['read'],
  scope: string,
): TsConfigInfo | null {
  return readTsConfigFileInfo(
    paths,
    read,
    scope === '.' ? 'tsconfig.json' : `${scope}/tsconfig.json`,
  );
}

export function readTsConfigOutDir(
  paths: readonly string[],
  read: PresetProject['read'],
  scope: string,
): { readonly outDir: string; readonly rootDir: string | null } | null {
  const info = readTsConfigInfo(paths, read, scope);
  return info?.outDir ? { outDir: info.outDir, rootDir: info.rootDir } : null;
}

function findMochaConfigPath(
  paths: readonly string[],
  scope: string,
  explicitConfig: string | null,
): string | null {
  if (explicitConfig) {
    return scope === '.' ? explicitConfig : posix.normalize(`${scope}/${explicitConfig}`);
  }
  let dir = scope;
  while (true) {
    const local = findConfigFile(paths, dir, MOCHA_CONFIG);
    if (local) return dir === '.' ? local : posix.normalize(`${dir}/${local}`);
    if (dir === '.' || dir === '/') break;
    const parent = posix.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/** Extracts static `spec` patterns from `.mocharc.*` or `package.json#mocha`. */
export function readMochaSpecs(
  read: PresetProject['read'],
  paths: readonly string[],
  scope: string,
  manifest: Manifest | null,
  explicitConfig: string | null,
): string[] {
  const fromValue = (value: unknown): string[] => {
    if (typeof value === 'string' && value.trim()) return [value.trim()];
    if (Array.isArray(value)) {
      return value.filter(
        (item): item is string => typeof item === 'string' && item.trim().length > 0,
      );
    }
    return [];
  };
  const fullPath = findMochaConfigPath(paths, scope, explicitConfig);
  if (fullPath) {
    const text = read(fullPath);
    if (text !== null) {
      if (/\.jsonc?$/iu.test(fullPath)) {
        const parsed = readJsoncRecord(read, fullPath);
        if (parsed) {
          const found = fromValue(parsed['spec']);
          if (found.length > 0) return found;
        }
      } else if (/\.ya?ml$/iu.test(fullPath)) {
        const specs: string[] = [];
        let inSpec = false;
        for (const rawLine of text.split(/\r?\n/u)) {
          const line = rawLine.replace(/\s+#.*$/u, '').trimEnd();
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) continue;
          if (inSpec) {
            const item = /^-\s+(.+)$/u.exec(trimmed);
            if (item) {
              const val = item[1]!.trim().replace(/^(['"])(.*)\1$/u, '$2');
              if (val) specs.push(val);
              continue;
            }
            inSpec = false;
          }
          const match = /^['"]?spec['"]?\s*:\s*(.*)$/u.exec(trimmed);
          if (match) {
            const rhs = match[1]!.trim();
            if (!rhs) {
              inSpec = true;
            } else {
              const val = rhs.replace(/^(['"])(.*)\1$/u, '$2');
              if (val) specs.push(val);
            }
          }
        }
        if (specs.length > 0) return specs;
      } else {
        const stripped = stripJsComments(text);
        const arrayMatch = /(?:^|[{,\s])['"]?spec['"]?\s*:\s*\[([^\]]*)\]/mu.exec(stripped);
        if (arrayMatch) {
          const items: string[] = [];
          for (const str of arrayMatch[1]!.matchAll(/(['"])([^'"]+)\1/gu)) {
            items.push(str[2]!);
          }
          if (items.length > 0) return items;
        }
        const strMatch = /(?:^|[{,\s])['"]?spec['"]?\s*:\s*(['"])([^'"]+)\1/mu.exec(stripped);
        if (strMatch) return [strMatch[2]!];
      }
    }
  }
  const pkgMocha = manifest?.['mocha'];
  if (isRecord(pkgMocha)) return fromValue(pkgMocha['spec']);
  return [];
}

/** Extracts static compiled path patterns (`roots`, `rootDir`, `testMatch`) from Jest config. */
export function readJestCompiledRoots(
  read: PresetProject['read'],
  paths: readonly string[],
  scope: string,
  manifest: Manifest | null,
  explicitConfig: string | null,
): string[] {
  const cleanRoot = (raw: string) =>
    raw
      .trim()
      .replace(/^<rootDir>\//u, '')
      .replace(/^\.\//u, '');
  const extractFromObj = (obj: Record<string, unknown>): string[] => {
    const out: string[] = [];
    if (typeof obj['rootDir'] === 'string' && obj['rootDir'].trim()) {
      out.push(cleanRoot(obj['rootDir']));
    }
    for (const key of ['roots', 'testMatch']) {
      const val = obj[key];
      if (Array.isArray(val)) {
        for (const item of val) {
          if (typeof item === 'string' && item.trim()) out.push(cleanRoot(item));
        }
      }
    }
    return out;
  };
  const cfgName = explicitConfig ?? findConfigFile(paths, scope, JEST_CONFIG);
  if (cfgName) {
    const fullPath = scope === '.' ? cfgName : posix.normalize(`${scope}/${cfgName}`);
    const text = read(fullPath);
    if (text !== null) {
      if (/\.json$/iu.test(fullPath)) {
        const parsed = readJsoncRecord(read, fullPath);
        if (parsed) return extractFromObj(parsed);
      } else {
        const stripped = stripJsComments(text);
        const out: string[] = [];
        const rootDir = /(?:^|[{,\s])['"]?rootDir['"]?\s*:\s*(['"])([^'"]+)\1/mu.exec(stripped);
        if (rootDir) out.push(cleanRoot(rootDir[2]!));
        for (const key of ['roots', 'testMatch']) {
          const arr = new RegExp(
            `(?:^|[{,\\s])['"]?${key}['"]?\\s*:\\s*\\[([^\\]]*)\\]`,
            'mu',
          ).exec(stripped);
          if (arr) {
            for (const m of arr[1]!.matchAll(/(['"])([^'"]+)\1/gu)) {
              out.push(cleanRoot(m[2]!));
            }
          }
        }
        return out;
      }
    }
  }
  if (isRecord(manifest?.['jest'])) return extractFromObj(manifest['jest']);
  return [];
}

const STANDARD_COMPILED_DIR = /^(?:out|dist|lib|build|compiled|\.build|cjs|esm)$/u;

function literalPrefixOfPattern(pattern: string): string | null {
  const clean = pattern.trim().replaceAll('\\', '/').replace(/^\.\//u, '');
  if (!clean || clean.startsWith('/') || clean.startsWith('..') || clean.startsWith('!')) {
    return null;
  }
  const segments = clean.split('/');
  const literal: string[] = [];
  for (const seg of segments) {
    if (!seg || /[*?[\]{}()@+]/u.test(seg)) break;
    literal.push(seg);
  }
  if (literal.length === 0) return null;
  return literal.join('/');
}

export interface NonEmittingTscInfo {
  readonly setting: 'noEmit' | 'emitDeclarationOnly' | 'noEmit and emitDeclarationOnly';
  readonly configPath: string | null;
  readonly hookScript: string;
}

type BuildCheckResult =
  | { readonly kind: 'emits' }
  | { readonly kind: 'non-emitting'; readonly info: NonEmittingTscInfo }
  | { readonly kind: 'none' };

interface TsBuildContext {
  readonly paths: readonly string[];
  readonly read: PresetProject['read'];
  readonly scope: string;
}

function tokenizeCommandLink(link: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < link.length; i += 1) {
    const ch = link[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/u.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

function resolveTsConfigArg(scope: string, arg: string, paths: readonly string[]): string | null {
  const clean = arg.trim().replaceAll('\\', '/');
  if (!clean || clean.startsWith('/')) return null;
  const joined = scope === '.' ? posix.normalize(clean) : posix.normalize(`${scope}/${clean}`);
  if (joined === '.') return paths.includes('tsconfig.json') ? 'tsconfig.json' : null;
  if (paths.includes(joined)) return joined;
  if (paths.includes(`${joined}/tsconfig.json`)) return `${joined}/tsconfig.json`;
  return null;
}

function formatNonEmittingSetting(
  noEmit: boolean,
  emitDeclarationOnly: boolean,
): NonEmittingTscInfo['setting'] {
  if (noEmit && emitDeclarationOnly) return 'noEmit and emitDeclarationOnly';
  return noEmit ? 'noEmit' : 'emitDeclarationOnly';
}

function findTscInvocationArgs(tokens: readonly string[]): readonly string[] | null {
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(tok)) {
      i += 1;
      continue;
    }
    const base = posix.basename(tok.replaceAll('\\', '/')).toLowerCase();
    if (base === 'cross-env' || base === 'env') {
      i += 1;
      continue;
    }
    if (base === 'npx' || base === 'bunx') {
      i += 1;
      while (i < tokens.length && tokens[i]!.startsWith('-')) i += 1;
      continue;
    }
    if (base === 'pnpm' || base === 'yarn' || base === 'bun') {
      const next = tokens[i + 1]?.toLowerCase();
      if (next === 'exec' || next === 'dlx') {
        i += 2;
        continue;
      }
      if (next === 'tsc' || next === 'vue-tsc') {
        return tokens.slice(i + 2);
      }
      return null;
    }
    if (base === 'node' && i + 1 < tokens.length) {
      const targetBase = posix.basename(tokens[i + 1]!.replaceAll('\\', '/')).toLowerCase();
      if (targetBase === 'tsc' || targetBase === 'tsc.js') return tokens.slice(i + 2);
      return null;
    }
    if (base === 'tsc' || base === 'tsc.cmd' || base === 'vue-tsc') {
      return tokens.slice(i + 1);
    }
    return null;
  }
  return null;
}

function evaluateTscLink(link: string, hookScript: string, ctx: TsBuildContext): BuildCheckResult {
  const tokens = tokenizeCommandLink(link);
  const args = findTscInvocationArgs(tokens);
  if (args === null) return { kind: 'none' };

  const isBuildMode = args.some((arg) => {
    const lower = arg.toLowerCase();
    return lower === '-b' || lower === '--build';
  });
  if (isBuildMode) {
    const projectArgs: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      const lower = arg.toLowerCase();
      if (lower === '--locale') {
        i += 1;
        continue;
      }
      if (arg.startsWith('-')) continue;
      projectArgs.push(arg);
    }
    const resolvedPaths =
      projectArgs.length > 0
        ? projectArgs.map((arg) => resolveTsConfigArg(ctx.scope, arg, ctx.paths))
        : [ctx.scope === '.' ? 'tsconfig.json' : `${ctx.scope}/tsconfig.json`];
    let firstBlocked: TsConfigInfo | null = null;
    for (const cfgPath of resolvedPaths) {
      if (!cfgPath) return { kind: 'emits' };
      const cfg = readTsConfigFileInfo(ctx.paths, ctx.read, cfgPath);
      if (!cfg || cfg.hasReferences || (!cfg.noEmit && !cfg.emitDeclarationOnly)) {
        return { kind: 'emits' };
      }
      if (!firstBlocked) firstBlocked = cfg;
    }
    if (firstBlocked) {
      return {
        kind: 'non-emitting',
        info: {
          setting: formatNonEmittingSetting(firstBlocked.noEmit, firstBlocked.emitDeclarationOnly),
          configPath: firstBlocked.configPath,
          hookScript,
        },
      };
    }
    return { kind: 'emits' };
  }

  // Real `tsc` uses case-insensitive option names, space-separated lowercase `true`/`false`
  // boolean arguments (last wins), and rejects `=` syntax like `--noEmit=false` (TS5023).
  let cliNoEmit: boolean | null = null;
  let cliEmitDeclOnly: boolean | null = null;
  let projectArg: string | null = null;
  let hasExplicitTsFiles = false;
  let invalidEqualsOpt: 'noEmit' | 'emitDeclarationOnly' | null = null;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    const lower = arg.toLowerCase();
    if (lower === '--noemit') {
      const next = args[i + 1];
      if (next === 'true') {
        cliNoEmit = true;
        i += 1;
      } else if (next === 'false') {
        cliNoEmit = false;
        i += 1;
      } else {
        cliNoEmit = true;
      }
    } else if (lower === '--emitdeclarationonly') {
      const next = args[i + 1];
      if (next === 'true') {
        cliEmitDeclOnly = true;
        i += 1;
      } else if (next === 'false') {
        cliEmitDeclOnly = false;
        i += 1;
      } else {
        cliEmitDeclOnly = true;
      }
    } else if (lower.startsWith('--noemit=')) {
      invalidEqualsOpt = 'noEmit';
    } else if (lower.startsWith('--emitdeclarationonly=')) {
      invalidEqualsOpt = 'emitDeclarationOnly';
    } else if (lower === '-p' || lower === '--project') {
      if (i + 1 < args.length) {
        projectArg = args[i + 1]!;
        i += 1;
      }
    } else if (!arg.startsWith('-') && /\.[cm]?tsx?$/iu.test(arg)) {
      hasExplicitTsFiles = true;
    }
  }

  if (invalidEqualsOpt !== null) {
    return {
      kind: 'non-emitting',
      info: { setting: invalidEqualsOpt, configPath: null, hookScript },
    };
  }

  let cfg: TsConfigInfo | null = null;
  if (projectArg !== null) {
    const resolved = resolveTsConfigArg(ctx.scope, projectArg, ctx.paths);
    cfg = resolved ? readTsConfigFileInfo(ctx.paths, ctx.read, resolved) : null;
  } else if (!hasExplicitTsFiles) {
    cfg = readTsConfigInfo(ctx.paths, ctx.read, ctx.scope);
  }

  const effNoEmit = cliNoEmit !== null ? cliNoEmit : (cfg?.noEmit ?? false);
  const effDeclOnly =
    cliEmitDeclOnly !== null ? cliEmitDeclOnly : (cfg?.emitDeclarationOnly ?? false);
  if (!effNoEmit && !effDeclOnly) return { kind: 'emits' };

  const fromConfig =
    (effNoEmit && cliNoEmit === null && Boolean(cfg?.noEmit)) ||
    (effDeclOnly && cliEmitDeclOnly === null && Boolean(cfg?.emitDeclarationOnly));
  return {
    kind: 'non-emitting',
    info: {
      setting: formatNonEmittingSetting(effNoEmit, effDeclOnly),
      configPath: fromConfig ? cfg!.configPath : null,
      hookScript,
    },
  };
}

function commandLinkRunsBuild(
  rawLink: string,
  selfKey: string,
  hookScript: string,
  scripts: Readonly<Record<string, string>>,
  depth: number,
  ctx: TsBuildContext,
): BuildCheckResult {
  if (depth > 3) return { kind: 'none' };
  const link = rawLink.trim();
  if (!link) return { kind: 'none' };

  const tscResult = evaluateTscLink(link, hookScript, ctx);
  if (tscResult.kind === 'emits') return tscResult;

  if (
    /\b(?:tsup|tsdown|esbuild|rollup|rolldown|webpack|swc|babel|vite\s+build|next\s+build)\b/u.test(
      link,
    )
  ) {
    return { kind: 'emits' };
  }

  let nonEmitting: NonEmittingTscInfo | null =
    tscResult.kind === 'non-emitting' ? tscResult.info : null;

  for (const m of link.matchAll(
    /\b(?:(?:npm|pnpm|yarn|bun)\s+run\s+|(?:yarn|pnpm)\s+)([A-Za-z0-9:_-]+)/gu,
  )) {
    const target = m[1]!;
    if (
      target === selfKey ||
      target === 'exec' ||
      target === 'dlx' ||
      target === 'run' ||
      !Object.hasOwn(scripts, target)
    ) {
      continue;
    }
    const sub = scriptRunsBuild(target, hookScript, scripts, depth + 1, ctx);
    if (sub.kind === 'emits') return sub;
    if (sub.kind === 'non-emitting' && !nonEmitting) nonEmitting = sub.info;
  }
  for (const m of link.matchAll(/\b(?:npm-run-all2?|run-[sp])\s+([^\n&|;]+)/gu)) {
    for (const token of m[1]!.trim().split(/\s+/u)) {
      if (token.startsWith('-') || token === selfKey) continue;
      if (!Object.hasOwn(scripts, token)) continue;
      const sub = scriptRunsBuild(token, hookScript, scripts, depth + 1, ctx);
      if (sub.kind === 'emits') return sub;
      if (sub.kind === 'non-emitting' && !nonEmitting) nonEmitting = sub.info;
    }
  }
  return nonEmitting ? { kind: 'non-emitting', info: nonEmitting } : { kind: 'none' };
}

function scriptRunsBuild(
  key: string,
  hookScript: string,
  scripts: Readonly<Record<string, string>>,
  depth: number,
  ctx: TsBuildContext,
): BuildCheckResult {
  if (depth > 3) return { kind: 'none' };
  const val = scripts[key];
  if (!val) return { kind: 'none' };
  let nonEmitting: NonEmittingTscInfo | null = null;
  for (const link of val.split(/\s*(?:&&|;)\s*/u)) {
    const res = commandLinkRunsBuild(link, key, hookScript, scripts, depth, ctx);
    if (res.kind === 'emits') return res;
    if (res.kind === 'non-emitting' && !nonEmitting) nonEmitting = res.info;
  }
  return nonEmitting ? { kind: 'non-emitting', info: nonEmitting } : { kind: 'none' };
}

function inspectBuildBeforeRunner(
  scriptKey: string | undefined,
  scripts: Readonly<Record<string, string>>,
  ctx: TsBuildContext,
): BuildCheckResult {
  if (!scriptKey) return { kind: 'none' };
  let nonEmitting: NonEmittingTscInfo | null = null;
  const preKey = `pre${scriptKey}`;
  if (Object.hasOwn(scripts, preKey)) {
    const preRes = scriptRunsBuild(preKey, preKey, scripts, 0, ctx);
    if (preRes.kind === 'emits') return preRes;
    if (preRes.kind === 'non-emitting') nonEmitting = preRes.info;
  }
  const raw = scripts[scriptKey];
  if (raw && raw.includes('&&')) {
    const beforeLast = raw.slice(0, raw.lastIndexOf('&&'));
    for (const link of beforeLast.split(/\s*(?:&&|;)\s*/u)) {
      const res = commandLinkRunsBuild(link, scriptKey, scriptKey, scripts, 0, ctx);
      if (res.kind === 'emits') return res;
      if (res.kind === 'non-emitting' && !nonEmitting) nonEmitting = res.info;
    }
  }
  return nonEmitting ? { kind: 'non-emitting', info: nonEmitting } : { kind: 'none' };
}

function pickProjectBuildCommand(
  pm: PackageManager,
  scopeScripts: Readonly<Record<string, string>>,
  rootScripts: Readonly<Record<string, string>>,
  paths: readonly string[],
  read: PresetProject['read'],
  scope: string,
  tsInfo: TsConfigInfo | null,
): string {
  const pmRun = (scriptName: string) =>
    pm === 'yarn1' || pm === 'yarn4' ? `yarn ${scriptName}` : `${pm} run ${scriptName}`;
  const isCleanBuildScript = (
    name: string,
    scripts: Readonly<Record<string, string>>,
    scriptScope: string,
  ) => {
    const val = scripts[name];
    if (!val) return false;
    if (RUNNER_MENTION.test(val) || /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b/u.test(val)) {
      return false;
    }
    return (
      scriptRunsBuild(name, name, scripts, 0, { paths, read, scope: scriptScope }).kind === 'emits'
    );
  };
  const preferred = ['compile', 'build:compile', '_build:compile', 'build:ts', 'build'];
  for (const name of preferred) {
    if (isCleanBuildScript(name, rootScripts, '.')) return pmRun(name);
  }
  for (const name of preferred) {
    if (isCleanBuildScript(name, scopeScripts, scope)) return pmRun(name);
  }
  if (tsInfo) {
    const overrides: string[] = [];
    if (tsInfo.noEmit) overrides.push('--noEmit false');
    if (tsInfo.emitDeclarationOnly) overrides.push('--emitDeclarationOnly false');
    return overrides.length > 0 ? `npx tsc ${overrides.join(' ')}` : 'npx tsc';
  }
  return pmRun('build');
}

export interface UnbuiltCompiledTargetInfo {
  readonly scope: string;
  readonly compiledDir: string;
  readonly pattern: string;
  readonly scriptKey: string | undefined;
  readonly buildCommand: string;
  readonly nonEmitting?: NonEmittingTscInfo;
}

/**
 * Detects when a Mocha, Node (`node --test`), or Jest target points at an untracked compiled
 * output folder (such as `out/`, `lib/`, `dist/`, or `tsconfig.json`'s `outDir`) with no build
 * step in `pre<script>` or before the runner.
 */
export function findUnbuiltCompiledTarget(
  target: PlannedTarget,
  pm: PackageManager,
  paths: readonly string[],
  read: PresetProject['read'],
  root: Manifest | null,
  memberMap: ReadonlyMap<string, WorkspaceMember>,
  nodePositionals: readonly string[],
  scopeAlreadyBuilt: ReadonlySet<string>,
): UnbuiltCompiledTargetInfo | null {
  if (target.runner !== 'mocha' && target.runner !== 'node' && target.runner !== 'jest') {
    return null;
  }
  const manifest = target.scope === '.' ? root : (memberMap.get(target.scope)?.manifest ?? null);
  const scripts = scriptsOf(manifest);
  const rootScripts = scriptsOf(root);
  const directFallback = target.runner === 'node' && Boolean(target.nodePositional);
  const tsInfo = readTsConfigInfo(paths, read, target.scope);
  const tsOutDir = tsInfo?.outDir ?? null;

  const buildCheck = directFallback
    ? ({ kind: 'none' } as const)
    : inspectBuildBeforeRunner(target.scriptKey, scripts, { paths, read, scope: target.scope });
  if (buildCheck.kind === 'emits') return null;
  if (scopeAlreadyBuilt.has(target.scope)) return null;

  const patterns: string[] = [];
  const args = target.args ?? [];
  if (target.runner === 'mocha') {
    for (let i = 0; i < args.length; i += 1) {
      const token = args[i]!;
      if (token.startsWith('-')) {
        const [flag, inline] = splitFlag(token);
        if (flag === '--spec') {
          const val = inline ?? args[++i];
          if (val) patterns.push(val);
        } else if (
          inline === undefined &&
          /^-(?:r|-require|R|-reporter|O|-reporter-options?|t|-timeout|s|-slow|g|-grep|f|-fgrep|u|-ui|j|-jobs|-config|-file|-extension|-node-option|-retries|-globals|-ignore|-exclude|-loader|-import|-package)$/u.test(
            flag,
          )
        ) {
          i += 1;
        }
        continue;
      }
      patterns.push(token);
    }
    if (patterns.length === 0) {
      patterns.push(...readMochaSpecs(read, paths, target.scope, manifest, configArgFrom(args)));
    }
  } else if (target.runner === 'node') {
    patterns.push(...nodePositionals);
  } else if (target.runner === 'jest') {
    for (let i = 0; i < args.length; i += 1) {
      const token = args[i]!;
      if (token.startsWith('-')) {
        const [flag, inline] = splitFlag(token);
        if (
          inline === undefined &&
          /^-(?:c|-config|t|-testNamePattern|-testPathPattern|-testPathIgnorePatterns|-testRegex|-projects?|-selectProjects|-reporter|-outputFile|-rootDir|-roots|-maxWorkers|w)$/u.test(
            flag,
          )
        ) {
          i += 1;
        }
        continue;
      }
      patterns.push(token);
    }
    if (patterns.length === 0) {
      patterns.push(
        ...readJestCompiledRoots(read, paths, target.scope, manifest, configArgFrom(args)),
      );
    }
  }
  if (patterns.length === 0) return null;

  const scopePrefix = target.scope === '.' ? '' : `${target.scope}/`;
  const hasTsFiles =
    tsInfo !== null ||
    paths.some(
      (p) =>
        p.startsWith(scopePrefix) &&
        !IGNORED_DIR.test(posix.dirname(p)) &&
        /\.[cm]?tsx?$/u.test(p) &&
        !/\.d\.[cm]?ts$/u.test(p),
    );
  if (!hasTsFiles) return null;

  for (const pattern of patterns) {
    // Skip patterns explicitly targeting TypeScript source files (e.g. `./scripts/desktop/lib/*.test.ts`).
    if (/\.[cm]?tsx?$/u.test(pattern)) continue;
    const prefix = literalPrefixOfPattern(pattern);
    if (!prefix) continue;
    const firstSeg = prefix.split('/')[0]!;
    const matchesTsOutDir =
      tsOutDir !== null && (prefix === tsOutDir || prefix.startsWith(`${tsOutDir}/`));
    const matchesStandardDir = STANDARD_COMPILED_DIR.test(firstSeg);
    if (!matchesTsOutDir && !matchesStandardDir) continue;

    const compiledRootRel = matchesTsOutDir && tsOutDir ? tsOutDir : prefix;
    const compiledFull = normalizeScopeSubpath(target.scope, compiledRootRel);
    if (!compiledFull) continue;
    const cleanPattern = pattern.trim().replaceAll('\\', '/').replace(/^\.\//u, '');
    const isGlobPattern = /[*?[\]{}]/u.test(cleanPattern);
    const patternRx = isGlobPattern ? globToRegExp(cleanPattern) : null;
    const hasTrackedMatch = paths.some((p) => {
      if (target.scope !== '.' && !p.startsWith(scopePrefix)) return false;
      const rel = target.scope === '.' ? p : p.slice(scopePrefix.length);
      if (patternRx) return patternRx.test(rel);
      // Explicit tracked file (e.g. `mocha lib/checks.js`) counts directly; directory targets require a test file.
      if (rel === cleanPattern) return true;
      return (
        rel.startsWith(`${cleanPattern}/`) && /\.[cm]?jsx?$/u.test(rel) && JS_TEST_FILE.test(rel)
      );
    });
    if (hasTrackedMatch) continue;

    return {
      scope: target.scope,
      compiledDir: compiledFull,
      pattern,
      scriptKey: target.scriptKey,
      buildCommand: pickProjectBuildCommand(
        pm,
        scripts,
        rootScripts,
        paths,
        read,
        target.scope,
        tsInfo,
      ),
      ...(buildCheck.kind === 'non-emitting' ? { nonEmitting: buildCheck.info } : {}),
    };
  }
  return null;
}

/** Whether a planned target already runs a build step before its runner in `scope`. */
export function targetBuildsScope(
  target: PlannedTarget,
  paths: readonly string[],
  read: PresetProject['read'],
  root: Manifest | null,
  memberMap: ReadonlyMap<string, WorkspaceMember>,
): boolean {
  if (target.runner === 'node' && Boolean(target.nodePositional)) return false;
  const manifest = target.scope === '.' ? root : (memberMap.get(target.scope)?.manifest ?? null);
  return (
    inspectBuildBeforeRunner(target.scriptKey, scriptsOf(manifest), {
      paths,
      read,
      scope: target.scope,
    }).kind === 'emits'
  );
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

interface VitestConfigSummary {
  readonly includes: readonly string[] | null;
  readonly environment: string | null;
  readonly root: string | null;
  readonly dir: string | null;
  readonly testNamePattern: string | null;
  readonly hasExclude: boolean;
  readonly hasProjects: boolean;
  readonly hasUnsafeOverride: boolean;
  readonly mergedBase: string | null;
}

function resolveRelativeJsConfig(
  fromFile: string,
  specifier: string,
  paths: readonly string[],
): string | null {
  const dir = posix.dirname(fromFile);
  const raw = posix.normalize(dir === '.' ? specifier : `${dir}/${specifier}`);
  if (raw === '.' || raw === '..' || raw.startsWith('../')) return null;
  if (paths.includes(raw)) return raw;
  const stem = raw.replace(/\.(?:[cm]?js)$/u, '');
  const extensions = ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'];
  for (const base of stem === raw ? [raw] : [raw, stem]) {
    for (const ext of extensions) {
      const candidate = `${base}.${ext}`;
      if (paths.includes(candidate)) return candidate;
    }
  }
  return null;
}

function parseStaticLiteralValue(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const quoted = /^(['"])([^'"]*)\1$/u.exec(raw);
  if (quoted) return quoted[2]!;
  return '__dynamic__';
}

function hasTopLevelSpread(objectLiteral: string): boolean {
  const inner = objectLiteral.slice(1, -1);
  const items = splitTopLevelItems(inner);
  if (items === null) return true;
  return items.some((item) => item.startsWith('...'));
}

function parseStaticMergeConfig(
  configPath: string,
  stripped: string,
  paths: readonly string[],
): { readonly base: string; readonly outerObject: string } | null {
  const mergeMatch = /\bexport\s+default\s+mergeConfig\s*\(/u.exec(stripped);
  if (!mergeMatch) return null;
  const openParen = mergeMatch.index + mergeMatch[0].length - 1;
  const callBody = extractBalancedDelim(stripped, openParen, '(', ')');
  if (callBody === null) return null;
  const args = splitTopLevelItems(callBody);
  if (!args || args.length < 2) return null;
  const baseArg = args[0]!.trim();
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(baseArg)) return null;
  const escaped = baseArg.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const importMatch =
    new RegExp(`\\bimport\\s+${escaped}\\s+from\\s+['"](\\.\\.?/[^'"]+)['"]`, 'u').exec(stripped) ??
    new RegExp(
      `\\b(?:const|let|var)\\s+${escaped}\\s*=\\s*require\\(\\s*['"](\\.\\.?/[^'"]+)['"]\\s*\\)`,
      'u',
    ).exec(stripped);
  if (!importMatch) return null;
  const resolved = resolveRelativeJsConfig(configPath, importMatch[1]!, paths);
  if (!resolved || resolved === configPath) return null;

  // Only allow statically known inline object / defineConfig({ ... }) overrides as the second arg;
  // an identifier variable (e.g. `mergeConfig(base, narrow)`) or function call is opaque.
  const overrideArg = args[1]!.trim();
  let outerObject: string | null = null;
  if (overrideArg.startsWith('{') && overrideArg.endsWith('}')) {
    outerObject = overrideArg;
  } else {
    const defineMatch = /^defineConfig\s*\(\s*(\{[\s\S]*\})\s*\)$/u.exec(overrideArg);
    if (defineMatch) outerObject = defineMatch[1]!;
  }
  if (!outerObject) return null;
  return { base: resolved, outerObject };
}

function extractVitestOuterObject(stripped: string): string | null {
  const anchors = [
    ...stripped.matchAll(/\bexport\s+default\s+defineConfig\s*\(\s*\{/gu),
    ...stripped.matchAll(/\bexport\s+default\s*\{/gu),
  ];
  for (let index = anchors.length - 1; index >= 0; index -= 1) {
    const match = anchors[index]!;
    const openBrace = match.index + match[0].length - 1;
    const body = extractBalancedDelim(stripped, openBrace, '{', '}');
    if (body !== null) return `{${body}}`;
  }
  return null;
}

function parseStaticStringArray(raw: string | undefined): readonly string[] | null {
  if (!raw || !raw.startsWith('[') || !raw.endsWith(']')) return null;
  const items = splitTopLevelItems(raw.slice(1, -1));
  if (!items || items.length === 0) return null;
  const values: string[] = [];
  for (const item of items) {
    const quoted = /^(['"])([^'"]+)\1$/u.exec(item);
    if (!quoted) return null;
    values.push(quoted[2]!);
  }
  return values;
}

function summarizeVitestObject(
  outerObject: string,
  mergedBase: string | null,
): VitestConfigSummary | null {
  if (hasTopLevelSpread(outerObject)) return null;
  const outer = extractTopLevelProps(outerObject);
  if (!outer) return null;
  const outerRoot = parseStaticLiteralValue(outer.get('root'));
  const rawTest = outer.get('test');
  if (rawTest === undefined) {
    return {
      includes: null,
      environment: null,
      root: outerRoot,
      dir: null,
      testNamePattern: null,
      hasExclude: false,
      hasProjects: false,
      hasUnsafeOverride: outerRoot !== null,
      mergedBase,
    };
  }
  if (!rawTest.startsWith('{') || !rawTest.endsWith('}') || hasTopLevelSpread(rawTest)) {
    return null;
  }
  const testProps = extractTopLevelProps(rawTest);
  if (!testProps) return null;
  const hasProjects = testProps.has('projects') || testProps.has('workspace');
  const hasExclude = testProps.has('exclude');
  const testRoot = parseStaticLiteralValue(testProps.get('root'));
  const root = testRoot ?? outerRoot;
  const dir = parseStaticLiteralValue(testProps.get('dir'));
  const testNamePattern = parseStaticLiteralValue(testProps.get('testNamePattern'));
  const environment = parseStaticLiteralValue(testProps.get('environment'));
  const hasUnsafeOverride =
    testProps.has('includeSource') ||
    testProps.has('typecheck') ||
    testProps.has('browser') ||
    (testProps.has('include') && parseStaticStringArray(testProps.get('include')) === null);
  const includes = parseStaticStringArray(testProps.get('include'));
  return {
    includes,
    environment,
    root,
    dir,
    testNamePattern,
    hasExclude,
    hasProjects,
    hasUnsafeOverride,
    mergedBase,
  };
}

function vitestConfigSummary(
  configPath: string,
  paths: readonly string[],
  read: (path: string) => string | null,
): VitestConfigSummary | null {
  const text = read(configPath);
  if (text === null) return null;
  const stripped = stripJsComments(text);
  if (/\bmergeConfig\s*\(/u.test(stripped)) {
    const merged = parseStaticMergeConfig(configPath, stripped, paths);
    if (!merged) return null;
    return summarizeVitestObject(merged.outerObject, merged.base);
  }
  const outerObject = extractVitestOuterObject(stripped);
  if (!outerObject) return null;
  return summarizeVitestObject(outerObject, null);
}

function normalizeGlobPattern(pattern: string): string {
  return pattern.replace(/^\.\//u, '');
}

function normalizeRootOption(value: string | null): string | null {
  if (value === null || value === '__dynamic__') return value;
  const norm = posix.normalize(value.replace(/^\.\//u, '').replace(/\/+$/u, ''));
  return norm === '.' || norm === '' ? null : norm;
}

function sameOptionalLiteral(one: string | null, two: string | null): boolean {
  if (one === '__dynamic__' || two === '__dynamic__') return false;
  return one === two;
}

/** Whether `supersetPath` extends `basePath` via a statically safe `mergeConfig` in the same test environment. */
export function vitestConfigExtends(
  supersetPath: string,
  basePath: string,
  paths: readonly string[],
  read: (path: string) => string | null,
): boolean {
  if (supersetPath === basePath) return false;
  const sup = vitestConfigSummary(supersetPath, paths, read);
  const base = vitestConfigSummary(basePath, paths, read);
  if (!sup || !base || sup.mergedBase !== basePath) return false;
  if (sup.hasProjects || base.hasProjects || sup.hasExclude || sup.hasUnsafeOverride) return false;
  if (base.hasUnsafeOverride) return false;
  if (
    sup.root !== null &&
    !sameOptionalLiteral(normalizeRootOption(sup.root), normalizeRootOption(base.root))
  ) {
    return false;
  }
  if (
    sup.dir !== null &&
    !sameOptionalLiteral(normalizeRootOption(sup.dir), normalizeRootOption(base.dir))
  ) {
    return false;
  }
  if (
    sup.testNamePattern !== null &&
    !sameOptionalLiteral(sup.testNamePattern, base.testNamePattern)
  ) {
    return false;
  }
  if (sup.environment === '__dynamic__' || base.environment === '__dynamic__') return false;
  return sup.environment === null || sup.environment === (base.environment ?? 'node');
}

/** Whether `existingPath` statically covers every test matched by `candidatePath` in the same environment and selection. */
export function vitestConfigCovers(
  existingPath: string,
  candidatePath: string,
  paths: readonly string[],
  read: (path: string) => string | null,
): boolean {
  if (existingPath === candidatePath) return true;
  if (vitestConfigExtends(existingPath, candidatePath, paths, read)) return true;
  const existing = vitestConfigSummary(existingPath, paths, read);
  const candidate = vitestConfigSummary(candidatePath, paths, read);
  if (!existing || !candidate) return false;
  if (
    existing.hasProjects ||
    candidate.hasProjects ||
    existing.hasUnsafeOverride ||
    candidate.hasUnsafeOverride ||
    candidate.mergedBase !== null
  ) {
    return false;
  }
  if (existing.hasExclude) return false;
  const base = existing.mergedBase ? vitestConfigSummary(existing.mergedBase, paths, read) : null;
  if (base && (base.hasProjects || base.hasExclude || base.hasUnsafeOverride)) return false;
  const existingEnv = existing.environment ?? base?.environment ?? 'node';
  const candidateEnv = candidate.environment ?? 'node';
  if (
    existingEnv === '__dynamic__' ||
    candidateEnv === '__dynamic__' ||
    existingEnv !== candidateEnv
  )
    return false;
  const existingRoot = normalizeRootOption(existing.root ?? base?.root ?? null);
  const candidateRoot = normalizeRootOption(candidate.root);
  if (!sameOptionalLiteral(existingRoot, candidateRoot)) return false;
  const existingDir = normalizeRootOption(existing.dir ?? base?.dir ?? null);
  const candidateDir = normalizeRootOption(candidate.dir);
  if (!sameOptionalLiteral(existingDir, candidateDir)) return false;
  const existingPattern = existing.testNamePattern ?? base?.testNamePattern ?? null;
  if (!sameOptionalLiteral(existingPattern, candidate.testNamePattern)) return false;
  if (!candidate.includes || candidate.includes.length === 0) return false;
  const existingIncludes = [...(existing.includes ?? []), ...(base?.includes ?? [])].map(
    normalizeGlobPattern,
  );
  if (existingIncludes.length === 0) return false;
  return candidate.includes.every((pattern) => {
    const norm = normalizeGlobPattern(pattern);
    return existingIncludes.some(
      (covered) =>
        covered === norm || (!/[*?[\]{}]/u.test(norm) && globToRegExp(covered).test(norm)),
    );
  });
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
  const together =
    'a command, report, format and folder for every suite in one setup ("." for the root). Naming only this folder can replace the root tests.';
  const word = shellWord(dir);
  if (word === null) return `${together} Give the path to ${dir} with --test-folder`;
  const options =
    runner === 'generic'
      ? '--test-command "<command>" --test-reports "<path>"'
      : RUNNER_FLAG_EXAMPLES[runner];
  return `${together} An example for this folder is ${options} --test-folder ${word}`;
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
        rootDenoRefusal ??= `Found Deno configuration (${entry}). Temrax has no preset for Deno yet. Name its test command, for example ${RUNNER_FLAG_EXAMPLES.deno}. If ${entry} is only for publishing, pass your actual test command and report path instead (include Deno tests if you run them).`;
      } else if (!denoFiles.has(dir)) {
        denoFiles.set(dir, entry);
      }
      continue;
    }
    if (posix.basename(entry) === 'package.json') {
      if (dir !== '.' && !memberSet.has(dir)) packageDirs.add(dir);
    }
  }

  // Configuration and lock files only affect their immediate package. Keep tree order.
  const localFiles = new Map<string, string[]>();
  for (const entry of paths) {
    const dir = posix.dirname(entry);
    if (!packageDirs.has(dir) && !githubPackageDirs.has(dir)) continue;
    const list = localFiles.get(dir);
    if (list) list.push(entry);
    else localFiles.set(dir, [entry]);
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
    const files = localFiles.get(dir)!;
    if (isBarePackageMarker(manifest, files, dir)) continue;
    const hasRealTest = isRealTestScript(scriptsOf(manifest)['test']);
    if (insideTests && !hasRealTest) continue;
    const hasConfig = Boolean(
      findConfigFile(files, dir, JEST_CONFIG) ||
      findConfigFile(files, dir, VITEST_CONFIG) ||
      findConfigFile(files, dir, PLAYWRIGHT_CONFIG) ||
      files.includes(`${dir}/bunfig.toml`),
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
      const runner = detectNestedRunner(localFiles.get(dir)!, dir, candidate.manifest!);
      const add = folderExample(runner, dir);
      const reason =
        !candidate.hasRealTestScript && !candidate.hasConfig
          ? `is a separate JavaScript folder outside workspaces with no test script; to include it, pass ${add}`
          : `is a separate JavaScript project outside workspaces; to include it, pass ${add}`;
      const refusal = `Found a nested JavaScript project with tests in "${dir}" outside workspaces. Pass ${add}.`;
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
        refusal: `Found Deno configuration (${candidate.file}). Temrax has no preset for Deno yet. Pass ${add}.`,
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
        refusal: `Its ${dir}/package.json is unreadable. Pass ${folderExample('generic', dir)}.`,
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
    const runner = manifest ? detectNestedRunner(localFiles.get(dir)!, dir, manifest) : 'generic';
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
  lines.push(...goSetupNotes(configured, paths, read));
  lines.push(...secondLanguageJsNotes(configured, paths, read));
  lines.push(...cmakeSetupNotes(configured, paths));
  return lines.length > 0 ? lines.join('\n') : null;
}

/** The scripts that a note is about. A note can mention others, so its text does not tell. */
const scriptsOfNote = new WeakMap<NotRun, readonly string[]>();
export function aboutScript(keys: readonly string[], note: NotRun): NotRun {
  scriptsOfNote.set(note, keys);
  return note;
}
export function keysOfNote(note: NotRun): readonly string[] {
  return scriptsOfNote.get(note) ?? [];
}

/** True whether or not a configured command calls the script, so nobody has to find that out. */
export const NO_COMMAND_OF_ITS_OWN =
  'without a configured command. What a configured command already calls is not missing';
/** Notes that only name scripts of a folder in which a command runs. */
export const onlyNames = new WeakSet<NotRun>();
