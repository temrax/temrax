// JavaScript and TypeScript (`docs/technologies/javascript.md`): Jest, Yarn Classic and Yarn Berry
// (`nodeLinker: node-modules`), Bun (`bun test` and Bun workspaces), Playwright alongside them,
// task runners (`turbo`, `lage`, `nx run-many`, `pnpm -r`, Yarn/npm workspaces), `&&` chains of
// known runners, per-member test scripts, and JavaScript/TypeScript beside other technologies.
// Working npm and pnpm projects keep the standard Node adapter (`keepAdapter: true`) when no extra
// command words, chains, task runners, or per-member setups are needed. Any discovered test project,
// runner, script, environment variable, configuration, or test file that this preset cannot run
// faithfully is refused with its path rather than dropped in silence.
import { posix } from 'node:path';
import {
  expandRunAllPatterns,
  filterWorkspaceMembers,
  globToRegExp,
  isRealTestScript,
  isSubsetOnlyArgs,
  parseScriptChain,
  parseScriptLink,
  runnerMention,
  scopeArgsForMember,
  unhandledEnvAssignments,
  unsupportedRunners,
  type EnvAssignment,
  type ParsedLink,
  type ParsedTaskRunner,
  type Runner,
} from './javascript-scripts.ts';
import type { PresetAnswer, PresetCommand, PresetProject } from './types.ts';

export const title = 'JavaScript';
export const markers = ['package.json', 'bun.lock', 'bun.lockb', 'bunfig.toml'];

type PackageManager = 'npm-or-pnpm' | 'yarn' | 'bun';
type Manifest = Readonly<Record<string, unknown>>;

const MAXIMUM_COMMANDS = 32;
const example =
  'Name its test command, for example --test-command "npx --no-install jest --ci --no-cache --no-watchman --json --outputFile={reports}/jest.json" --test-format jest-json --test-reports "{reports}/jest.json".';

const ignoredNested =
  /(?:^|\/)(?:node_modules|vendor|third_party|testdata|fixtures|examples?|samples?|docs)\//u;
const underTestFolder = /(?:^|\/)(?:tests?|__tests__)\//u;
const ignoredWorkspace =
  /(?:^|\/)(?:node_modules|vendor|third_party|testdata|fixtures|examples?|samples?|docs)(?:\/|$)/u;
const jestConfigFile = /^jest\.config\.(?:[cm]?[jt]s|json)$/u;
const vitestConfigFile = /^vitest\.(?:config|workspace)\.(?:[cm]?[jt]s|json)$/u;
const viteConfigFile = /^vite\.config\.[cm]?[jt]s$/u;
const playwrightConfigFile = /^playwright(?:-ct)?\.config\.[cm]?[jt]s$/u;
const denoConfigFile = /(?:^|\/)deno\.jsonc?$/u;
const bunTestFile = /(?:^|\/)(?:.+[._](?:test|spec))\.[cm]?[jt]sx?$/u;
const jsTestFile = /(?:^|\/)(?:.+[._](?:test|spec)|__tests__\/[^/]+)\.[cm]?[jt]sx?$/u;
const reservedName = /^(?:|con|prn|aux|nul|com[0-9]|lpt[0-9])$/u;
const extraTestScriptKey = /^test[:_-]/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readJsonRecord(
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
  const pnpm = read('pnpm-workspace.yaml');
  if (pnpm !== null) {
    const patterns = pnpmWorkspacePatterns(pnpm);
    if (patterns.length > 0) return patterns;
  }
  const field = manifest?.['workspaces'];
  if (Array.isArray(field))
    return field.filter((entry): entry is string => typeof entry === 'string');
  if (isRecord(field) && Array.isArray(field['packages']))
    return field['packages'].filter((entry): entry is string => typeof entry === 'string');
  return [];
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
    if (folder === '.' || memberSet.has(folder)) continue;
    nestedFolders.add(folder);
  }
  for (const folder of [...nestedFolders].sort()) {
    const manifestPath = `${folder}/package.json`;
    const inTestFolder = underTestFolder.test(`${folder}/`);
    const parsed = readJsonRecord(read, manifestPath);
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

interface ResolvedRun {
  readonly runner: Runner;
  readonly scope: 'root' | string;
  readonly args: readonly string[];
  readonly stripped: boolean;
  readonly hadCoverage: boolean;
  readonly usedEnvPrefix: boolean;
}

interface MemberDescriptor {
  readonly folder: string;
  readonly name: string | null;
  readonly manifest: Manifest;
  readonly projectJson: Manifest | null;
}

function sameWords(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function envRefusalMessage(
  env: readonly EnvAssignment[],
  runner: Runner | null,
  manifestPath: string,
  scriptKey: string,
): string | null {
  const { withheld, fixed } = unhandledEnvAssignments(env, runner);
  if (withheld.length > 0) {
    const names = withheld.map((entry) => entry.name).join(', ');
    return `Script "${scriptKey}" in ${manifestPath} sets environment variable "${names}", which Temrax withholds from test commands. ${example}`;
  }
  if (fixed.length > 0) {
    const pairs = fixed.map((entry) => `${entry.name}=${entry.value}`).join(' ');
    return `Script "${scriptKey}" in ${manifestPath} sets environment variable "${pairs}", and Temrax test commands cannot fix environment values yet. ${example}`;
  }
  return null;
}

function turboRootTasksOf(
  read: PresetProject['read'],
  tracked: ReadonlySet<string>,
): ReadonlySet<string> {
  const tasks = new Set<string>();
  if (!tracked.has('turbo.json')) return tasks;
  const parsed = readJsonRecord(read, 'turbo.json');
  if (parsed.outcome !== 'read') return tasks;
  const section = parsed.manifest['tasks'] ?? parsed.manifest['pipeline'];
  if (!isRecord(section)) return tasks;
  for (const key of Object.keys(section)) {
    if (key.startsWith('//#')) tasks.add(key.slice(3));
  }
  return tasks;
}

function nxTargetScript(
  projectJson: Manifest | null,
  task: string,
): string | null | { readonly refusal: string } {
  if (projectJson === null) return null;
  const targets = projectJson['targets'];
  if (!isRecord(targets)) return null;
  const target = targets[task];
  if (!isRecord(target)) return null;
  const directCommand = target['command'];
  if (typeof directCommand === 'string' && directCommand.trim().length > 0)
    return directCommand.trim();
  const executor = typeof target['executor'] === 'string' ? target['executor'] : null;
  const options = isRecord(target['options']) ? target['options'] : null;
  if (executor === 'nx:run-commands') {
    const command = options?.['command'];
    if (typeof command === 'string' && command.trim().length > 0) return command.trim();
    const commands = options?.['commands'];
    if (Array.isArray(commands) && commands.every((item) => typeof item === 'string')) {
      const joined = commands
        .map((item) => item.trim())
        .filter(Boolean)
        .join(' && ');
      if (joined.length > 0) return joined;
    }
    return { refusal: `uses Nx executor "nx:run-commands" without a static command` };
  }
  if (executor === '@nx/jest:jest') {
    const jestConfig = typeof options?.['jestConfig'] === 'string' ? options['jestConfig'] : null;
    return jestConfig ? `jest --config ${jestConfig}` : 'jest';
  }
  if (executor === '@nx/vite:test' || executor === '@nx/vitest:test') {
    const configFile = typeof options?.['configFile'] === 'string' ? options['configFile'] : null;
    return configFile ? `vitest run --config ${configFile}` : 'vitest run';
  }
  if (executor === '@nx/playwright:playwright') {
    const config = typeof options?.['config'] === 'string' ? options['config'] : null;
    return config ? `playwright test --config ${config}` : 'playwright test';
  }
  if (executor !== null) return { refusal: `uses unsupported Nx executor "${executor}"` };
  return null;
}

function appendPassthrough(script: string, passthrough: readonly string[]): string {
  if (passthrough.length === 0) return script;
  const quoted = passthrough.map((word) =>
    /[\s"']/u.test(word) ? (word.includes('"') ? `'${word}'` : `"${word}"`) : word,
  );
  return `${script} ${quoted.join(' ')}`;
}

function configHasCoverageThresholds(
  scope: 'root' | string,
  runner: Runner,
  args: readonly string[],
  paths: readonly string[],
  read: PresetProject['read'],
  manifest: Manifest | null,
): boolean {
  if (runner !== 'vitest' && runner !== 'jest') return false;
  const explicit = configPathFromArgs(args);
  const folder = scope === 'root' ? '.' : scope;
  const folderFiles = filesInFolder(paths, folder);
  const candidates: string[] = [];
  if (explicit !== null) {
    candidates.push(scope === 'root' ? explicit : posix.normalize(`${scope}/${explicit}`));
  } else if (runner === 'vitest') {
    const found =
      folderFiles.find((name) => vitestConfigFile.test(name)) ??
      folderFiles.find((name) => viteConfigFile.test(name));
    if (found !== undefined) candidates.push(scope === 'root' ? found : `${scope}/${found}`);
  } else {
    if (isRecord(manifest?.['jest']) && 'coverageThreshold' in manifest['jest']) return true;
    const found = folderFiles.find((name) => jestConfigFile.test(name));
    if (found !== undefined) candidates.push(scope === 'root' ? found : `${scope}/${found}`);
  }
  const keys = runner === 'vitest' ? ['thresholds'] : ['coverageThreshold'];
  for (const path of candidates) {
    if (hasKeyInConfig(read(path), keys)) return true;
  }
  return false;
}

function stripCoverageFlag(args: readonly string[]): readonly string[] {
  return args.filter((arg) => arg !== '--coverage' && arg !== '--coverage=true');
}

interface ResolutionContext {
  readonly members: readonly MemberDescriptor[];
  readonly rootManifest: Manifest | null;
  readonly rootScripts: Readonly<Record<string, string>>;
  readonly turboRootTasks: ReadonlySet<string>;
}

type LinkResolution =
  | { readonly outcome: 'ok'; readonly runs: readonly ResolvedRun[] }
  | { readonly outcome: 'refused'; readonly message: string }
  | { readonly outcome: 'unknown'; readonly raw: string };

function resolveTaskRunnerRuns(
  taskRunner: ParsedTaskRunner,
  env: readonly EnvAssignment[],
  manifestPath: string,
  scriptKey: string,
  context: ResolutionContext,
  depth: number,
): LinkResolution {
  const envError = envRefusalMessage(env, null, manifestPath, scriptKey);
  if (envError !== null) return { outcome: 'refused', message: envError };
  if (taskRunner.unsupportedFlag !== null)
    return {
      outcome: 'refused',
      message: `Script "${scriptKey}" in ${manifestPath} uses "${taskRunner.tool}" with "${taskRunner.unsupportedFlag}", which selects tests dynamically and cannot be fixed statically. ${example}`,
    };
  const filtered = filterWorkspaceMembers(
    context.members.map(({ folder, name }) => ({ folder, name })),
    taskRunner.filters,
  );
  if (filtered.outcome === 'unsupported')
    return {
      outcome: 'refused',
      message: `Script "${scriptKey}" in ${manifestPath} uses "${taskRunner.tool}" filter "${filtered.filter}", which Temrax cannot resolve statically. ${example}`,
    };
  const selectedMembers = context.members.filter((entry) =>
    filtered.members.includes(entry.folder),
  );
  const runs: ResolvedRun[] = [];
  for (const rawTask of taskRunner.tasks) {
    const rootOnly = rawTask.startsWith('//#');
    const task = rootOnly ? rawTask.slice(3) : rawTask;
    const isRootTurboTask =
      rootOnly ||
      (taskRunner.tool === 'turbo' &&
        (context.turboRootTasks.has(task) ||
          (task !== 'test' && Object.hasOwn(context.rootScripts, task))));
    if (isRootTurboTask && Object.hasOwn(context.rootScripts, task) && task !== scriptKey) {
      const rootScript = appendPassthrough(context.rootScripts[task]!, taskRunner.passthrough);
      const resolved = resolveManifestScript(
        'root',
        'package.json',
        task,
        rootScript,
        context.rootScripts,
        context,
        depth + 1,
      );
      if (resolved.outcome === 'refused') return resolved;
      if (resolved.outcome === 'unknown')
        return {
          outcome: 'refused',
          message: `Task "${task}" in package.json runs "${resolved.raw}", which is not a recognized test runner. ${example}`,
        };
      runs.push(...resolved.runs);
      if (rootOnly) continue;
    }
    for (const member of selectedMembers) {
      const memberScripts = scriptsOf(member.manifest);
      let memberScript: string | undefined = memberScripts[task];
      let sourcePath = `${member.folder}/package.json`;
      if (!isRealTestScript(memberScript) && taskRunner.tool === 'nx') {
        const nxScript = nxTargetScript(member.projectJson, task);
        if (nxScript !== null && typeof nxScript === 'object') {
          return {
            outcome: 'refused',
            message: `Task "${task}" in ${member.folder}/project.json ${nxScript.refusal}. ${example}`,
          };
        }
        if (typeof nxScript === 'string') {
          memberScript = nxScript;
          sourcePath = `${member.folder}/project.json`;
        }
      }
      if (!isRealTestScript(memberScript)) continue;
      const withExtra = appendPassthrough(memberScript, taskRunner.passthrough);
      const resolved = resolveManifestScript(
        member.folder,
        sourcePath,
        task,
        withExtra,
        memberScripts,
        context,
        depth + 1,
      );
      if (resolved.outcome === 'refused') return resolved;
      if (resolved.outcome === 'unknown')
        return {
          outcome: 'refused',
          message: `Found a test script in "${sourcePath}" (${task}) that Temrax does not run automatically. ${example}`,
        };
      runs.push(...resolved.runs);
    }
  }
  if (runs.length === 0)
    return {
      outcome: 'refused',
      message: `Task runner "${taskRunner.tool}" in ${manifestPath} (${taskRunner.tasks.join(', ')}) matched no workspace member test script. ${example}`,
    };
  return { outcome: 'ok', runs };
}

function resolveParsedLink(
  link: ParsedLink,
  label: string,
  scope: 'root' | string,
  manifestPath: string,
  scriptKey: string,
  scripts: Readonly<Record<string, string>>,
  context: ResolutionContext,
  depth: number,
  inChain: boolean,
): LinkResolution {
  if (link.kind === 'shell') {
    return {
      outcome: 'refused',
      message:
        scope === 'root' && scriptKey === 'test'
          ? `Its package.json test script uses shell syntax that may run more than one test command. ${example}`
          : `Found a test script in "${manifestPath}" using shell syntax that Temrax does not run automatically. ${example}`,
    };
  }
  if (link.kind === 'unsupported') {
    return {
      outcome: 'refused',
      message:
        scope === 'root' && scriptKey === 'test'
          ? `Temrax has no preset for ${link.runner} yet. ${example}`
          : `Found a test script in "${manifestPath}" using ${link.runner}, which Temrax has no preset for yet. ${example}`,
    };
  }
  if (link.kind === 'dotenv') {
    return {
      outcome: 'refused',
      message: `Script "${scriptKey}" in ${manifestPath} loads environment variables with "${link.detail}", which Temrax does not run automatically. ${example}`,
    };
  }
  if (link.kind === 'build-or-check') {
    return {
      outcome: 'refused',
      message: `Script "${scriptKey}" in ${manifestPath} includes build or check step "${label}" (not a test runner), which Temrax does not run automatically. ${example}`,
    };
  }
  if (link.kind === 'run-all') {
    const envError = envRefusalMessage(link.env, null, manifestPath, scriptKey);
    if (envError !== null) return { outcome: 'refused', message: envError };
    if (depth >= 2)
      return {
        outcome: 'refused',
        message: `Script "${scriptKey}" in ${manifestPath} nests script runners too deeply for static setup. ${example}`,
      };
    const targets = expandRunAllPatterns(link.patterns, scriptKey, scripts);
    if (targets === null || targets.length === 0)
      return {
        outcome: 'refused',
        message: `Script "${scriptKey}" in ${manifestPath} references script pattern "${link.patterns.join(', ')}" that could not be expanded. ${example}`,
      };
    const runs: ResolvedRun[] = [];
    for (const target of targets) {
      const sub = resolveManifestScript(
        scope,
        manifestPath,
        target,
        scripts[target],
        scripts,
        context,
        depth + 1,
      );
      if (sub.outcome === 'refused') return sub;
      if (sub.outcome === 'unknown')
        return {
          outcome: 'refused',
          message: `Script "${target}" in ${manifestPath} runs "${sub.raw}", which is not a recognized test runner. ${example}`,
        };
      runs.push(...sub.runs);
    }
    return { outcome: 'ok', runs };
  }
  if (link.kind === 'task-runner') {
    if (depth >= 2)
      return {
        outcome: 'refused',
        message: `Script "${scriptKey}" in ${manifestPath} nests task runners too deeply for static setup. ${example}`,
      };
    return resolveTaskRunnerRuns(
      link.taskRunner,
      link.env,
      manifestPath,
      scriptKey,
      context,
      depth,
    );
  }
  if (link.kind === 'runner') {
    const envError = envRefusalMessage(link.env, link.runner, manifestPath, scriptKey);
    if (envError !== null) return { outcome: 'refused', message: envError };
    if (link.conflict !== null) {
      return {
        outcome: 'refused',
        message:
          scope === 'root' && scriptKey === 'test'
            ? `Its package.json test script uses "${link.conflict}", which cannot be combined with or dropped from Temrax reports silently. ${example}`
            : `Found a test script in "${manifestPath}" using "${link.conflict}", which cannot be dropped silently. ${example}`,
      };
    }
    return {
      outcome: 'ok',
      runs: [
        {
          runner: link.runner,
          scope,
          args: link.args,
          stripped: link.stripped,
          hadCoverage: link.hadCoverage,
          usedEnvPrefix: link.env.length > 0,
        },
      ],
    };
  }
  // link.kind === 'unknown'
  const envError = envRefusalMessage(link.env, null, manifestPath, scriptKey);
  if (envError !== null) return { outcome: 'refused', message: envError };
  if (inChain) {
    return {
      outcome: 'refused',
      message: `Script "${scriptKey}" in ${manifestPath} includes "${label}", which is not a recognized test runner. ${example}`,
    };
  }
  return { outcome: 'unknown', raw: link.raw };
}

function resolveManifestScript(
  scope: 'root' | string,
  manifestPath: string,
  scriptKey: string,
  scriptValue: string | undefined,
  scripts: Readonly<Record<string, string>>,
  context: ResolutionContext,
  depth: number,
): LinkResolution {
  const chain = parseScriptChain(scriptValue, scriptKey, scripts);
  if (chain.kind === 'empty') return { outcome: 'ok', runs: [] };
  if (chain.kind === 'shell') {
    return {
      outcome: 'refused',
      message:
        scope === 'root' && scriptKey === 'test'
          ? `Its package.json test script uses shell syntax that may run more than one test command. ${example}`
          : `Found a test script in "${manifestPath}" using shell syntax that Temrax does not run automatically. ${example}`,
    };
  }
  const runs: ResolvedRun[] = [];
  for (const item of chain.links) {
    const resolved = resolveParsedLink(
      item.parsed,
      item.label,
      scope,
      manifestPath,
      scriptKey,
      scripts,
      context,
      depth,
      chain.isChain,
    );
    if (resolved.outcome !== 'ok') return resolved;
    runs.push(...resolved.runs);
  }
  return { outcome: 'ok', runs };
}

function isRunCovered(
  run: {
    readonly runner: Runner;
    readonly scope: 'root' | string;
    readonly args: readonly string[];
    readonly hadCoverage: boolean;
  },
  manifest: Manifest | null,
  emitted: readonly EmittedRunner[],
  allMembersCoveredBy: ReadonlySet<Runner>,
  paths: readonly string[],
  read: PresetProject['read'],
): boolean {
  let compareArgs = run.args;
  if (
    run.hadCoverage &&
    !configHasCoverageThresholds(run.scope, run.runner, run.args, paths, read, manifest)
  ) {
    compareArgs = stripCoverageFlag(run.args);
  }
  const scriptConfig = configPathFromArgs(compareArgs);
  const normalizedConfig =
    scriptConfig === null
      ? null
      : run.scope === 'root'
        ? scriptConfig
        : `${run.scope}/${scriptConfig}`;
  return emitted.some((entry) => {
    if (entry.runner !== run.runner) return false;
    if (compareArgs.length === 0) {
      if (run.scope === 'root') return entry.scope === 'root' && entry.extraArgs.length === 0;
      return (
        (entry.scope === run.scope && entry.extraArgs.length === 0) ||
        allMembersCoveredBy.has(run.runner)
      );
    }
    if (entry.scope === run.scope && sameWords(entry.extraArgs, compareArgs)) return true;
    if (
      normalizedConfig !== null &&
      entry.configPath !== null &&
      entry.configPath === normalizedConfig &&
      compareArgs.length <= 2
    )
      return true;
    if (
      isSubsetOnlyArgs(run.runner, compareArgs) &&
      ((entry.scope === run.scope && entry.extraArgs.length === 0) ||
        (run.scope !== 'root' && allMembersCoveredBy.has(run.runner)))
    )
      return true;
    return false;
  });
}

function extraScriptProblem(
  manifestPath: string,
  scope: 'root' | string,
  manifest: Manifest | null,
  emitted: readonly EmittedRunner[],
  allMembersCoveredBy: ReadonlySet<Runner>,
  paths: readonly string[],
  read: PresetProject['read'],
  context: ResolutionContext,
): string | null {
  const scripts = scriptsOf(manifest);
  for (const key of Object.keys(scripts).sort()) {
    if (!extraTestScriptKey.test(key)) continue;
    const rawValue = scripts[key]!;
    if (!isRealTestScript(rawValue)) continue;
    const chain = parseScriptChain(rawValue, key, scripts);
    if (chain.kind === 'empty') continue;
    if (chain.kind === 'shell') {
      if (runnerMention.test(rawValue))
        return `Found test script "${key}" in ${manifestPath} using shell syntax that Temrax does not run automatically. ${example}`;
      continue;
    }
    for (const item of chain.links) {
      const parsed = item.parsed;
      if (parsed.kind === 'build-or-check') continue;
      if (parsed.kind === 'shell') {
        if (runnerMention.test(item.raw))
          return `Found test script "${key}" in ${manifestPath} using shell syntax that Temrax does not run automatically. ${example}`;
        continue;
      }
      if (parsed.kind === 'unsupported')
        return `Found test script "${key}" in ${manifestPath} using ${parsed.runner}, which Temrax has no preset for yet. ${example}`;
      if (parsed.kind === 'dotenv') {
        if (runnerMention.test(item.raw))
          return `Found test script "${key}" in ${manifestPath} loading environment variables with "${parsed.detail}" that Temrax does not run automatically. ${example}`;
        continue;
      }
      if (parsed.kind === 'unknown') {
        const envErr = envRefusalMessage(parsed.env, null, manifestPath, key);
        if (envErr !== null && runnerMention.test(item.raw)) return envErr;
        if (runnerMention.test(item.raw))
          return `Found test script "${key}" in ${manifestPath} that Temrax does not run automatically. ${example}`;
        continue;
      }
      if (parsed.kind === 'task-runner') {
        if (parsed.taskRunner.unsupportedFlag !== null) {
          // Subset-only task runner flags like --affected / --since are covered when all members
          // with the target task are already covered.
          if (parsed.taskRunner.tasks.length === 0) continue;
        }
        const resolved = resolveTaskRunnerRuns(
          { ...parsed.taskRunner, unsupportedFlag: null },
          parsed.env,
          manifestPath,
          key,
          context,
          0,
        );
        if (resolved.outcome === 'refused') return resolved.message;
        if (resolved.outcome !== 'ok') continue;
        for (const run of resolved.runs) {
          const targetManifest =
            run.scope === 'root'
              ? context.rootManifest
              : (context.members.find((m) => m.folder === run.scope)?.manifest ?? null);
          if (!isRunCovered(run, targetManifest, emitted, allMembersCoveredBy, paths, read))
            return `Found test script "${key}" in ${manifestPath} with a configuration Temrax does not run automatically. ${example}`;
        }
        continue;
      }
      if (parsed.kind === 'run-all') {
        const targets = expandRunAllPatterns(parsed.patterns, key, scripts);
        if (targets === null) continue;
        for (const target of targets) {
          const targetParsed = parseScriptLink(scripts[target]!);
          if (targetParsed.kind === 'runner') {
            const envErr = envRefusalMessage(
              targetParsed.env,
              targetParsed.runner,
              manifestPath,
              key,
            );
            if (envErr !== null) return envErr;
            if (
              !isRunCovered(
                {
                  runner: targetParsed.runner,
                  scope,
                  args: targetParsed.args,
                  hadCoverage: targetParsed.hadCoverage,
                },
                manifest,
                emitted,
                allMembersCoveredBy,
                paths,
                read,
              )
            )
              return `Found test script "${key}" in ${manifestPath} with a configuration Temrax does not run automatically. ${example}`;
          }
        }
        continue;
      }
      // parsed.kind === 'runner'
      const envErr = envRefusalMessage(parsed.env, parsed.runner, manifestPath, key);
      if (envErr !== null) return envErr;
      if (parsed.conflict !== null) {
        const snapshotFlag =
          /^(?:-u|--update(?:=.*)?|--updateSnapshot|--update-snapshots(?:=.*)?)$/u;
        if (snapshotFlag.test(parsed.conflict)) {
          const withoutSnapshot = item.raw
            .replace(
              /(?:^|\s)(?:-u|--update(?:=\S+)?|--updateSnapshot|--update-snapshots(?:=\S+)?)(?=\s|$)/gu,
              ' ',
            )
            .trim();
          const retry = parseScriptLink(withoutSnapshot);
          if (
            retry.kind === 'runner' &&
            retry.conflict === null &&
            isRunCovered(
              {
                runner: retry.runner,
                scope,
                args: retry.args,
                hadCoverage: retry.hadCoverage,
              },
              manifest,
              emitted,
              allMembersCoveredBy,
              paths,
              read,
            )
          )
            continue;
        }
        return `Found test script "${key}" in ${manifestPath} with "${parsed.conflict}", which cannot be dropped silently. ${example}`;
      }
      if (
        !isRunCovered(
          {
            runner: parsed.runner,
            scope,
            args: parsed.args,
            hadCoverage: parsed.hadCoverage,
          },
          manifest,
          emitted,
          allMembersCoveredBy,
          paths,
          read,
        )
      )
        return `Found test script "${key}" in ${manifestPath} with a configuration Temrax does not run automatically. ${example}`;
    }
  }
  return null;
}

export function commands({ paths, read }: PresetProject): PresetAnswer {
  const tracked = new Set(paths);
  let rootManifest: Manifest | null = null;
  if (tracked.has('package.json')) {
    const parsed = readJsonRecord(read, 'package.json');
    if (parsed.outcome === 'unreadable') return `Its package.json is unreadable. ${example}`;
    rootManifest = parsed.manifest;
  }

  const members = workspaceFolders(paths, read, rootManifest);
  const managerResult = classifyPackageManager(paths, read, rootManifest, members);
  if (managerResult.outcome === 'refused') return managerResult.message;
  const { manager } = managerResult;

  const memberManifests = new Map<string, Manifest>();
  const memberDescriptors: MemberDescriptor[] = [];
  for (const member of members) {
    const parsed = readJsonRecord(read, `${member}/package.json`);
    if (parsed.outcome === 'unreadable')
      return `Its ${member}/package.json is unreadable. ${example}`;
    memberManifests.set(member, parsed.manifest);
    const projectJsonPath = `${member}/project.json`;
    const projectJson = tracked.has(projectJsonPath)
      ? (() => {
          const proj = readJsonRecord(read, projectJsonPath);
          return proj.outcome === 'read' ? proj.manifest : null;
        })()
      : null;
    memberDescriptors.push({
      folder: member,
      name: typeof parsed.manifest['name'] === 'string' ? parsed.manifest['name'] : null,
      manifest: parsed.manifest,
      projectJson,
    });
  }

  const nestedProblem = nestedProjectProblem(paths, read, members);
  if (nestedProblem !== null) return nestedProblem;

  const rootDeps = dependenciesOf(rootManifest);
  const allDeps = new Set(rootDeps);
  for (const manifest of memberManifests.values())
    for (const dep of dependenciesOf(manifest)) allDeps.add(dep);

  const unsupportedDep = unsupportedRunners.find((name) => allDeps.has(name));
  if (unsupportedDep !== undefined)
    return `Temrax has no preset for ${unsupportedDep} yet. ${example}`;

  const rootFiles = filesInFolder(paths, '.');
  const rootScripts = scriptsOf(rootManifest);
  const rawScript = rootScripts['test'];
  const turboRootTasks = turboRootTasksOf(read, tracked);
  const context: ResolutionContext = {
    members: memberDescriptors,
    rootManifest,
    rootScripts,
    turboRootTasks,
  };

  const rootChain = parseScriptChain(rawScript, 'test', rootScripts);
  const usedTaskRunner =
    rootChain.kind === 'links' &&
    rootChain.links.some(
      (item) => item.parsed.kind === 'task-runner' || item.parsed.kind === 'run-all',
    );
  const usedChain = rootChain.kind === 'links' && rootChain.isChain;
  const rootFollowed = rootChain.kind === 'links' && rootChain.followed;

  const rootResolution = resolveManifestScript(
    'root',
    'package.json',
    'test',
    rawScript,
    rootScripts,
    context,
    0,
  );
  if (rootResolution.outcome === 'refused') return rootResolution.message;

  const rootRuns = rootResolution.outcome === 'ok' ? rootResolution.runs : [];
  const rootScriptUnknown = rootResolution.outcome === 'unknown';
  const usedEnvPrefix = rootRuns.some((run) => run.usedEnvPrefix);

  // Resolve standalone workspace member `scripts.test` entries when not already resolved via root task runner.
  const runsByMember = new Map<string, ResolvedRun[]>();
  for (const run of rootRuns) {
    if (run.scope === 'root') continue;
    const list = runsByMember.get(run.scope) ?? [];
    list.push(run);
    runsByMember.set(run.scope, list);
  }
  const memberOwnRuns = new Map<string, readonly ResolvedRun[]>();
  for (const member of members) {
    if (runsByMember.has(member)) continue;
    const memberScripts = scriptsOf(memberManifests.get(member) ?? null);
    if (!isRealTestScript(memberScripts['test'])) continue;
    const resolved = resolveManifestScript(
      member,
      `${member}/package.json`,
      'test',
      memberScripts['test'],
      memberScripts,
      context,
      0,
    );
    if (resolved.outcome === 'refused') return resolved.message;
    if (resolved.outcome === 'unknown')
      return `Found a test script in "${member}/package.json" that Temrax does not run from the workspace root. ${example}`;
    memberOwnRuns.set(member, resolved.runs);
  }

  const rootRunnerRuns = rootRuns.filter((run) => run.scope === 'root');
  const singleRootRun =
    !usedTaskRunner && !usedChain && rootRunnerRuns.length === 1 ? rootRunnerRuns[0]! : null;
  const rootRunner = singleRootRun?.runner ?? null;
  const rootExtraArgs = singleRootRun?.args ?? [];
  const rootScriptStripped = singleRootRun?.stripped ?? false;

  // --- Static config / dependency discovery ---
  const rootJestConfigFile = rootFiles.find((name) => jestConfigFile.test(name));
  const rootHasJestConfig =
    rootJestConfigFile !== undefined || rootManifest?.['jest'] !== undefined;
  const jestMemberEntries = members
    .map((member) => {
      const config = filesInFolder(paths, member).find((name) => jestConfigFile.test(name));
      const inlineConfig = memberManifests.get(member)?.['jest'] !== undefined;
      const declared = dependenciesOf(memberManifests.get(member) ?? null).has('jest');
      const own = memberOwnRuns.get(member);
      const runsJest = own?.some((run) => run.runner === 'jest') ?? false;
      const hasCustomJestArgs =
        own?.some((run) => run.runner === 'jest' && run.args.length > 0) ?? false;
      return { member, config, inlineConfig, declared, runsJest, hasCustomJestArgs };
    })
    .filter(({ config, inlineConfig, declared, runsJest }) =>
      Boolean(config !== undefined || inlineConfig || declared || runsJest),
    );
  const jestConfigMembers = jestMemberEntries.filter(
    ({ config, inlineConfig }) => config !== undefined || inlineConfig,
  );
  const jestMembers = jestMemberEntries.map(({ member }) => member);
  const rootJestText = rootJestConfigFile !== undefined ? read(rootJestConfigFile) : null;
  const rootJestHasProjects =
    (isRecord(rootManifest?.['jest']) && 'projects' in rootManifest['jest']) ||
    hasKeyInConfig(rootJestText, ['projects']);

  if (
    !usedTaskRunner &&
    rootHasJestConfig &&
    jestConfigMembers.length > 0 &&
    !rootJestHasProjects
  ) {
    const first = jestConfigMembers.find((entry) => !memberOwnRuns.has(entry.member));
    if (first !== undefined) {
      const where =
        first.config !== undefined
          ? `${first.member}/${first.config}`
          : `${first.member}/package.json`;
      return `Found member Jest configuration in "${where}", but the root Jest configuration does not declare "projects". Add "projects" to the root Jest configuration, or ${example}`;
    }
  }

  const rootVitestConfig = rootFiles.find((name) => vitestConfigFile.test(name));
  const rootVitestText = rootVitestConfig !== undefined ? read(rootVitestConfig) : null;
  const rootVitestCoversMembers =
    rootVitestConfig !== undefined &&
    (/^vitest\.workspace\./u.test(rootVitestConfig) ||
      hasKeyInConfig(rootVitestText, ['projects', 'workspace']));

  const vitestMemberEntries = members
    .map((member) => {
      const config = filesInFolder(paths, member).find((name) => vitestConfigFile.test(name));
      const declared = dependenciesOf(memberManifests.get(member) ?? null).has('vitest');
      const own = memberOwnRuns.get(member);
      const runsVitest = own?.some((run) => run.runner === 'vitest') ?? false;
      return { member, config, declared, runsVitest, own };
    })
    .filter(({ config, declared, runsVitest }) =>
      Boolean(config !== undefined || declared || runsVitest),
    );
  const vitestConfigMembers = vitestMemberEntries.filter(({ config }) => config !== undefined);

  if (
    !usedTaskRunner &&
    rootVitestConfig !== undefined &&
    vitestConfigMembers.length > 0 &&
    !rootVitestCoversMembers
  ) {
    const firstWithoutScript = vitestConfigMembers.find(
      (entry) => !memberOwnRuns.has(entry.member),
    );
    if (firstWithoutScript !== undefined) {
      return `Found member Vitest configuration in "${firstWithoutScript.member}/${firstWithoutScript.config}", but root ${rootVitestConfig} does not declare "projects" or "workspace". ${example}`;
    }
  }

  const rootPlaywrightConfig = rootFiles.find((name) => playwrightConfigFile.test(name));
  const playwrightMembers = members
    .map((member) => {
      const config = filesInFolder(paths, member).find((name) => playwrightConfigFile.test(name));
      const declared = dependenciesOf(memberManifests.get(member) ?? null).has('@playwright/test');
      const own = memberOwnRuns.get(member);
      const runsPlaywright = own?.some((run) => run.runner === 'playwright') ?? false;
      return { member, config, declared, runsPlaywright, own };
    })
    .filter(({ config, declared, runsPlaywright }) =>
      Boolean(config !== undefined || declared || runsPlaywright),
    );

  // --- Assemble final list of commands cleanly ---
  const resultCommands: PresetCommand[] = [];
  const emitted: EmittedRunner[] = [];
  const environment: string[] = [];
  const usedNames = new Set<string>();
  const coveredMembers = new Set<string>();
  const allMembersCoveredBy = new Set<Runner>();
  const emittedKeys = new Set<string>();

  const runKey = (runner: Runner, scope: 'root' | string, args: readonly string[]) =>
    `${runner}\0${scope}\0${args.join('\0')}`;

  const addEnvironment = (name: string) => {
    if (!environment.includes(name)) environment.push(name);
  };

  const emitCommandForRun = (
    run: {
      readonly runner: Runner;
      readonly scope: 'root' | string;
      readonly args: readonly string[];
    },
    preferLegacyName: boolean,
    jestProjectsMembers?: readonly string[],
  ): string | null => {
    const key = runKey(run.runner, run.scope, run.args);
    if (emittedKeys.has(key)) return null;
    emittedKeys.add(key);

    const isRoot = run.scope === 'root';
    let scopedArgs = run.args;
    if (!isRoot) {
      const scoped = scopeArgsForMember(run.runner, run.scope, run.args);
      if (scoped.unsupported !== null)
        return `Found unsupported path argument "${scoped.unsupported}" in "${run.scope}/package.json". ${example}`;
      scopedArgs = scoped.args;
    }

    if (run.runner === 'node') {
      const name = uniqueCommandName(
        isRoot && preferLegacyName ? 'javascript' : 'node',
        isRoot ? null : run.scope,
        usedNames,
      );
      const file = isRoot && usedNames.size === 1 ? '{reports}/node.xml' : `{reports}/${name}.xml`;
      resultCommands.push({
        name,
        tool: 'node',
        args: ['--test-reporter=junit', `--test-reporter-destination=${file}`, ...scopedArgs],
        format: 'junit-xml',
        reports: [{ files: file }],
      });
      emitted.push({ runner: 'node', scope: run.scope, extraArgs: run.args, configPath: null });
      if (isRoot && run.args.length === 1 && run.args[0] === '--test')
        allMembersCoveredBy.add('node');
      if (!isRoot) coveredMembers.add(run.scope);
      return null;
    }

    if (run.runner === 'vitest') {
      const name = uniqueCommandName(
        isRoot && preferLegacyName ? 'javascript' : 'vitest',
        isRoot ? null : run.scope,
        usedNames,
      );
      const file =
        isRoot && name === 'javascript'
          ? '{reports}/vitest.xml'
          : isRoot && name === 'vitest'
            ? '{reports}/vitest.xml'
            : `{reports}/${name}.xml`;
      if (isRoot) {
        resultCommands.push({
          name,
          tool: 'npx',
          args: [
            '--no-install',
            'vitest',
            'run',
            ...scopedArgs,
            '--reporter=junit',
            `--outputFile=${file}`,
          ],
          format: 'junit-xml',
          reports: [{ files: file }],
        });
        emitted.push({
          runner: 'vitest',
          scope: 'root',
          extraArgs: run.args,
          configPath: configPathFromArgs(run.args) ?? rootVitestConfig ?? null,
        });
        if (run.args.length === 0 && !useMemberVitest) allMembersCoveredBy.add('vitest');
      } else {
        const memberConfig = filesInFolder(paths, run.scope).find((fileName) =>
          vitestConfigFile.test(fileName),
        );
        const memberHasConfigFlag = hasFlag(scopedArgs, ['--config', '-c']);
        const memberHasRootFlag = hasFlag(scopedArgs, ['--root', '-r']);
        resultCommands.push({
          name,
          tool: 'npx',
          args: [
            '--no-install',
            'vitest',
            'run',
            ...(memberHasRootFlag ? [] : ['--root', run.scope]),
            ...(memberConfig !== undefined && !memberHasConfigFlag
              ? ['--config', memberConfig]
              : []),
            ...scopedArgs,
            '--reporter=junit',
            `--outputFile=${file}`,
          ],
          format: 'junit-xml',
          reports: [{ files: file }],
        });
        emitted.push({
          runner: 'vitest',
          scope: run.scope,
          extraArgs: run.args,
          configPath:
            configPathFromArgs(run.args) !== null
              ? `${run.scope}/${configPathFromArgs(run.args)!}`
              : memberConfig === undefined
                ? null
                : `${run.scope}/${memberConfig}`,
        });
        coveredMembers.add(run.scope);
      }
      return null;
    }

    if (run.runner === 'jest') {
      const name = uniqueCommandName('jest', isRoot ? null : run.scope, usedNames);
      const file = isRoot && name === 'jest' ? '{reports}/jest.json' : `{reports}/${name}.json`;
      if (isRoot) {
        const useProjects = jestProjectsMembers !== undefined && jestProjectsMembers.length > 0;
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
            ...(useProjects ? ['--projects', ...jestProjectsMembers] : []),
            ...scopedArgs,
          ],
          format: 'jest-json',
          reports: [{ files: file }],
        });
        emitted.push({
          runner: 'jest',
          scope: 'root',
          extraArgs: run.args,
          configPath: configPathFromArgs(run.args) ?? rootJestConfigFile ?? null,
        });
        const scriptSelectsScope = hasFlag(run.args, [
          '--config',
          '-c',
          '--projects',
          '--selectProjects',
        ]);
        if (useProjects) {
          for (const member of jestProjectsMembers) coveredMembers.add(member);
        } else if (!scriptSelectsScope) {
          allMembersCoveredBy.add('jest');
        }
      } else {
        const memberConfig = filesInFolder(paths, run.scope).find((fileName) =>
          jestConfigFile.test(fileName),
        );
        const memberHasConfigFlag = hasFlag(scopedArgs, ['--config', '-c', '--projects']);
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
            ...(!memberHasConfigFlag
              ? memberConfig !== undefined
                ? ['--config', `${run.scope}/${memberConfig}`]
                : ['--projects', run.scope]
              : []),
            ...scopedArgs,
          ],
          format: 'jest-json',
          reports: [{ files: file }],
        });
        emitted.push({
          runner: 'jest',
          scope: run.scope,
          extraArgs: run.args,
          configPath:
            configPathFromArgs(scopedArgs) ??
            (memberConfig === undefined ? null : `${run.scope}/${memberConfig}`),
        });
        coveredMembers.add(run.scope);
      }
      return null;
    }

    if (run.runner === 'bun') {
      const name = uniqueCommandName('bun', isRoot ? null : run.scope, usedNames);
      const file = isRoot && name === 'bun' ? '{reports}/bun.xml' : `{reports}/${name}.xml`;
      resultCommands.push({
        name,
        tool: 'bun',
        args: ['test', '--reporter=junit', `--reporter-outfile=${file}`, ...scopedArgs],
        format: 'junit-xml',
        reports: [{ files: file }],
      });
      emitted.push({ runner: 'bun', scope: run.scope, extraArgs: run.args, configPath: null });
      if (isRoot && run.args.length === 0) allMembersCoveredBy.add('bun');
      if (!isRoot) coveredMembers.add(run.scope);
      return null;
    }

    // Playwright
    if (isRoot) {
      const name = uniqueCommandName('playwright', null, usedNames);
      const explicitConfig = configPathFromArgs(run.args);
      resultCommands.push({
        name,
        tool: 'npx',
        args: [
          '--no-install',
          'playwright',
          'test',
          ...scopedArgs,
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
        extraArgs: run.args,
        configPath: explicitConfig ?? rootPlaywrightConfig ?? null,
      });
      if (explicitConfig !== null) {
        for (const { member, config } of playwrightMembers) {
          if (config !== undefined && explicitConfig === `${member}/${config}`)
            coveredMembers.add(member);
        }
      }
      addEnvironment('PLAYWRIGHT_BROWSERS_PATH');
      return null;
    }

    const memberConfig = filesInFolder(paths, run.scope).find((fileName) =>
      playwrightConfigFile.test(fileName),
    );
    const memberHasConfigFlag = hasFlag(scopedArgs, ['--config', '-c']);
    if (!memberHasConfigFlag && memberConfig === undefined)
      return `Found @playwright/test in "${run.scope}" without a playwright.config file. ${example}`;
    const name = uniqueCommandName('playwright', run.scope, usedNames);
    resultCommands.push({
      name,
      tool: 'npx',
      args: [
        '--no-install',
        'playwright',
        'test',
        ...(memberHasConfigFlag ? [] : [`--config=${run.scope}/${memberConfig}`]),
        ...scopedArgs,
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
      scope: run.scope,
      extraArgs: run.args,
      configPath:
        configPathFromArgs(scopedArgs) ??
        (memberConfig === undefined ? null : `${run.scope}/${memberConfig}`),
    });
    coveredMembers.add(run.scope);
    addEnvironment('PLAYWRIGHT_BROWSERS_PATH');
    return null;
  };

  let rootScriptSelectsScope = false;
  let jestUsesProjectsFlag = false;
  let hasRootVitest = false;
  let useMemberVitest = false;
  let hasJest = false;
  let hasBunTest = false;
  let hasRootPlaywright = false;
  let nodeTestArgs: readonly string[] | null = null;

  if (usedTaskRunner || usedChain) {
    useMemberVitest =
      rootRuns.some((run) => run.runner === 'vitest' && run.scope !== 'root') ||
      [...memberOwnRuns.values()].some((runs) => runs.some((run) => run.runner === 'vitest'));
    for (const run of rootRuns) {
      const error = emitCommandForRun(run, false);
      if (error !== null) return error;
    }
    // Also add standalone member scripts not already emitted by the task runner/chain.
    for (const [member, runs] of memberOwnRuns.entries()) {
      for (const run of runs) {
        const error = emitCommandForRun(run, false);
        if (error !== null) return error;
      }
      coveredMembers.add(member);
    }
    // Also include root Playwright or member Playwright configs not already emitted.
    if (
      rootPlaywrightConfig !== undefined &&
      !emitted.some((entry) => entry.runner === 'playwright' && entry.scope === 'root')
    ) {
      const error = emitCommandForRun({ runner: 'playwright', scope: 'root', args: [] }, false);
      if (error !== null) return error;
    }
    for (const { member, config } of playwrightMembers) {
      if (emitted.some((entry) => entry.runner === 'playwright' && entry.scope === member))
        continue;
      if (config === undefined) continue;
      const error = emitCommandForRun({ runner: 'playwright', scope: member, args: [] }, false);
      if (error !== null) return error;
    }
    hasJest = emitted.some((entry) => entry.runner === 'jest');
    hasBunTest = emitted.some((entry) => entry.runner === 'bun');
    hasRootVitest = emitted.some((entry) => entry.runner === 'vitest' && entry.scope === 'root');
    useMemberVitest = emitted.some((entry) => entry.runner === 'vitest' && entry.scope !== 'root');
    hasRootPlaywright = emitted.some(
      (entry) => entry.runner === 'playwright' && entry.scope === 'root',
    );
  } else {
    // --- Standard single-script or config-driven discovery ---
    hasJest =
      rootHasJestConfig || rootDeps.has('jest') || jestMembers.length > 0 || rootRunner === 'jest';

    hasRootVitest =
      rootVitestConfig !== undefined ||
      rootRunner === 'vitest' ||
      (rootDeps.has('vitest') && vitestConfigMembers.length === 0 && memberOwnRuns.size === 0);
    useMemberVitest =
      (rootVitestConfig === undefined &&
        rootRunner !== 'vitest' &&
        vitestConfigMembers.length > 0) ||
      (vitestMemberEntries.length > 0 &&
        !rootVitestCoversMembers &&
        vitestMemberEntries.some((entry) => memberOwnRuns.has(entry.member)));

    const rootPlaywrightExplicitConfig =
      rootRunner === 'playwright' ? configPathFromArgs(rootExtraArgs) : null;
    hasRootPlaywright =
      rootPlaywrightConfig !== undefined ||
      rootRunner === 'playwright' ||
      (rootDeps.has('@playwright/test') && playwrightMembers.length === 0);
    const uncoveredPlaywrightMembers = playwrightMembers.filter(
      ({ member, config }) =>
        config === undefined || rootPlaywrightExplicitConfig !== `${member}/${config}`,
    );

    nodeTestArgs = rootRunner === 'node' ? rootExtraArgs : null;
    const bunfigText = tracked.has('bunfig.toml') ? read('bunfig.toml') : null;
    const explicitBunTest = rootRunner === 'bun';
    const implicitBunTest =
      manager === 'bun' &&
      !hasJest &&
      !hasRootVitest &&
      !useMemberVitest &&
      nodeTestArgs === null &&
      memberOwnRuns.size === 0 &&
      (allDeps.has('@types/bun') ||
        allDeps.has('bun-types') ||
        (bunfigText !== null && bunfigHasTestSection(bunfigText)) ||
        paths.some((path) => bunTestFile.test(path)));
    hasBunTest = explicitBunTest || implicitBunTest;

    if (hasBunTest && bunfigText !== null && bunfigSetsJunit(bunfigText))
      return 'Its bunfig.toml configures [test.reporter] junit, which overrides --reporter-outfile in Bun. Remove that setting, or pass --test-command "bun test" --test-reports "<path>".';

    const nonDefaultMemberRuns: ResolvedRun[] = [];
    for (const [member, runs] of memberOwnRuns.entries()) {
      for (const run of runs) {
        const coveredByRootJest =
          run.runner === 'jest' &&
          hasJest &&
          run.args.length === 0 &&
          (rootHasJestConfig
            ? rootJestHasProjects
            : !jestMemberEntries.some((e) => e.hasCustomJestArgs));
        const coveredByRootVitest =
          run.runner === 'vitest' &&
          hasRootVitest &&
          !useMemberVitest &&
          run.args.length === 0 &&
          (rootVitestConfig === undefined || rootVitestCoversMembers);
        const coveredByRootBun = run.runner === 'bun' && hasBunTest && run.args.length === 0;
        if (coveredByRootJest || coveredByRootVitest || coveredByRootBun) continue;
        if (run.runner === 'vitest' && useMemberVitest) continue;
        if (
          run.runner === 'playwright' &&
          uncoveredPlaywrightMembers.some((e) => e.member === member)
        )
          continue;
        nonDefaultMemberRuns.push(run);
      }
    }

    const onlySingleLegacyRunner =
      !hasJest &&
      !hasBunTest &&
      !hasRootPlaywright &&
      uncoveredPlaywrightMembers.length === 0 &&
      !useMemberVitest &&
      nonDefaultMemberRuns.length === 0 &&
      Number(nodeTestArgs !== null) + Number(hasRootVitest) === 1;

    if (nodeTestArgs !== null) {
      const error = emitCommandForRun(
        { runner: 'node', scope: 'root', args: nodeTestArgs },
        onlySingleLegacyRunner,
      );
      if (error !== null) return error;
    }

    if (hasRootVitest) {
      const extraArgs = rootRunner === 'vitest' ? rootExtraArgs : [];
      const error = emitCommandForRun(
        { runner: 'vitest', scope: 'root', args: extraArgs },
        onlySingleLegacyRunner,
      );
      if (error !== null) return error;
    }

    if (useMemberVitest) {
      for (const { member, own } of vitestMemberEntries) {
        const vitestRuns = own?.filter((run) => run.runner === 'vitest') ?? [];
        if (vitestRuns.length > 0) {
          for (const run of vitestRuns) {
            const error = emitCommandForRun(run, false);
            if (error !== null) return error;
          }
        } else {
          const error = emitCommandForRun({ runner: 'vitest', scope: member, args: [] }, false);
          if (error !== null) return error;
        }
      }
    }

    if (hasJest) {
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
      const error = emitCommandForRun(
        { runner: 'jest', scope: 'root', args: extraArgs },
        false,
        useProjectsFlag ? jestMembers : undefined,
      );
      if (error !== null) return error;
    }

    if (hasBunTest) {
      const extraArgs = rootRunner === 'bun' ? rootExtraArgs : [];
      const error = emitCommandForRun({ runner: 'bun', scope: 'root', args: extraArgs }, false);
      if (error !== null) return error;
    }

    const totalPlaywright = Number(hasRootPlaywright) + uncoveredPlaywrightMembers.length;
    if (hasRootPlaywright) {
      const extraArgs = rootRunner === 'playwright' ? rootExtraArgs : [];
      const error = emitCommandForRun(
        { runner: 'playwright', scope: 'root', args: extraArgs },
        false,
      );
      if (error !== null) return error;
    }
    if (uncoveredPlaywrightMembers.length > 0) {
      for (const { member, config, own } of uncoveredPlaywrightMembers) {
        if (config === undefined)
          return `Found @playwright/test in "${member}" without a playwright.config file. ${example}`;
        const pwRuns = own?.filter((run) => run.runner === 'playwright') ?? [];
        const extraArgs = pwRuns[0]?.args ?? [];
        const scoped = scopeArgsForMember('playwright', member, extraArgs);
        if (scoped.unsupported !== null)
          return `Found unsupported path argument "${scoped.unsupported}" in "${member}/package.json". ${example}`;
        const memberHasConfigFlag = hasFlag(scoped.args, ['--config', '-c']);
        const name = uniqueCommandName(
          'playwright',
          totalPlaywright === 1 ? null : member,
          usedNames,
        );
        resultCommands.push({
          name,
          tool: 'npx',
          args: [
            '--no-install',
            'playwright',
            'test',
            ...(memberHasConfigFlag ? [] : [`--config=${member}/${config}`]),
            ...scoped.args,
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
          configPath: configPathFromArgs(scoped.args) ?? `${member}/${config}`,
        });
        coveredMembers.add(member);
      }
      addEnvironment('PLAYWRIGHT_BROWSERS_PATH');
    }

    for (const run of nonDefaultMemberRuns) {
      const error = emitCommandForRun(run, false);
      if (error !== null) return error;
    }
  }

  if (resultCommands.length > MAXIMUM_COMMANDS)
    return `Found ${resultCommands.length} JavaScript test commands, and Temrax runs at most ${MAXIMUM_COMMANDS}. ${example}`;

  if (resultCommands.length === 0) {
    if (!isRealTestScript(rawScript)) {
      const ownPaths = paths.filter((path) => !path.split('/').includes('node_modules'));
      const discoveredTest = ownPaths.find((path) => jsTestFile.test(path));
      if (discoveredTest !== undefined)
        return `Found JavaScript or TypeScript tests (${discoveredTest}), but no recognized test runner or script in package.json. ${example}`;
      return { commands: [], environment: [], keepAdapter: manager === 'npm-or-pnpm' };
    }
    return `Temrax does not know the test script of its package.json. ${example}`;
  }

  if (isRealTestScript(rawScript) && rootScriptUnknown)
    return `Its package.json test script does not match the detected test runner. ${example}`;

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
    paths,
    read,
    context,
  );
  if (rootExtraProblem !== null) return rootExtraProblem;
  for (const member of members) {
    const memberExtraProblem = extraScriptProblem(
      `${member}/package.json`,
      member,
      memberManifests.get(member) ?? null,
      emitted,
      allMembersCoveredBy,
      paths,
      read,
      context,
    );
    if (memberExtraProblem !== null) return memberExtraProblem;
  }

  const allEmittedAtRoot = emitted.every((entry) => entry.scope === 'root');
  const rootScriptFitsLegacyNode =
    !rootFollowed &&
    !usedTaskRunner &&
    !usedChain &&
    !usedEnvPrefix &&
    (!isRealTestScript(rawScript) ||
      (rootRunner === 'node' && !rootScriptStripped) ||
      ((rootRunner === 'vitest' || rootRunner === 'playwright') &&
        rootExtraArgs.length === 0 &&
        !rootScriptStripped));

  const keepAdapter =
    manager === 'npm-or-pnpm' &&
    !hasJest &&
    !hasBunTest &&
    !useMemberVitest &&
    allEmittedAtRoot &&
    rootScriptFitsLegacyNode;

  return { commands: resultCommands, environment, keepAdapter };
}
