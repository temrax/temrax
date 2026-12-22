// JavaScript and TypeScript (`docs/technologies/javascript.md`): Jest, Yarn Classic and Yarn Berry
// (`nodeLinker: node-modules`), Bun (`bun test` and Bun workspaces), Playwright alongside them,
// and JavaScript/TypeScript beside other technologies. Working npm and pnpm projects keep the
// standard Node adapter (`keepAdapter: true`). Any discovered test project, runner, script, or
// test file that this preset cannot run is refused with its path rather than skipped in silence.
import { posix } from 'node:path';
import { commandWords } from '../commands/command-line.ts';
import type { PresetAnswer, PresetCommand, PresetProject } from './types.ts';

export const title = 'JavaScript';
export const markers = ['package.json', 'bun.lock', 'bun.lockb', 'bunfig.toml'];

type PackageManager = 'npm-or-pnpm' | 'yarn' | 'bun';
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
  /(?:^|\/)(?:node_modules|vendor|third_party|tests?|__tests__|testdata|fixtures|examples?|samples?|docs)\//u;
const jestConfigFile = /^jest\.config\.(?:[cm]?[jt]s|json)$/u;
const vitestConfigFile = /^vitest\.(?:config|workspace)\.(?:[cm]?[jt]s|json)$/u;
const playwrightConfigFile = /^playwright(?:-ct)?\.config\.[cm]?[jt]s$/u;
const denoConfigFile = /(?:^|\/)deno\.jsonc?$/u;
const bunTestFile = /(?:^|\/)(?:.+[._](?:test|spec))\.[cm]?[jt]sx?$/u;
const jsTestFile = /(?:^|\/)(?:.+[._](?:test|spec)|__tests__\/[^/]+)\.[cm]?[jt]sx?$/u;
const shellSyntax = /[&|;<>`$()\\'"%!^]/u;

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

function scriptOf(manifest: Manifest | null): string | undefined {
  const scripts = manifest?.['scripts'];
  if (!isRecord(scripts)) return undefined;
  const value = scripts['test'];
  return typeof value === 'string' ? value.trim() : undefined;
}

function isRealTestScript(script: string | undefined): script is string {
  return script !== undefined && script.length > 0 && !/no test specified/u.test(script);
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
    if (folder === '.' || folder.split('/').includes('node_modules')) continue;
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

function parseNodeTestArgs(script: string | undefined): readonly string[] | null {
  if (script === undefined || !/^node\s/u.test(script)) return null;
  const words = commandWords(script);
  if (words === null || words[0] !== 'node') return null;
  const args = words.slice(1);
  if (!args.includes('--test') || args.some((arg) => arg.startsWith('--test-reporter')))
    return null;
  return args;
}

function parseBunTest(script: string | undefined): boolean {
  if (script === undefined || !/^bun\s+test(?:\s|$)/u.test(script)) return false;
  return commandWords(script) !== null;
}

function scriptInvokesTool(script: string | undefined, tool: string): boolean {
  if (script === undefined) return false;
  const words = commandWords(script);
  if (words === null) return false;
  const index =
    words[0] === 'npx' || words[0] === 'yarn' || words[0] === 'pnpm' || words[0] === 'bunx'
      ? words[1] === '--no-install' || words[1] === 'exec'
        ? 2
        : 1
      : 0;
  return words[index] === tool;
}

function scriptFitsNodeAdapter(
  script: string | undefined,
  nodeTestArgs: readonly string[] | null,
): boolean {
  if (script === undefined || nodeTestArgs !== null) return true;
  if (shellSyntax.test(script)) return false;
  const first = script.split(/\s+/u)[0];
  return first === 'vitest' || first === 'playwright';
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
    if (denoConfigFile.test(path))
      return `Found Deno configuration (${path}). Temrax has no preset for Deno yet. Name its test command, for example --test-command "deno test --junit-path={reports}/deno.xml" --test-reports "{reports}/deno.xml".`;
    if (posix.basename(path) !== 'package.json') continue;
    const folder = posix.dirname(path);
    if (folder === '.' || memberSet.has(folder)) continue;
    nestedFolders.add(folder);
  }
  for (const folder of [...nestedFolders].sort()) {
    const manifestPath = `${folder}/package.json`;
    const parsed = readManifest(read, manifestPath);
    if (parsed.outcome === 'unreadable') return `Its ${manifestPath} is unreadable. ${example}`;
    const deps = dependenciesOf(parsed.manifest);
    const nestedScript = scriptOf(parsed.manifest);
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
  const script = scriptOf(rootManifest);

  if (isRealTestScript(script) && commandWords(script) === null)
    return `Its package.json test script uses shell syntax that may run more than one test command. ${example}`;

  const unsupported = unsupportedRunners.find(
    (name) => allDeps.has(name) || scriptInvokesTool(script, name),
  );
  if (unsupported !== undefined) return `Temrax has no preset for ${unsupported} yet. ${example}`;

  const nodeTestArgs = parseNodeTestArgs(script);
  const rootHasJestConfig =
    rootFiles.some((name) => jestConfigFile.test(name)) || rootManifest?.['jest'] !== undefined;
  const jestMembers = members.filter(
    (member) =>
      filesInFolder(paths, member).some((name) => jestConfigFile.test(name)) ||
      memberManifests.get(member)?.['jest'] !== undefined ||
      dependenciesOf(memberManifests.get(member) ?? null).has('jest'),
  );
  const hasJest =
    rootHasJestConfig ||
    rootDeps.has('jest') ||
    jestMembers.length > 0 ||
    scriptInvokesTool(script, 'jest');

  const hasVitest =
    allDeps.has('vitest') ||
    rootFiles.some((name) => vitestConfigFile.test(name)) ||
    members.some((member) =>
      filesInFolder(paths, member).some((name) => vitestConfigFile.test(name)),
    ) ||
    scriptInvokesTool(script, 'vitest');

  const rootPlaywrightConfig = rootFiles.find((name) => playwrightConfigFile.test(name));
  const playwrightMembers = members
    .map((member) => ({
      member,
      config: filesInFolder(paths, member).find((name) => playwrightConfigFile.test(name)),
      declared: dependenciesOf(memberManifests.get(member) ?? null).has('@playwright/test'),
    }))
    .filter(({ config, declared }) => config !== undefined || declared);
  const memberPlaywrightConfigs = playwrightMembers.filter(
    (
      entry,
    ): entry is { readonly member: string; readonly config: string; readonly declared: boolean } =>
      entry.config !== undefined,
  );
  const useMemberPlaywright =
    rootPlaywrightConfig === undefined && memberPlaywrightConfigs.length > 0;
  const hasRootPlaywright =
    !useMemberPlaywright &&
    (rootPlaywrightConfig !== undefined ||
      rootDeps.has('@playwright/test') ||
      scriptInvokesTool(script, 'playwright'));

  const bunfigText = tracked.has('bunfig.toml') ? read('bunfig.toml') : null;
  const explicitBunTest = parseBunTest(script);
  const implicitBunTest =
    manager === 'bun' &&
    !hasJest &&
    !hasVitest &&
    nodeTestArgs === null &&
    (allDeps.has('@types/bun') ||
      allDeps.has('bun-types') ||
      (bunfigText !== null && bunfigHasTestSection(bunfigText)) ||
      paths.some((path) => bunTestFile.test(path)));
  const hasBunTest = explicitBunTest || implicitBunTest;

  if (hasBunTest && bunfigText !== null && bunfigSetsJunit(bunfigText))
    return 'Its bunfig.toml configures [test.reporter] junit, which overrides --reporter-outfile in Bun. Remove that setting, or pass --test-command "bun test" --test-reports "<path>".';

  // Ensure every workspace member's test script is covered by the root commands we emit.
  for (const member of members) {
    const memberScript = scriptOf(memberManifests.get(member) ?? null);
    if (!isRealTestScript(memberScript)) continue;
    const coveredByRoot =
      (hasJest && scriptInvokesTool(memberScript, 'jest')) ||
      (hasVitest && scriptInvokesTool(memberScript, 'vitest')) ||
      (hasBunTest && parseBunTest(memberScript)) ||
      (playwrightMembers.some((entry) => entry.member === member) &&
        scriptInvokesTool(memberScript, 'playwright'));
    if (!coveredByRoot)
      return `Found a test script in "${member}/package.json" that Temrax does not run from the workspace root. ${example}`;
  }

  const resultCommands: PresetCommand[] = [];
  const environment: string[] = [];

  const onlySingleLegacyRunner =
    !hasJest &&
    !hasBunTest &&
    !hasRootPlaywright &&
    playwrightMembers.length === 0 &&
    Number(nodeTestArgs !== null) + Number(hasVitest) === 1;

  if (nodeTestArgs !== null) {
    const file = '{reports}/node.xml';
    resultCommands.push({
      name: onlySingleLegacyRunner ? 'javascript' : 'node',
      tool: 'node',
      args: ['--test-reporter=junit', `--test-reporter-destination=${file}`, ...nodeTestArgs],
      format: 'junit-xml',
      reports: [{ files: file }],
    });
  }

  if (hasVitest) {
    const file = '{reports}/vitest.xml';
    resultCommands.push({
      name: onlySingleLegacyRunner ? 'javascript' : 'vitest',
      tool: 'npx',
      args: ['--no-install', 'vitest', 'run', '--reporter=junit', `--outputFile=${file}`],
      format: 'junit-xml',
      reports: [{ files: file }],
    });
  }

  if (hasJest) {
    const file = '{reports}/jest.json';
    const useProjectsFlag = !rootHasJestConfig && jestMembers.length > 0;
    resultCommands.push({
      name: 'jest',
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
      ],
      format: 'jest-json',
      reports: [{ files: file }],
    });
  }

  if (hasBunTest) {
    const file = '{reports}/bun.xml';
    resultCommands.push({
      name: 'bun',
      tool: 'bun',
      args: ['test', '--reporter=junit', `--reporter-outfile=${file}`],
      format: 'junit-xml',
      reports: [{ files: file }],
    });
  }

  if (hasRootPlaywright) {
    resultCommands.push({
      name: 'playwright',
      tool: 'npx',
      args: [
        '--no-install',
        'playwright',
        'test',
        '--reporter=junit',
        '--retries=0',
        '--forbid-only',
        '--update-snapshots=none',
        '--output={reports}/playwright',
      ],
      format: 'junit-xml',
      reports: 'stdout',
    });
    environment.push('PLAYWRIGHT_BROWSERS_PATH');
  } else if (playwrightMembers.length > 0) {
    for (const { member, config } of playwrightMembers) {
      if (config === undefined)
        return `Found @playwright/test in "${member}" without a playwright.config file. ${example}`;
      resultCommands.push({
        name:
          playwrightMembers.length === 1 ? 'playwright' : `playwright-${posix.basename(member)}`,
        tool: 'npx',
        args: [
          '--no-install',
          'playwright',
          'test',
          `--config=${member}/${config}`,
          '--reporter=junit',
          '--retries=0',
          '--forbid-only',
          '--update-snapshots=none',
          '--output={reports}/playwright',
        ],
        format: 'junit-xml',
        reports: 'stdout',
      });
    }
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
      (hasVitest && scriptInvokesTool(script, 'vitest')) ||
      (hasJest && scriptInvokesTool(script, 'jest')) ||
      (hasBunTest && explicitBunTest) ||
      ((hasRootPlaywright || playwrightMembers.length > 0) &&
        scriptInvokesTool(script, 'playwright'));
    if (!scriptCovered)
      return `Its package.json test script does not match the detected test runner. ${example}`;
  }

  const keepAdapter =
    manager === 'npm-or-pnpm' &&
    !hasJest &&
    !hasBunTest &&
    playwrightMembers.length === 0 &&
    scriptFitsNodeAdapter(script, nodeTestArgs);

  return { commands: resultCommands, environment, keepAdapter };
}
