// JavaScript and TypeScript (`docs/technologies/javascript.md`): Jest, Yarn Classic and Yarn Berry
// (`nodeLinker: node-modules`), Bun (`bun test` and Bun workspaces), Playwright alongside them,
// and JavaScript/TypeScript beside other technologies. Working npm and pnpm projects keep the
// standard Node adapter (`keepAdapter: true`) when no extra command words or per-member setups are
// needed. Any discovered test project, runner, script, configuration, or test file that this preset
// cannot run faithfully is refused with its path rather than dropped in silence.
import { posix } from 'node:path';
import { commandWords } from '../commands/command-line.ts';
import type { PresetAnswer, PresetCommand, PresetProject } from './types.ts';

export const title = 'JavaScript';
export const markers = ['package.json', 'bun.lock', 'bun.lockb', 'bunfig.toml'];

type PackageManager = 'npm-or-pnpm' | 'yarn' | 'bun';
type Runner = 'jest' | 'vitest' | 'playwright' | 'bun' | 'node';
type Manifest = Readonly<Record<string, unknown>>;

const example =
  'Name its test command, for example --test-command "npx --no-install jest --ci --no-cache --no-watchman --json --outputFile={reports}/jest.json" --test-format jest-json --test-reports "{reports}/jest.json".';
const unsupportedRunners = [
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
] as const;

const ignoredNested =
  /(?:^|\/)(?:node_modules|vendor|third_party|testdata|fixtures|examples?|samples?|docs)\//u;
const underTestFolder = /(?:^|\/)(?:tests?|__tests__)\//u;
/** A project in `test` or `tests`, or one folder below. Setup names it as `passedOver`. */
const namedBySetup = /(?:^|\/)tests?(?:\/[^/]+)?$/u;
const ignoredWorkspace =
  /(?:^|\/)(?:node_modules|vendor|third_party|testdata|fixtures|examples?|samples?|docs)(?:\/|$)/u;
const jestConfigFile = /^jest\.config\.(?:[cm]?[jt]s|json)$/u;
const vitestConfigFile = /^vitest\.(?:config|workspace)\.(?:[cm]?[jt]s|json)$/u;
const playwrightConfigFile = /^playwright(?:-ct)?\.config\.[cm]?[jt]s$/u;
const denoConfigFile = /(?:^|\/)deno\.jsonc?$/u;
const bunTestFile = /(?:^|\/)(?:.+[._](?:test|spec))\.[cm]?[jt]sx?$/u;
const jsTestFile = /(?:^|\/)(?:.+[._](?:test|spec)|__tests__\/[^/]+)\.[cm]?[jt]sx?$/u;
const runnerMention =
  /\b(?:jest|vitest|playwright|mocha|ava|cypress|karma|jasmine|tap|uvu|tape|qunit|nightwatch|testcafe|codeceptjs|bun\s+test|node\s+[^\n]*--test)\b/u;
const vitestNonTestSubcommands = new Set(['bench', 'typecheck', 'list', 'init', 'related', 'dev']);
const reservedName = /^(?:|con|prn|aux|nul|com[0-9]|lpt[0-9])$/u;
const extraTestScriptKey = /^test[:_-]/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readManifest(
  read: PresetProject['read'],
  path: string,
): { readonly outcome: 'read'; readonly manifest: Manifest } | { readonly outcome: 'unreadable' } {
  const text = read(path);
  if (text === null) return { outcome: 'unreadable' };
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? { outcome: 'read', manifest: parsed } : { outcome: 'unreadable' };
  } catch {
    return { outcome: 'unreadable' };
  }
}

function dependenciesOf(manifest: Manifest | null): ReadonlySet<string> {
  const names = new Set<string>();
  if (manifest === null) return names;
  for (const field of ['dependencies', 'devDependencies']) {
    const entries = manifest[field];
    if (!isRecord(entries)) continue;
    for (const name of Object.keys(entries)) names.add(name);
  }
  return names;
}

function scriptsOf(manifest: Manifest | null): Readonly<Record<string, string>> {
  const scripts = manifest?.['scripts'];
  if (!isRecord(scripts)) return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(scripts)) {
    if (typeof value === 'string') result[key] = value.trim();
  }
  return result;
}

function scriptOf(manifest: Manifest | null): string | undefined {
  return scriptsOf(manifest)['test'];
}

function isRealTestScript(script: string | undefined): script is string {
  return script !== undefined && script.length > 0 && !/no test specified/u.test(script);
}

function uniqueCommandName(base: string, detail: string | null, used: Set<string>): string {
  const raw = detail === null ? base : `${base}-${detail}`;
  let clean = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  if (!/^[a-z]/u.test(clean)) clean = `js-${clean}`;
  clean = clean.slice(0, 28).replace(/-+$/u, '');
  if (reservedName.test(clean)) clean = `${base}-tests`.slice(0, 28).replace(/-+$/u, '');
  let candidate = clean;
  for (let index = 2; used.has(candidate); index += 1) {
    const suffix = `-${index}`;
    const head = clean.slice(0, 32 - suffix.length).replace(/-+$/u, '');
    candidate = `${head}${suffix}`;
  }
  used.add(candidate);
  return candidate;
}

function pnpmWorkspacePatterns(text: string): readonly string[] {
  const patterns: string[] = [];
  let inPackages = false;
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.replace(/\s+#.*$/u, '').trimEnd();
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    if (!/^\s/u.test(line)) {
      inPackages = /^packages\s*:\s*$/u.test(line);
      continue;
    }
    if (!inPackages) continue;
    const item = /^\s+-\s+(.+)$/u.exec(line);
    if (!item) continue;
    const value = item[1]!.trim().replace(/^(['"])(.*)\1$/u, '$2');
    if (value.length > 0) patterns.push(value);
  }
  return patterns;
}

function workspacePatterns(
  manifest: Manifest | null,
  read: PresetProject['read'],
): readonly string[] {
  const field = manifest?.['workspaces'];
  if (Array.isArray(field))
    return field.filter((entry): entry is string => typeof entry === 'string');
  if (isRecord(field) && Array.isArray(field['packages']))
    return field['packages'].filter((entry): entry is string => typeof entry === 'string');
  const pnpm = read('pnpm-workspace.yaml');
  return pnpm === null ? [] : pnpmWorkspacePatterns(pnpm);
}

function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replace(/^\.\/|\/+$/gu, '');
  const escaped = normalized
    .split('/')
    .map((segment) =>
      segment === '**'
        ? '(?:[^/]+/)*[^/]+'
        : segment
            .split('*')
            .map((part) => part.replace(/[\\^$.+?()[\]{}|]/gu, '\\$&'))
            .join('[^/]*'),
    )
    .join('/');
  return new RegExp(`^${escaped}$`, 'u');
}

function workspaceFolders(
  paths: readonly string[],
  read: PresetProject['read'],
  rootManifest: Manifest | null,
): readonly string[] {
  const raw = workspacePatterns(rootManifest, read);
  if (raw.length === 0) return [];
  const include = raw.filter((pattern) => !pattern.startsWith('!')).map(globToRegExp);
  const exclude = raw
    .filter((pattern) => pattern.startsWith('!'))
    .map((pattern) => globToRegExp(pattern.slice(1)));
  const folders = new Set<string>();
  for (const path of paths) {
    if (posix.basename(path) !== 'package.json') continue;
    const folder = posix.dirname(path);
    if (folder === '.' || ignoredWorkspace.test(folder)) continue;
    if (
      include.some((pattern) => pattern.test(folder)) &&
      !exclude.some((pattern) => pattern.test(folder))
    )
      folders.add(folder);
  }
  return [...folders].sort();
}

function yarnLinkerFromRc(text: string): string | null {
  for (const raw of text.split(/\r?\n/u)) {
    const match = /^\s*nodeLinker\s*:\s*['"]?([A-Za-z0-9_-]+)['"]?\s*(?:#.*)?$/u.exec(raw);
    if (match) return match[1]!;
  }
  return null;
}

type PackageManagerResult =
  | { readonly outcome: 'found'; readonly manager: PackageManager }
  | { readonly outcome: 'refused'; readonly message: string };

function classifyPackageManager(
  paths: readonly string[],
  read: PresetProject['read'],
  rootManifest: Manifest | null,
  members: readonly string[],
): PackageManagerResult {
  const found = (manager: PackageManager): PackageManagerResult => ({ outcome: 'found', manager });
  const refused = (message: string): PackageManagerResult => ({ outcome: 'refused', message });
  const tracked = new Set(paths);
  const lockNames = [
    'package-lock.json',
    'pnpm-lock.yaml',
    'yarn.lock',
    'bun.lock',
    'bun.lockb',
  ] as const;
  const rootLocks = lockNames.filter((name) => tracked.has(name));
  if (rootLocks.length > 1)
    return refused(
      `Competing lockfiles found (${rootLocks.join(', ')}). Keep one package manager lockfile. ${example}`,
    );
  if (tracked.has('package-lock.json') && tracked.has('npm-shrinkwrap.json'))
    return refused(
      `Competing lockfiles found (package-lock.json, npm-shrinkwrap.json). ${example}`,
    );
  if (tracked.has('package-lock.json') && tracked.has('pnpm-workspace.yaml'))
    return refused(
      `Competing package manager files found (package-lock.json, pnpm-workspace.yaml). ${example}`,
    );

  const rootLock = rootLocks[0];
  for (const member of members) {
    const foreign = lockNames.find((name) => name !== rootLock && tracked.has(`${member}/${name}`));
    if (foreign !== undefined)
      return refused(`Competing lockfile "${member}/${foreign}" found in workspace. ${example}`);
  }

  if (tracked.has('.pnp.cjs') || tracked.has('.pnp.mjs'))
    return refused(
      `Yarn Plug'n'Play is not supported. Set "nodeLinker: node-modules" in .yarnrc.yml, or configure the test command manually. ${example}`,
    );

  const declaredManager =
    typeof rootManifest?.['packageManager'] === 'string' ? rootManifest['packageManager'] : '';
  if (rootLock === 'yarn.lock' || /^yarn@/u.test(declaredManager)) {
    const yarnRc = tracked.has('.yarnrc.yml') ? read('.yarnrc.yml') : null;
    if (tracked.has('.yarnrc.yml')) {
      const linker = yarnRc === null ? null : yarnLinkerFromRc(yarnRc);
      if (linker !== 'node-modules')
        return refused(
          `Yarn Berry with nodeLinker "${linker ?? 'pnp'}" is not supported. Set "nodeLinker: node-modules" in .yarnrc.yml, or configure the test command manually. ${example}`,
        );
      return found('yarn');
    }
    const lockText = tracked.has('yarn.lock') ? read('yarn.lock') : null;
    const isBerry =
      (lockText !== null && /^__metadata:\s*$/mu.test(lockText)) ||
      /^yarn@(?:[2-9]|[1-9]\d+)\./u.test(declaredManager) ||
      paths.some((path) => path.startsWith('.yarn/releases/') || path.startsWith('.yarn/cache/'));
    if (isBerry)
      return refused(
        `Yarn Berry defaults to Plug'n'Play, which is not supported. Set "nodeLinker: node-modules" in .yarnrc.yml, or configure the test command manually. ${example}`,
      );
    return found('yarn');
  }

  if (
    rootLock === 'bun.lock' ||
    rootLock === 'bun.lockb' ||
    tracked.has('bunfig.toml') ||
    /^bun@/u.test(declaredManager)
  )
    return found('bun');

  return found('npm-or-pnpm');
}

function bunfigSetsJunit(text: string): boolean {
  let section = '';
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.replace(/\s+#.*$/u, '').trim();
    if (!line || line.startsWith('#')) continue;
    const header = /^\[([^\]]+)\]$/u.exec(line);
    if (header) {
      section = header[1]!.trim();
      continue;
    }
    if (section === 'test.reporter' && /^junit\s*=/u.test(line)) return true;
    if (section === 'test' && /^reporter\.junit\s*=/u.test(line)) return true;
  }
  return false;
}

function bunfigHasTestSection(text: string): boolean {
  return /^\s*\[test(?:\.|\])/mu.test(text);
}

function filesInFolder(paths: readonly string[], folder: string): readonly string[] {
  if (folder === '.') return paths.filter((path) => !path.includes('/'));
  const prefix = `${folder}/`;
  return paths
    .filter((path) => path.startsWith(prefix) && !path.slice(prefix.length).includes('/'))
    .map((path) => path.slice(prefix.length));
}

type ParsedScript =
  | { readonly kind: 'shell' }
  | { readonly kind: 'unsupported'; readonly runner: string }
  | { readonly kind: 'unknown' }
  | {
      readonly kind: 'runner';
      readonly runner: Runner;
      readonly args: readonly string[];
      readonly stripped: boolean;
      readonly conflict: string | null;
    };

function filterRunnerArgs(
  rawArgs: readonly string[],
  dropBool: ReadonlySet<string>,
  dropWithValue: ReadonlySet<string>,
  conflictOf: (arg: string) => string | null,
): {
  readonly args: readonly string[];
  readonly stripped: boolean;
  readonly conflict: string | null;
} {
  const args: string[] = [];
  let stripped = false;
  for (let index = 0; index < rawArgs.length; index += 1) {
    const arg = rawArgs[index]!;
    const conflict = conflictOf(arg);
    if (conflict !== null) return { args: [], stripped, conflict };
    const eqIndex = arg.indexOf('=');
    const flag = eqIndex === -1 ? arg : arg.slice(0, eqIndex);
    if (dropBool.has(arg) || (eqIndex !== -1 && dropBool.has(flag))) {
      stripped = true;
      continue;
    }
    if (dropWithValue.has(flag)) {
      stripped = true;
      if (eqIndex === -1 && index + 1 < rawArgs.length) index += 1;
      continue;
    }
    args.push(arg);
  }
  return { args, stripped, conflict: null };
}

const directRunnersAndBuiltins = new Set<string>([
  'jest',
  'vitest',
  'playwright',
  'node',
  'bun',
  'test',
  'run',
  'exec',
  'x',
  'dlx',
  ...unsupportedRunners,
]);

/**
 * Follows a single script indirection within the same `package.json` (for example
 * `"test": "pnpm test:app"` -> `"test:app": "vitest"`), strictly one hop and never recursively.
 */
function followOneScriptStep(
  script: string | undefined,
  selfKey: string,
  scripts: Readonly<Record<string, string>>,
): { readonly value: string | undefined; readonly followed: boolean } {
  if (!isRealTestScript(script)) return { value: script, followed: false };
  const words = commandWords(script);
  if (words === null) return { value: script, followed: false };
  let target: string | undefined;
  if (
    words.length === 3 &&
    (words[0] === 'npm' || words[0] === 'pnpm' || words[0] === 'yarn' || words[0] === 'bun') &&
    words[1] === 'run'
  ) {
    target = words[2];
  } else if (
    words.length === 2 &&
    (words[0] === 'pnpm' || words[0] === 'yarn' || words[0] === 'bun')
  ) {
    target = words[1];
  }
  if (
    target === undefined ||
    target.startsWith('-') ||
    target === selfKey ||
    directRunnersAndBuiltins.has(target) ||
    !Object.hasOwn(scripts, target)
  )
    return { value: script, followed: false };
  return { value: scripts[target], followed: true };
}

function parseScript(script: string | undefined): ParsedScript {
  if (!isRealTestScript(script)) return { kind: 'unknown' };
  const words = commandWords(script);
  if (words === null) return { kind: 'shell' };
  if (words.length === 0) return { kind: 'unknown' };

  if (words[0] === 'node') {
    const rawArgs = words.slice(1);
    if (!rawArgs.includes('--test')) return { kind: 'unknown' };
    const filtered = filterRunnerArgs(rawArgs, new Set(['--watch']), new Set<string>(), (arg) =>
      arg === '--test-reporter' ||
      arg.startsWith('--test-reporter=') ||
      arg === '--test-reporter-destination' ||
      arg.startsWith('--test-reporter-destination=')
        ? arg
        : null,
    );
    return { kind: 'runner', runner: 'node', ...filtered };
  }

  if (words[0] === 'bun' && words[1] === 'test') {
    const filtered = filterRunnerArgs(
      words.slice(2),
      new Set(['--watch']),
      new Set(['--reporter', '--reporter-outfile']),
      (arg) =>
        arg === '-u' || arg === '--update-snapshots' || arg.startsWith('--coverage-threshold')
          ? arg
          : null,
    );
    return { kind: 'runner', runner: 'bun', ...filtered };
  }

  let start = 0;
  if (words[0] === 'npx' || words[0] === 'yarn' || words[0] === 'pnpm' || words[0] === 'bunx') {
    start = words[1] === '--no-install' || words[1] === 'exec' ? 2 : 1;
  } else if (words[0] === 'bun' && words[1] === 'x') {
    start = 2;
  }
  const tool = words[start];
  if (tool === undefined) return { kind: 'unknown' };

  if (unsupportedRunners.includes(tool as (typeof unsupportedRunners)[number]))
    return { kind: 'unsupported', runner: tool };

  const rest = words.slice(start + 1);

  if (tool === 'jest') {
    const filtered = filterRunnerArgs(
      rest,
      new Set([
        '--watch',
        '--watchAll',
        '--ci',
        '--json',
        '--no-cache',
        '--cache',
        '--no-watchman',
        '--watchman',
      ]),
      new Set(['--outputFile', '--reporters']),
      (arg) =>
        arg === '-u' ||
        arg === '--updateSnapshot' ||
        arg === '--coverageThreshold' ||
        arg.startsWith('--coverageThreshold=') ||
        arg === '--testResultsProcessor' ||
        arg.startsWith('--testResultsProcessor=')
          ? arg
          : null,
    );
    return { kind: 'runner', runner: 'jest', ...filtered };
  }

  if (tool === 'vitest') {
    let offset = 0;
    let stripped = false;
    if (rest[0] === 'run') offset = 1;
    else if (rest[0] === 'watch') {
      offset = 1;
      stripped = true;
    } else if (rest[0] !== undefined && vitestNonTestSubcommands.has(rest[0])) {
      return { kind: 'unknown' };
    }
    const filtered = filterRunnerArgs(
      rest.slice(offset),
      new Set(['--watch', '--watchAll', '--ui', '--open']),
      new Set(['--reporter', '--outputFile']),
      (arg) =>
        arg === '-u' ||
        arg === '--update' ||
        arg === '--updateSnapshot' ||
        arg.startsWith('--coverage.thresholds') ||
        arg === '--coverageThreshold' ||
        arg.startsWith('--coverageThreshold=')
          ? arg
          : null,
    );
    return {
      kind: 'runner',
      runner: 'vitest',
      args: filtered.args,
      stripped: stripped || filtered.stripped,
      conflict: filtered.conflict,
    };
  }

  if (tool === 'playwright') {
    if (rest[0] !== 'test') return { kind: 'unknown' };
    const filtered = filterRunnerArgs(
      rest.slice(1),
      new Set(['--ui', '--headed', '--debug', '--watch', '--forbid-only']),
      new Set(['--reporter', '--output', '--retries']),
      (arg) =>
        arg === '-u' ||
        arg === '--last-failed' ||
        arg === '--update-snapshots' ||
        (arg.startsWith('--update-snapshots=') && arg !== '--update-snapshots=none')
          ? arg
          : null,
    );
    const cleaned = filtered.args.filter((arg) => arg !== '--update-snapshots=none');
    return {
      kind: 'runner',
      runner: 'playwright',
      args: cleaned,
      stripped: filtered.stripped || cleaned.length !== filtered.args.length,
      conflict: filtered.conflict,
    };
  }

  return { kind: 'unknown' };
}

function configPathFromArgs(args: readonly string[]): string | null {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if ((arg === '--config' || arg === '-c') && index + 1 < args.length)
      return args[index + 1]!.replace(/^\.\//u, '');
    if (arg.startsWith('--config=')) return arg.slice('--config='.length).replace(/^\.\//u, '');
    if (arg.startsWith('-c=')) return arg.slice('-c='.length).replace(/^\.\//u, '');
  }
  return null;
}

function hasFlag(args: readonly string[], names: readonly string[]): boolean {
  return args.some((arg) => {
    const flag = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
    return names.includes(flag);
  });
}

function hasKeyInConfig(text: string | null, keys: readonly string[]): boolean {
  if (text === null) return false;
  const pattern = new RegExp(`(?:^|[{,\\s])['"]?(?:${keys.join('|')})['"]?\\s*:`, 'mu');
  return pattern.test(text);
}

function nestedProjectProblem(
  paths: readonly string[],
  read: PresetProject['read'],
  members: readonly string[],
): string | null {
  const memberSet = new Set(members);
  const nestedFolders = new Set<string>();
  for (const path of paths) {
    if (ignoredNested.test(path)) continue;
    if (denoConfigFile.test(path) && !underTestFolder.test(path))
      return `Found Deno configuration (${path}). Temrax has no preset for Deno yet. Name its test command, for example --test-command "deno test --junit-path={reports}/deno.xml" --test-reports "{reports}/deno.xml".`;
    if (posix.basename(path) !== 'package.json') continue;
    const folder = posix.dirname(path);
    if (folder === '.' || memberSet.has(folder) || namedBySetup.test(folder)) continue;
    nestedFolders.add(folder);
  }
  for (const folder of [...nestedFolders].sort()) {
    const manifestPath = `${folder}/package.json`;
    const inTestFolder = underTestFolder.test(`${folder}/`);
    const parsed = readManifest(read, manifestPath);
    if (parsed.outcome === 'unreadable') {
      if (inTestFolder) continue;
      return `Its ${manifestPath} is unreadable. ${example}`;
    }
    const nestedScript = scriptOf(parsed.manifest);
    if (inTestFolder) {
      if (isRealTestScript(nestedScript))
        return `Found a nested JavaScript project with tests in "${folder}" outside the root workspaces. ${example}`;
      continue;
    }
    const deps = dependenciesOf(parsed.manifest);
    const folderFiles = filesInFolder(paths, folder);
    const prefix = `${folder}/`;
    const hasRunnerDep =
      deps.has('jest') ||
      deps.has('vitest') ||
      deps.has('@playwright/test') ||
      unsupportedRunners.some((name) => deps.has(name));
    const hasRunnerConfig = folderFiles.some(
      (name) =>
        jestConfigFile.test(name) ||
        vitestConfigFile.test(name) ||
        playwrightConfigFile.test(name) ||
        name === 'bunfig.toml',
    );
    const hasNestedTests = paths.some(
      (path) =>
        path.startsWith(prefix) &&
        !path.split('/').includes('node_modules') &&
        jsTestFile.test(path),
    );
    if (isRealTestScript(nestedScript) || hasRunnerDep || hasRunnerConfig || hasNestedTests)
      return `Found a nested JavaScript project with tests in "${folder}" outside the root workspaces. ${example}`;
  }
  return null;
}

interface EmittedRunner {
  readonly runner: Runner;
  readonly scope: 'root' | string;
  readonly extraArgs: readonly string[];
  readonly configPath: string | null;
}

function sameWords(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function extraScriptProblem(
  manifestPath: string,
  scope: 'root' | string,
  manifest: Manifest | null,
  emitted: readonly EmittedRunner[],
  allMembersCoveredBy: ReadonlySet<Runner>,
): string | null {
  const scripts = scriptsOf(manifest);
  for (const key of Object.keys(scripts).sort()) {
    if (!extraTestScriptKey.test(key)) continue;
    const rawValue = scripts[key]!;
    if (!isRealTestScript(rawValue)) continue;
    const value = followOneScriptStep(rawValue, key, scripts).value;
    if (!isRealTestScript(value)) continue;
    const parsed = parseScript(value);
    if (parsed.kind === 'shell') {
      if (runnerMention.test(value))
        return `Found test script "${key}" in ${manifestPath} using shell syntax that Temrax does not run automatically. ${example}`;
      continue;
    }
    if (parsed.kind === 'unsupported')
      return `Found test script "${key}" in ${manifestPath} using ${parsed.runner}, which Temrax has no preset for yet. ${example}`;
    if (parsed.kind === 'unknown') {
      if (runnerMention.test(value))
        return `Found test script "${key}" in ${manifestPath} that Temrax does not run automatically. ${example}`;
      continue;
    }
    if (parsed.conflict !== null)
      return `Found test script "${key}" in ${manifestPath} with "${parsed.conflict}", which cannot be dropped silently. ${example}`;

    const scriptConfig = configPathFromArgs(parsed.args);
    const normalizedConfig =
      scriptConfig === null ? null : scope === 'root' ? scriptConfig : `${scope}/${scriptConfig}`;
    const covered = emitted.some((entry) => {
      if (entry.runner !== parsed.runner) return false;
      if (parsed.args.length === 0) {
        if (scope === 'root') return entry.scope === 'root' && entry.extraArgs.length === 0;
        return (
          (entry.scope === scope && entry.extraArgs.length === 0) ||
          allMembersCoveredBy.has(parsed.runner)
        );
      }
      if (entry.scope === scope && sameWords(entry.extraArgs, parsed.args)) return true;
      if (
        normalizedConfig !== null &&
        entry.configPath !== null &&
        entry.configPath === normalizedConfig &&
        parsed.args.length <= 2
      )
        return true;
      return false;
    });
    if (!covered)
      return `Found test script "${key}" in ${manifestPath} with a configuration Temrax does not run automatically. ${example}`;
  }
  return null;
}

export function commands({ paths, read }: PresetProject): PresetAnswer {
  const tracked = new Set(paths);
  let rootManifest: Manifest | null = null;
  if (tracked.has('package.json')) {
    const parsed = readManifest(read, 'package.json');
    if (parsed.outcome === 'unreadable') return `Its package.json is unreadable. ${example}`;
    rootManifest = parsed.manifest;
  }

  const members = workspaceFolders(paths, read, rootManifest);
  const managerResult = classifyPackageManager(paths, read, rootManifest, members);
  if (managerResult.outcome === 'refused') return managerResult.message;
  const { manager } = managerResult;

  const memberManifests = new Map<string, Manifest>();
  for (const member of members) {
    const parsed = readManifest(read, `${member}/package.json`);
    if (parsed.outcome === 'unreadable')
      return `Its ${member}/package.json is unreadable. ${example}`;
    memberManifests.set(member, parsed.manifest);
  }

  const nestedProblem = nestedProjectProblem(paths, read, members);
  if (nestedProblem !== null) return nestedProblem;

  const rootDeps = dependenciesOf(rootManifest);
  const allDeps = new Set(rootDeps);
  for (const manifest of memberManifests.values())
    for (const dep of dependenciesOf(manifest)) allDeps.add(dep);

  const rootFiles = filesInFolder(paths, '.');
  const rootScripts = scriptsOf(rootManifest);
  const rawScript = rootScripts['test'];
  const resolvedRoot = followOneScriptStep(rawScript, 'test', rootScripts);
  const script = resolvedRoot.value;
  const parsedRootScript = parseScript(script);

  if (isRealTestScript(script) && parsedRootScript.kind === 'shell')
    return `Its package.json test script uses shell syntax that may run more than one test command. ${example}`;

  if (parsedRootScript.kind === 'unsupported')
    return `Temrax has no preset for ${parsedRootScript.runner} yet. ${example}`;

  const unsupportedDep = unsupportedRunners.find((name) => allDeps.has(name));
  if (unsupportedDep !== undefined)
    return `Temrax has no preset for ${unsupportedDep} yet. ${example}`;

  if (parsedRootScript.kind === 'runner' && parsedRootScript.conflict !== null)
    return `Its package.json test script uses "${parsedRootScript.conflict}", which cannot be combined with or dropped from Temrax reports silently. ${example}`;

  const rootRunner = parsedRootScript.kind === 'runner' ? parsedRootScript.runner : null;
  const rootExtraArgs = parsedRootScript.kind === 'runner' ? parsedRootScript.args : [];
  const rootScriptStripped = parsedRootScript.kind === 'runner' && parsedRootScript.stripped;

  const memberScripts = new Map<string, ParsedScript>();
  for (const member of members) {
    const memberAllScripts = scriptsOf(memberManifests.get(member) ?? null);
    const memberScript = followOneScriptStep(
      memberAllScripts['test'],
      'test',
      memberAllScripts,
    ).value;
    if (!isRealTestScript(memberScript)) continue;
    const parsed = parseScript(memberScript);
    if (parsed.kind === 'shell')
      return `Found a test script in "${member}/package.json" using shell syntax that Temrax does not run from the workspace root. ${example}`;
    if (parsed.kind === 'unsupported')
      return `Found a test script in "${member}/package.json" using ${parsed.runner}, which Temrax has no preset for yet. ${example}`;
    if (parsed.kind === 'runner' && parsed.conflict !== null)
      return `Found a test script in "${member}/package.json" using "${parsed.conflict}", which cannot be dropped silently. ${example}`;
    memberScripts.set(member, parsed);
  }

  // --- Jest discovery ---
  const rootJestConfigFile = rootFiles.find((name) => jestConfigFile.test(name));
  const rootHasJestConfig =
    rootJestConfigFile !== undefined || rootManifest?.['jest'] !== undefined;
  const jestMemberEntries = members
    .map((member) => {
      const config = filesInFolder(paths, member).find((name) => jestConfigFile.test(name));
      const inlineConfig = memberManifests.get(member)?.['jest'] !== undefined;
      const declared = dependenciesOf(memberManifests.get(member) ?? null).has('jest');
      const parsed = memberScripts.get(member);
      const runsJest = parsed?.kind === 'runner' && parsed.runner === 'jest';
      return { member, config, inlineConfig, declared, runsJest, parsed };
    })
    .filter(({ config, inlineConfig, declared, runsJest }) =>
      Boolean(config !== undefined || inlineConfig || declared || runsJest),
    );
  const jestConfigMembers = jestMemberEntries.filter(
    ({ config, inlineConfig }) => config !== undefined || inlineConfig,
  );
  const jestMembers = jestMemberEntries.map(({ member }) => member);
  const hasJest =
    rootHasJestConfig || rootDeps.has('jest') || jestMembers.length > 0 || rootRunner === 'jest';

  if (rootHasJestConfig && jestConfigMembers.length > 0) {
    const rootJestText = rootJestConfigFile !== undefined ? read(rootJestConfigFile) : null;
    const rootJestHasProjects =
      (isRecord(rootManifest?.['jest']) && 'projects' in rootManifest['jest']) ||
      hasKeyInConfig(rootJestText, ['projects']);
    if (!rootJestHasProjects) {
      const first = jestConfigMembers[0]!;
      const where =
        first.config !== undefined
          ? `${first.member}/${first.config}`
          : `${first.member}/package.json`;
      return `Found member Jest configuration in "${where}", but the root Jest configuration does not declare "projects". Add "projects" to the root Jest configuration, or ${example}`;
    }
  }

  // --- Vitest discovery ---
  const rootVitestConfig = rootFiles.find((name) => vitestConfigFile.test(name));
  const vitestMemberEntries = members
    .map((member) => {
      const config = filesInFolder(paths, member).find((name) => vitestConfigFile.test(name));
      const declared = dependenciesOf(memberManifests.get(member) ?? null).has('vitest');
      const parsed = memberScripts.get(member);
      const runsVitest = parsed?.kind === 'runner' && parsed.runner === 'vitest';
      return { member, config, declared, runsVitest, parsed };
    })
    .filter(({ config, declared, runsVitest }) =>
      Boolean(config !== undefined || declared || runsVitest),
    );
  const vitestConfigMembers = vitestMemberEntries.filter(({ config }) => config !== undefined);
  const hasRootVitest =
    rootVitestConfig !== undefined ||
    rootRunner === 'vitest' ||
    (rootDeps.has('vitest') && vitestConfigMembers.length === 0);
  const useMemberVitest =
    rootVitestConfig === undefined && rootRunner !== 'vitest' && vitestConfigMembers.length > 0;

  if (rootVitestConfig !== undefined && vitestConfigMembers.length > 0) {
    const rootVitestText = read(rootVitestConfig);
    const rootVitestCoversMembers =
      /^vitest\.workspace\./u.test(rootVitestConfig) ||
      hasKeyInConfig(rootVitestText, ['projects', 'workspace']);
    if (!rootVitestCoversMembers) {
      const first = vitestConfigMembers[0]!;
      return `Found member Vitest configuration in "${first.member}/${first.config}", but root ${rootVitestConfig} does not declare "projects" or "workspace". ${example}`;
    }
  }

  // --- Playwright discovery ---
  const rootPlaywrightConfig = rootFiles.find((name) => playwrightConfigFile.test(name));
  const playwrightMembers = members
    .map((member) => {
      const config = filesInFolder(paths, member).find((name) => playwrightConfigFile.test(name));
      const declared = dependenciesOf(memberManifests.get(member) ?? null).has('@playwright/test');
      const parsed = memberScripts.get(member);
      const runsPlaywright = parsed?.kind === 'runner' && parsed.runner === 'playwright';
      return { member, config, declared, runsPlaywright, parsed };
    })
    .filter(({ config, declared, runsPlaywright }) =>
      Boolean(config !== undefined || declared || runsPlaywright),
    );
  const rootPlaywrightExplicitConfig =
    rootRunner === 'playwright' ? configPathFromArgs(rootExtraArgs) : null;
  const hasRootPlaywright =
    rootPlaywrightConfig !== undefined ||
    rootRunner === 'playwright' ||
    (rootDeps.has('@playwright/test') && playwrightMembers.length === 0);
  const uncoveredPlaywrightMembers = playwrightMembers.filter(
    ({ member, config }) =>
      config === undefined || rootPlaywrightExplicitConfig !== `${member}/${config}`,
  );

  // --- Node & Bun discovery ---
  const nodeTestArgs = rootRunner === 'node' ? rootExtraArgs : null;
  const bunfigText = tracked.has('bunfig.toml') ? read('bunfig.toml') : null;
  const explicitBunTest = rootRunner === 'bun';
  const implicitBunTest =
    manager === 'bun' &&
    !hasJest &&
    !hasRootVitest &&
    !useMemberVitest &&
    nodeTestArgs === null &&
    (allDeps.has('@types/bun') ||
      allDeps.has('bun-types') ||
      (bunfigText !== null && bunfigHasTestSection(bunfigText)) ||
      paths.some((path) => bunTestFile.test(path)));
  const hasBunTest = explicitBunTest || implicitBunTest;

  if (hasBunTest && bunfigText !== null && bunfigSetsJunit(bunfigText))
    return 'Its bunfig.toml configures [test.reporter] junit, which overrides --reporter-outfile in Bun. Remove that setting, or pass --test-command "bun test" --test-reports "<path>".';

  // --- Verify every workspace member's scripts.test is faithfully covered ---
  for (const [member, parsed] of memberScripts.entries()) {
    if (parsed.kind !== 'runner')
      return `Found a test script in "${member}/package.json" that Temrax does not run from the workspace root. ${example}`;
    const coveredByRoot =
      (parsed.runner === 'jest' && hasJest && parsed.args.length === 0) ||
      (parsed.runner === 'vitest' &&
        (useMemberVitest
          ? vitestMemberEntries.some((entry) => entry.member === member)
          : hasRootVitest && parsed.args.length === 0)) ||
      (parsed.runner === 'bun' && hasBunTest && parsed.args.length === 0) ||
      (parsed.runner === 'playwright' &&
        playwrightMembers.some((entry) => entry.member === member) &&
        parsed.args.length === 0);
    if (!coveredByRoot)
      return `Found a test script in "${member}/package.json" that Temrax does not run from the workspace root. ${example}`;
  }

  const resultCommands: PresetCommand[] = [];
  const emitted: EmittedRunner[] = [];
  const environment: string[] = [];
  const usedNames = new Set<string>();
  const coveredMembers = new Set<string>();
  const allMembersCoveredBy = new Set<Runner>();

  const onlySingleLegacyRunner =
    !hasJest &&
    !hasBunTest &&
    !hasRootPlaywright &&
    uncoveredPlaywrightMembers.length === 0 &&
    !useMemberVitest &&
    Number(nodeTestArgs !== null) + Number(hasRootVitest) === 1;

  if (nodeTestArgs !== null) {
    const name = uniqueCommandName(onlySingleLegacyRunner ? 'javascript' : 'node', null, usedNames);
    const file = '{reports}/node.xml';
    resultCommands.push({
      name,
      tool: 'node',
      args: ['--test-reporter=junit', `--test-reporter-destination=${file}`, ...nodeTestArgs],
      format: 'junit-xml',
      reports: [{ files: file }],
    });
    emitted.push({ runner: 'node', scope: 'root', extraArgs: nodeTestArgs, configPath: null });
    if (nodeTestArgs.length === 1 && nodeTestArgs[0] === '--test') allMembersCoveredBy.add('node');
  }

  if (useMemberVitest) {
    for (const { member, config, parsed } of vitestMemberEntries) {
      const name = uniqueCommandName('vitest', member, usedNames);
      const file = `{reports}/${name}.xml`;
      const extraArgs = parsed?.kind === 'runner' && parsed.runner === 'vitest' ? parsed.args : [];
      const memberHasConfigFlag = hasFlag(extraArgs, ['--config', '-c']);
      const memberHasRootFlag = hasFlag(extraArgs, ['--root', '-r']);
      resultCommands.push({
        name,
        tool: 'npx',
        args: [
          '--no-install',
          'vitest',
          'run',
          ...(memberHasRootFlag ? [] : ['--root', member]),
          ...(config !== undefined && !memberHasConfigFlag ? ['--config', config] : []),
          ...extraArgs,
          '--reporter=junit',
          `--outputFile=${file}`,
        ],
        format: 'junit-xml',
        reports: [{ files: file }],
      });
      emitted.push({
        runner: 'vitest',
        scope: member,
        extraArgs,
        configPath: config === undefined ? null : `${member}/${config}`,
      });
      coveredMembers.add(member);
    }
  } else if (hasRootVitest) {
    const name = uniqueCommandName(
      onlySingleLegacyRunner ? 'javascript' : 'vitest',
      null,
      usedNames,
    );
    const file = '{reports}/vitest.xml';
    const extraArgs = rootRunner === 'vitest' ? rootExtraArgs : [];
    resultCommands.push({
      name,
      tool: 'npx',
      args: [
        '--no-install',
        'vitest',
        'run',
        ...extraArgs,
        '--reporter=junit',
        `--outputFile=${file}`,
      ],
      format: 'junit-xml',
      reports: [{ files: file }],
    });
    emitted.push({
      runner: 'vitest',
      scope: 'root',
      extraArgs,
      configPath: configPathFromArgs(extraArgs) ?? rootVitestConfig ?? null,
    });
    if (extraArgs.length === 0) allMembersCoveredBy.add('vitest');
  }

  let rootScriptSelectsScope = false;
  let jestUsesProjectsFlag = false;
  if (hasJest) {
    const name = uniqueCommandName('jest', null, usedNames);
    const file = '{reports}/jest.json';
    const extraArgs = rootRunner === 'jest' ? rootExtraArgs : [];
    const scriptSelectsScope = hasFlag(extraArgs, [
      '--config',
      '-c',
      '--projects',
      '--selectProjects',
    ]);
    rootScriptSelectsScope = scriptSelectsScope;
    const useProjectsFlag = !rootHasJestConfig && jestMembers.length > 0 && !scriptSelectsScope;
    jestUsesProjectsFlag = useProjectsFlag;
    resultCommands.push({
      name,
      tool: 'npx',
      args: [
        '--no-install',
        'jest',
        '--ci',
        '--no-cache',
        '--no-watchman',
        '--json',
        `--outputFile=${file}`,
        ...(useProjectsFlag ? ['--projects', ...jestMembers] : []),
        ...extraArgs,
      ],
      format: 'jest-json',
      reports: [{ files: file }],
    });
    emitted.push({
      runner: 'jest',
      scope: 'root',
      extraArgs,
      configPath: configPathFromArgs(extraArgs) ?? rootJestConfigFile ?? null,
    });
    if (useProjectsFlag) {
      for (const member of jestMembers) coveredMembers.add(member);
    } else if (!scriptSelectsScope) {
      allMembersCoveredBy.add('jest');
    }
  }

  if (hasBunTest) {
    const name = uniqueCommandName('bun', null, usedNames);
    const file = '{reports}/bun.xml';
    const extraArgs = rootRunner === 'bun' ? rootExtraArgs : [];
    resultCommands.push({
      name,
      tool: 'bun',
      args: ['test', '--reporter=junit', `--reporter-outfile=${file}`, ...extraArgs],
      format: 'junit-xml',
      reports: [{ files: file }],
    });
    emitted.push({ runner: 'bun', scope: 'root', extraArgs, configPath: null });
    if (extraArgs.length === 0) allMembersCoveredBy.add('bun');
  }

  const totalPlaywright = Number(hasRootPlaywright) + uncoveredPlaywrightMembers.length;
  if (hasRootPlaywright) {
    const name = uniqueCommandName('playwright', null, usedNames);
    const extraArgs = rootRunner === 'playwright' ? rootExtraArgs : [];
    resultCommands.push({
      name,
      tool: 'npx',
      args: [
        '--no-install',
        'playwright',
        'test',
        ...extraArgs,
        '--reporter=junit',
        '--retries=0',
        '--forbid-only',
        '--update-snapshots=none',
        `--output={reports}/${name}`,
      ],
      format: 'junit-xml',
      reports: 'stdout',
    });
    emitted.push({
      runner: 'playwright',
      scope: 'root',
      extraArgs,
      configPath: rootPlaywrightExplicitConfig ?? rootPlaywrightConfig ?? null,
    });
    if (rootPlaywrightExplicitConfig !== null) {
      for (const { member, config } of playwrightMembers) {
        if (config !== undefined && rootPlaywrightExplicitConfig === `${member}/${config}`)
          coveredMembers.add(member);
      }
    }
    environment.push('PLAYWRIGHT_BROWSERS_PATH');
  }
  if (uncoveredPlaywrightMembers.length > 0) {
    for (const { member, config, parsed } of uncoveredPlaywrightMembers) {
      if (config === undefined)
        return `Found @playwright/test in "${member}" without a playwright.config file. ${example}`;
      const name = uniqueCommandName(
        'playwright',
        totalPlaywright === 1 ? null : member,
        usedNames,
      );
      const extraArgs =
        parsed?.kind === 'runner' && parsed.runner === 'playwright' ? parsed.args : [];
      const memberHasConfigFlag = hasFlag(extraArgs, ['--config', '-c']);
      resultCommands.push({
        name,
        tool: 'npx',
        args: [
          '--no-install',
          'playwright',
          'test',
          ...(memberHasConfigFlag ? [] : [`--config=${member}/${config}`]),
          ...extraArgs,
          '--reporter=junit',
          '--retries=0',
          '--forbid-only',
          '--update-snapshots=none',
          `--output={reports}/${name}`,
        ],
        format: 'junit-xml',
        reports: 'stdout',
      });
      emitted.push({
        runner: 'playwright',
        scope: member,
        extraArgs,
        configPath: `${member}/${config}`,
      });
      coveredMembers.add(member);
    }
    if (!environment.includes('PLAYWRIGHT_BROWSERS_PATH'))
      environment.push('PLAYWRIGHT_BROWSERS_PATH');
  }

  if (resultCommands.length === 0) {
    if (!isRealTestScript(script)) {
      const ownPaths = paths.filter((path) => !path.split('/').includes('node_modules'));
      const discoveredTest = ownPaths.find((path) => jsTestFile.test(path));
      if (discoveredTest !== undefined)
        return `Found JavaScript or TypeScript tests (${discoveredTest}), but no recognized test runner or script in package.json. ${example}`;
      return { commands: [], environment: [], keepAdapter: manager === 'npm-or-pnpm' };
    }
    return `Temrax does not know the test script of its package.json. ${example}`;
  }

  if (isRealTestScript(script)) {
    const scriptCovered =
      nodeTestArgs !== null ||
      (hasRootVitest && rootRunner === 'vitest') ||
      (hasJest && rootRunner === 'jest') ||
      (hasBunTest && explicitBunTest) ||
      (hasRootPlaywright && rootRunner === 'playwright');
    if (!scriptCovered)
      return `Its package.json test script does not match the detected test runner. ${example}`;
  }

  // Point 13: when tests run only on selected workspace members, check that no other workspace
  // member contains test files that would be skipped in silence.
  if (members.length > 0 && allMembersCoveredBy.size === 0 && !rootScriptSelectsScope) {
    for (const member of members) {
      if (coveredMembers.has(member)) continue;
      const prefix = `${member}/`;
      const discovered = paths.find(
        (path) =>
          path.startsWith(prefix) &&
          !path.split('/').includes('node_modules') &&
          jsTestFile.test(path),
      );
      if (discovered !== undefined)
        return `Found test files in workspace member "${member}" (${discovered}), but no test script or runner configuration covers it. ${example}`;
    }
  }

  // Point 13: when Jest runs only selected workspace members (--projects), check that no root test
  // file outside every member is skipped in silence.
  if (
    jestUsesProjectsFlag &&
    allMembersCoveredBy.size === 0 &&
    !hasRootVitest &&
    nodeTestArgs === null &&
    !hasBunTest
  ) {
    const memberPrefixes = members.map((member) => `${member}/`);
    const rootTest = paths.find(
      (path) =>
        !memberPrefixes.some((prefix) => path.startsWith(prefix)) &&
        !ignoredWorkspace.test(path) &&
        jsTestFile.test(path),
    );
    if (rootTest !== undefined)
      return `Found root test file "${rootTest}" outside the Jest workspace members (${jestMembers.join(', ')}). ${example}`;
  }

  // Point 13: check further test:* scripts in root and workspace manifests.
  const rootExtraProblem = extraScriptProblem(
    'package.json',
    'root',
    rootManifest,
    emitted,
    allMembersCoveredBy,
  );
  if (rootExtraProblem !== null) return rootExtraProblem;
  for (const member of members) {
    const memberExtraProblem = extraScriptProblem(
      `${member}/package.json`,
      member,
      memberManifests.get(member) ?? null,
      emitted,
      allMembersCoveredBy,
    );
    if (memberExtraProblem !== null) return memberExtraProblem;
  }

  const rootScriptFitsLegacyNode =
    !resolvedRoot.followed &&
    (!isRealTestScript(script) ||
      (rootRunner === 'node' && !rootScriptStripped) ||
      ((rootRunner === 'vitest' || rootRunner === 'playwright') &&
        rootExtraArgs.length === 0 &&
        !rootScriptStripped));

  const keepAdapter =
    manager === 'npm-or-pnpm' &&
    !hasJest &&
    !hasBunTest &&
    !useMemberVitest &&
    uncoveredPlaywrightMembers.length === 0 &&
    rootScriptFitsLegacyNode;

  return { commands: resultCommands, environment, keepAdapter };
}
