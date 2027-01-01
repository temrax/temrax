// JavaScript and TypeScript (`docs/technologies/javascript.md`): runs project test scripts through
// their package manager (npm, pnpm, Yarn Classic/Berry node-modules, Bun) and appends only report
// flags. Config-only setups and plain npm/pnpm projects keep direct commands and the version 7
// Node adapter byte for byte. Unhandled runners, scripts, or filters are refused by name.
import { posix } from 'node:path';
import { readNodeTestScript } from '@temrax/runner-node';
import { commandWords } from '../commands/command-line.ts';
import { UNSAFE_FOR_SCRIPTS } from '../commands/run-command.ts';
import { isNodeTestFile } from './account-coverage.ts';
import { buildRefusalAdvice, printedTestOptions } from './javascript-advice.ts';
import { workspaceBuildNotes } from './javascript-build.ts';
import { isWorkspaceRootEchoPlaceholder } from './javascript-dispatch.ts';
import {
  GENERIC_EXAMPLE,
  IGNORED_DIR,
  JEST_CONFIG,
  JS_TEST_FILE,
  MAX_COMMANDS,
  MOCHA_CONFIG,
  OWN_LAUNCHER_REFUSAL,
  PLAYWRIGHT_CONFIG,
  RUNNER_MENTION,
  UNSUPPORTED_RUNNERS,
  VITEST_CONFIG,
  classifyPackageManager,
  configArgFrom,
  dependenciesOf,
  detectNestedRunner,
  findConfigFile,
  findJsTestFile,
  findUnbuiltCompiledTarget,
  fitRefusalAdvice,
  folderExample,
  globToRegExp,
  hasConfigKey,
  inspectNestedProjects,
  isRealTestScript,
  isRecord,
  isStaticPlaywrightConfig,
  manifestPath,
  mochaConfigProblem,
  readManifest,
  refuse,
  scriptsOf,
  splitFlag,
  stripJsComments,
  targetBuildsScope,
  vitestBrowserConfigState,
  vitestBrowserProvider,
  vitestConfigCovers,
  vitestConfigExtends,
  vitestHasBrowserConfig,
  vitestHasTopLevelBrowser,
  vitestModeArg,
  vitestNestedBrowserConfig,
  vitestProjectInfo,
  workspaceFolders,
  type Manifest,
  type NestedProject,
  type PackageManager,
  type PlannedTarget,
  type ScriptContext,
  type TestRunner,
  type WorkspaceMember,
} from './javascript-project.ts';
import {
  DEV_FLAG,
  expandRunAll,
  followScriptHop,
  followWrappedScriptHop,
  hasDanglingValueFlag,
  hasRunnerPositionals,
  hasUnitRunnerInScript,
  inspectScriptLink,
  isArglessHelperScript,
  isOwnLauncherCommand,
  isBuildOrCheckScript,
  isPureCheckLink,
  mochaCovers,
  nodePositionalArgs,
  resolveScript,
  splitAndChain,
  stripCoverageWrapper,
} from './javascript-scripts.ts';
import { type NotRun, type PresetAnswer, type PresetCommand, type PresetProject } from './types.ts';
import { wholeSuiteAdvice } from './whole-suite.ts';

export { javascriptExternalNote } from './javascript-project.ts';

export const title = 'JavaScript';
export const markers = ['package.json', 'bun.lock', 'bun.lockb', 'bunfig.toml', 'rush.json'];

const copyFolder = /(?:^|\/)(?:__fixtures__|dist)\//u;

export function isCopiedMarker(path: string): boolean {
  return copyFolder.test(path) && markers.includes(posix.basename(path));
}

const JEST_FLAGS = ['--ci', '--no-cache', '--no-watchman', '--bail=0', '--json'];
const PLAYWRIGHT_FLAGS = [
  '--reporter=junit',
  '--retries=0',
  '--forbid-only',
  '--update-snapshots=none',
];

function uniqueCommandName(base: string, detail: string | null, used: Set<string>): string {
  let clean = (detail ? `${base}-${detail}` : base)
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  if (!/^[a-z]/u.test(clean)) clean = `js-${clean}`;
  clean = clean.slice(0, 28).replace(/-+$/u, '');
  if (/^(?:|con|prn|aux|nul|com[0-9]|lpt[0-9])$/u.test(clean)) clean = `${base}-tests`.slice(0, 28);
  let name = clean;
  for (let index = 2; used.has(name); index += 1) {
    name = `${clean.slice(0, 31 - String(index).length).replace(/-+$/u, '')}-${index}`;
  }
  used.add(name);
  return name;
}

function scopeNodeArgs(member: string, args: readonly string[]): string[] | string {
  const scoped: string[] = [];
  for (const arg of args) {
    if (!arg.startsWith('-')) {
      const joined =
        arg.startsWith('/') || /^[A-Za-z]:/u.test(arg) ? '..' : posix.normalize(`${member}/${arg}`);
      if (joined === '..' || joined.startsWith('../')) return arg;
      scoped.push(joined);
    } else if (/^-(?:r)$|^--(?:import|require|loader|test-global-setup)(?:=|$)/u.test(arg)) {
      return arg;
    } else {
      scoped.push(arg);
    }
  }
  return scoped;
}

function reportFlags(target: PlannedTarget, file: string, name: string): string[] {
  const passthrough = (target.passthrough ?? []).filter(
    (arg) => !(target.runner === 'vitest' && arg === '--run' && !target.addRun),
  );
  if (target.runner === 'vitest') {
    return [
      ...passthrough,
      ...(target.addRun ? ['--run'] : []),
      '--reporter=junit',
      `--outputFile=${file}`,
    ];
  }
  if (target.runner === 'jest') {
    const omitCi = (target.args ?? []).some((arg) => arg === '--ci=false' || arg === '--no-ci');
    const jestFlags = omitCi ? JEST_FLAGS.filter((flag) => flag !== '--ci') : JEST_FLAGS;
    return [...passthrough, ...jestFlags, `--outputFile=${file}`];
  }
  if (target.runner === 'playwright') {
    return [...passthrough, ...PLAYWRIGHT_FLAGS, `--output={reports}/${name}`];
  }
  if (target.runner === 'bun') {
    return [...passthrough, '--reporter=junit', `--reporter-outfile=${file}`];
  }
  if (target.runner === 'mocha') {
    return [...passthrough, '--reporter', 'xunit', '--reporter-options', `output=${file}`];
  }
  return [...passthrough, '--test-reporter=junit', `--test-reporter-destination=${file}`];
}

function emitTarget(
  target: PlannedTarget,
  pm: PackageManager,
  pnpmConfigArgs: readonly string[],
  member: WorkspaceMember | undefined,
  rootDeps: ReadonlySet<string>,
  hasPnpmWorkspace: boolean,
  used: Set<string>,
  singleLegacy: boolean,
  totalPlaywright: number,
): PresetCommand | string {
  const isRoot = target.scope === '.';
  const soloPlaywright = target.runner === 'playwright' && totalPlaywright === 1;
  const detail = isRoot
    ? target.scriptKey &&
      target.scriptKey !== 'test' &&
      target.scriptKey !== 'test:root' &&
      !soloPlaywright
      ? target.scriptKey
      : null
    : target.scriptKey && target.scriptKey !== 'test'
      ? `${target.scope}-${target.scriptKey}`
      : soloPlaywright
        ? null
        : target.scope;
  const name = uniqueCommandName(
    isRoot && singleLegacy ? 'javascript' : target.runner,
    detail,
    used,
  );

  // Node 24 ignores trailing --test-reporter after positional paths; Yarn 1 workspace run always
  // prints a banner to stdout, breaking Playwright's stdout JUnit stream.
  const directFallback =
    (target.runner === 'node' && Boolean(target.nodePositional)) ||
    (pm === 'yarn1' && !isRoot && target.runner === 'playwright');
  if (target.scriptKey && directFallback && target.wrapped) {
    return refuse(
      `Script "${target.scriptKey}" in ${manifestPath(target.scope)} cannot forward report flags after a wrapper.`,
    );
  }

  const ext = target.runner === 'jest' ? 'json' : 'xml';
  const file =
    isRoot && (name === 'javascript' || name === target.runner)
      ? `{reports}/${target.runner}.${ext}`
      : `{reports}/${name}.${ext}`;
  const makeCommand = (tool: string, args: readonly string[]): PresetCommand => ({
    name,
    tool,
    args,
    format: target.runner === 'jest' ? 'jest-json' : 'junit-xml',
    reports: target.runner === 'playwright' ? 'stdout' : [{ files: file }],
  });

  if (target.scriptKey && !directFallback) {
    // Only Playwright writes XML to stdout. A manager banner would corrupt it.
    // On pnpm, --use-stderr diverts pnpm banners and errors to stderr without silencing failures.
    // For file reports, --silent would also hide errors such as ERR_PNPM_UNSUPPORTED_ENGINE.
    const suppressBanner =
      target.runner === 'playwright' ? [pm === 'pnpm' ? '--use-stderr' : '--silent'] : [];
    const flags = reportFlags(target, file, name);
    if (
      UNSAFE_FOR_SCRIPTS.test(target.scriptKey) ||
      /\s/u.test(target.scriptKey) ||
      flags.some((arg) => UNSAFE_FOR_SCRIPTS.test(arg))
    ) {
      return refuse(`Script "${target.scriptKey}" has characters unsafe on Windows.`);
    }
    if (isRoot) {
      if (pm === 'npm')
        return makeCommand('npm', [...suppressBanner, 'run', target.scriptKey, '--', ...flags]);
      if (pm === 'yarn4') return makeCommand('yarn', ['run', target.scriptKey, ...flags]);
      return makeCommand(pm === 'yarn1' ? 'yarn' : pm, [
        ...pnpmConfigArgs,
        ...suppressBanner,
        'run',
        target.scriptKey,
        ...flags,
      ]);
    }
    // Bun can print help and exit successfully for --cwd before run.
    // Start in the member itself so the script receives the report flags.
    if (!member || pm === 'bun') {
      const cmdArgs =
        pm === 'npm'
          ? [...suppressBanner, 'run', target.scriptKey, '--', ...flags]
          : pm === 'yarn4'
            ? ['run', target.scriptKey, ...flags]
            : [...pnpmConfigArgs, ...suppressBanner, 'run', target.scriptKey, ...flags];
      return {
        cwd: target.scope,
        ...makeCommand(pm === 'yarn1' || pm === 'yarn4' ? 'yarn' : pm, cmdArgs),
      };
    }
    if (pm === 'npm') {
      return makeCommand('npm', [
        ...suppressBanner,
        `--workspace=${target.scope}`,
        'run',
        target.scriptKey,
        '--',
        ...flags,
      ]);
    }
    if (pm === 'pnpm') {
      const selector = hasPnpmWorkspace
        ? ['--filter', `./${target.scope}`]
        : ['--dir', target.scope];
      return makeCommand('pnpm', [
        ...pnpmConfigArgs,
        ...suppressBanner,
        ...selector,
        'run',
        target.scriptKey,
        ...flags,
      ]);
    }
    if (!member?.name || UNSAFE_FOR_SCRIPTS.test(member.name) || /\s/u.test(member.name)) {
      return refuse(`Workspace member "${target.scope}/package.json" must declare a valid "name".`);
    }
    return makeCommand('yarn', ['workspace', member.name, 'run', target.scriptKey, ...flags]);
  }

  const args = target.args ?? [];
  if (target.runner === 'node') {
    const useMemberCwd = !isRoot && (!member || pm === 'npm');
    const scoped = member
      ? scopeNodeArgs(target.scope, useMemberCwd ? nodePositionalArgs(args) : args)
      : args;
    if (typeof scoped === 'string') {
      return refuse(
        `Found unsupported path argument "${scoped}" in "${target.scope}/package.json".`,
      );
    }
    return {
      ...(useMemberCwd ? { cwd: target.scope } : {}),
      ...makeCommand('node', [
        '--test-reporter=junit',
        `--test-reporter-destination=${file}`,
        ...(useMemberCwd ? args : scoped),
      ]),
    };
  }
  if (target.runner === 'vitest') {
    const cfg = !isRoot ? (target.config ?? member?.vitestConfig) : undefined;
    if (!isRoot && pm === 'pnpm' && !rootDeps.has('vitest') && member?.deps.has('vitest')) {
      const selector = hasPnpmWorkspace
        ? ['--filter', `./${target.scope}`]
        : ['--dir', target.scope];
      return makeCommand('pnpm', [
        ...pnpmConfigArgs,
        ...selector,
        'exec',
        'vitest',
        'run',
        ...(cfg ? ['--config', cfg] : []),
        ...args,
        '--reporter=junit',
        `--outputFile=${file}`,
      ]);
    }
    const scopeArgs = !isRoot ? ['--root', target.scope, ...(cfg ? ['--config', cfg] : [])] : [];
    return makeCommand('npx', [
      '--no-install',
      'vitest',
      'run',
      ...scopeArgs,
      ...args,
      '--reporter=junit',
      `--outputFile=${file}`,
    ]);
  }
  if (target.runner === 'jest') {
    return makeCommand('npx', [
      '--no-install',
      'jest',
      ...JEST_FLAGS,
      `--outputFile=${file}`,
      ...(target.projects ? ['--projects', ...target.projects] : []),
      ...args,
    ]);
  }
  if (target.runner === 'bun') {
    return makeCommand('bun', ['test', '--reporter=junit', `--reporter-outfile=${file}`, ...args]);
  }
  if (target.runner === 'mocha') {
    return {
      ...(isRoot ? {} : { cwd: target.scope }),
      ...makeCommand('npx', [
        '--no-install',
        'mocha',
        ...args,
        '--reporter',
        'xunit',
        '--reporter-options',
        `output=${file}`,
      ]),
    };
  }
  const pwConfig = target.config ?? member?.playwrightConfig;
  const hasConfigArg = args.some(
    (arg) => arg === '--config' || arg === '-c' || arg.startsWith('--config='),
  );
  if (!isRoot && !pwConfig && !hasConfigArg) {
    return refuse(`Found @playwright/test in "${target.scope}" without a playwright.config file.`);
  }
  const configInCwd =
    !isRoot && pwConfig && pwConfig.startsWith(`${target.scope}/`)
      ? pwConfig.slice(target.scope.length + 1)
      : pwConfig;
  return {
    ...(isRoot ? {} : { cwd: target.scope }),
    ...makeCommand('npx', [
      '--no-install',
      'playwright',
      'test',
      ...(!isRoot && configInCwd && !hasConfigArg ? [`--config=${configInCwd}`] : []),
      ...args,
      ...PLAYWRIGHT_FLAGS,
      `--output={reports}/${name}`,
    ]),
  };
}

const SEPARATE_PLAYWRIGHT_KEYS = ['playwright', 'e2e', 'test:e2e'] as const;
const E2E_UNSUPPORTED = new Set(['cypress']);
const CYPRESS_CONFIG = /^cypress\.config\.[cm]?[jt]s$/u;

function playwrightAlias(key: string, value: string) {
  if (key !== 'e2e' && key !== 'playwright') return null;
  const parsed = inspectScriptLink(value);
  return parsed.kind === 'runner' && parsed.runner === 'playwright' ? parsed : null;
}

function playwrightConfigFileOf(
  target: PlannedTarget,
  rootPlaywrightConfig: string | undefined,
  memberMap: ReadonlyMap<string, WorkspaceMember>,
): string | null {
  if (target.runner !== 'playwright') return null;
  const cfgArg = configArgFrom(target.args ?? []);
  if (cfgArg) return target.scope === '.' ? cfgArg : `${target.scope}/${cfgArg}`;
  if (target.config) {
    return target.scope === '.' ? target.config : `${target.scope}/${target.config}`;
  }
  if (target.scope === '.') return rootPlaywrightConfig ?? null;
  const memberCfg = memberMap.get(target.scope)?.playwrightConfig;
  return memberCfg ? `${target.scope}/${memberCfg}` : null;
}

function hasEffectivePlaywrightWebServer(stripped: string): boolean {
  for (const match of stripped.matchAll(
    /(?:['"]webServer['"]\s*:|\bwebServer\s*:|\bwebServer\s*[,}])/gu,
  )) {
    const token = match[0];
    if (!token.endsWith(':')) return true;
    const after = stripped.slice(match.index! + token.length).trimStart();
    if (/^(?:undefined\b|null\b|false\b|\[\s*\]|\{\s*\})/u.test(after)) continue;
    return true;
  }
  return false;
}

function hasEffectivePlaywrightBaseUrl(stripped: string): boolean {
  for (const match of stripped.matchAll(/(?:['"]baseURL['"]|\bbaseURL)\s*:/gu)) {
    const after = stripped.slice(match.index! + match[0].length).trimStart();
    if (/^(?:undefined\b|null\b|false\b|''|""|``)/u.test(after)) continue;
    return true;
  }
  return false;
}

function unbuiltPlaywrightWebServerBinary(
  stripped: string,
  scope: string,
  paths: readonly string[],
): string | null {
  if (!hasEffectivePlaywrightWebServer(stripped)) return null;
  const wsMatch = /(?:['"]webServer['"]|\bwebServer)\s*:/gu.exec(stripped);
  if (!wsMatch) return null;
  const afterWs = stripped.slice(wsMatch.index + wsMatch[0].length);
  for (const match of afterWs.matchAll(
    /(?:['"]command['"]|\bcommand)\s*:\s*(?:'([^'\r\n]+)'|"([^"\r\n]+)"|`([^`\r\n]+)`)/gu,
  )) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    const tokens = raw.split(/\s+/u);
    const first = tokens.find((tok) => tok.length > 0 && !/^[A-Za-z_][A-Za-z0-9_]*=/u.test(tok));
    if (!first || (!first.startsWith('../') && !first.startsWith('./'))) continue;
    const resolved = posix.normalize(scope === '.' ? first : `${scope}/${first}`);
    if (resolved.startsWith('../') || !paths.includes(resolved)) {
      return first;
    }
  }
  return null;
}

function playwrightSpecsHardcodeLocalhost(
  stripped: string,
  scope: string,
  paths: readonly string[],
  read: PresetProject['read'],
): boolean {
  const testDirRaw = /(?:['"]testDir['"]|\btestDir)\s*:\s*['"`]([^'"`\r\n]+)['"`]/u.exec(
    stripped,
  )?.[1];
  const baseDir = testDirRaw
    ? posix.normalize(scope === '.' ? testDirRaw : `${scope}/${testDirRaw}`).replace(/\/$/u, '')
    : scope;
  const prefix = baseDir === '.' ? '' : `${baseDir}/`;
  for (const file of paths) {
    if (prefix && !file.startsWith(prefix)) continue;
    if (!/\.(?:spec|test)\.[cm]?[jt]sx?$/u.test(file) || /(?:^|\/)node_modules\//u.test(file)) {
      continue;
    }
    const text = read(file);
    if (text === null) continue;
    if (
      /(?:['"`])https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):\d+/u.test(stripJsComments(text))
    ) {
      return true;
    }
  }
  return false;
}

function playwrightWebServerUsesViteBackendProxy(
  stripped: string,
  scope: string,
  paths: readonly string[],
  read: PresetProject['read'],
): boolean {
  if (!hasEffectivePlaywrightWebServer(stripped)) return false;
  const wsMatch = /(?:['"]webServer['"]|\bwebServer)\s*:/gu.exec(stripped);
  if (!wsMatch) return false;
  const afterWs = stripped.slice(wsMatch.index + wsMatch[0].length);
  const commands = [
    ...afterWs.matchAll(
      /(?:['"]command['"]|\bcommand)\s*:\s*(?:'([^'\r\n]+)'|"([^"\r\n]+)"|`([^`\r\n]+)`)/gu,
    ),
  ].map((m) => (m[1] ?? m[2] ?? m[3] ?? '').trim());
  const runsViteDev = commands.some(
    (cmd) =>
      /\b(?:vite|dev)\b/iu.test(cmd) &&
      !/\b(?:go\s+run|cargo\s+run|python\d*|java\b|dotnet\s+run|docker)\b/iu.test(cmd),
  );
  if (!runsViteDev) return false;
  const viteConfig = ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs']
    .map((ext) => (scope === '.' ? `vite.config.${ext}` : `${scope}/vite.config.${ext}`))
    .find((candidate) => paths.includes(candidate));
  if (!viteConfig) return false;
  const viteText = read(viteConfig);
  if (viteText === null) return false;
  const viteStripped = stripJsComments(viteText);
  return (
    /\bproxy\s*:\s*\{/u.test(viteStripped) &&
    /['"`]https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):\d+/u.test(viteStripped)
  );
}

function playwrightMissingServerKind(
  target: PlannedTarget,
  rootPlaywrightConfig: string | undefined,
  memberMap: ReadonlyMap<string, WorkspaceMember>,
  paths: readonly string[],
  read: PresetProject['read'],
): 'remote' | 'local-base-url' | 'unbuilt-server' | 'proxy-backend' | 'no-server' | null {
  if (target.runner !== 'playwright') return null;
  const rel = playwrightConfigFileOf(target, rootPlaywrightConfig, memberMap);
  if (!rel) return 'no-server';
  const content = read(rel);
  if (content === null) return null;
  const stripped = stripJsComments(content);
  if (hasEffectivePlaywrightWebServer(stripped)) {
    if (unbuiltPlaywrightWebServerBinary(stripped, target.scope, paths) !== null) {
      return 'unbuilt-server';
    }
    if (playwrightWebServerUsesViteBackendProxy(stripped, target.scope, paths, read)) {
      return 'proxy-backend';
    }
    return null;
  }
  if (
    /(?:['"]baseURL['"]|\bbaseURL)\s*:[^\n;]*['"`]https?:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?::|\/|['"`]))[a-zA-Z0-9.-]+/u.test(
      stripped,
    )
  ) {
    return 'remote';
  }
  if (hasEffectivePlaywrightBaseUrl(stripped)) return 'local-base-url';
  if (playwrightSpecsHardcodeLocalhost(stripped, target.scope, paths, read)) {
    return 'local-base-url';
  }
  return 'no-server';
}

function separatePlaywrightScript(
  member: WorkspaceMember,
  rootScripts: Readonly<Record<string, string>>,
): { readonly key: string; readonly file: string } | null {
  const memberScripts = scriptsOf(member.manifest);
  for (const key of SEPARATE_PLAYWRIGHT_KEYS) {
    if (isRealTestScript(memberScripts[key])) {
      return { key, file: manifestPath(member.folder) };
    }
  }
  for (const key of SEPARATE_PLAYWRIGHT_KEYS) {
    if (isRealTestScript(rootScripts[key])) {
      return { key, file: 'package.json' };
    }
  }
  return null;
}

function nodeArgReaches(pattern: string, file: string): boolean {
  const clean = posix.normalize(pattern.replace(/^\.\/|\/+$/gu, ''));
  if (!clean || clean === '..' || clean.startsWith('../') || clean.startsWith('/')) return false;
  if (clean === '.') return true;
  if (!/[*?]/u.test(clean)) return file === clean || file.startsWith(`${clean}/`);
  const matcher = globToRegExp(clean);
  if (matcher.test(file)) return true;
  for (let slash = file.indexOf('/'); slash !== -1; slash = file.indexOf('/', slash + 1)) {
    if (matcher.test(file.slice(0, slash))) return true;
  }
  return false;
}

function memberJsTestFiles(paths: readonly string[], member: string): string[] {
  const prefix = `${member}/`;
  return paths.filter(
    (entry) =>
      entry.startsWith(prefix) &&
      !/(?:^|\/)node_modules\//u.test(entry) &&
      JS_TEST_FILE.test(entry),
  );
}

function vitestProjectArgs(args: readonly string[]): string[] {
  const projects: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const [flag, value] = splitFlag(args[index]!);
    if (flag === '--project' && (value ?? args[index + 1])) {
      projects.push(value ?? args[index + 1]!);
      if (value === undefined) index += 1;
    }
  }
  return projects;
}

const SUITE_FILTER =
  /^--(?:grep(?:-invert)?|test-(?:name|skip)-pattern|testPathIgnorePatterns|dir)$/u;

function suiteFlag(flag: string): string {
  if (flag === '-g') return '--grep';
  if (flag === '--test-path-ignore-patterns') return '--testPathIgnorePatterns';
  return flag.startsWith('--test') ? flag.replaceAll('_', '-') : flag;
}

function restrictsBrowserSuite(args: readonly string[]): boolean {
  return (
    hasRunnerPositionals(args) ||
    hasSuiteFilter(args) ||
    args.some((arg) =>
      /^--(?:project|shard|only-changed|last-failed|test-list|test-list-invert)$/u.test(
        splitFlag(arg)[0],
      ),
    )
  );
}

function hasSuiteFilter(args: readonly string[]): boolean {
  return args.some((arg) => SUITE_FILTER.test(suiteFlag(splitFlag(arg)[0])));
}

// Only consume a separate value when this option takes one. A following flag can select tests.
function executionOptionWidth(args: readonly string[], index: number): number {
  const [flag, inline] = splitFlag(args[index]!);
  const next = args[index + 1];
  if (/^--(?:threads|no-threads|browser\.headless|coverage\.clean)$/u.test(flag)) {
    if (inline !== undefined) return /^(?:true|false)$/u.test(inline) ? 1 : 0;
    return next === 'true' || next === 'false' ? 2 : 1;
  }
  // Other coverage options can select files, enable checks or set failure thresholds.
  if (
    !/^--(?:maxWorkers|workers|pool|reporters?|outputFile(?:\.[\w-]+)?|coverage\.(?:reporter|reportsDirectory|provider))$/u.test(
      flag,
    )
  ) {
    return 0;
  }
  const value = inline ?? next;
  if (!value || value.startsWith('-')) return 0;
  return inline === undefined ? 2 : 1;
}

// Keep unknown options and repeated filters in order. Only execution flags can be ignored.
function testSelection(
  { runner, args = [], passthrough, addRun }: PlannedTarget,
  options: { ignoreProjects?: boolean; ignoreConfig?: boolean } = {},
): string {
  const selection: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === '--') {
      selection.push(...args.slice(index));
      break;
    }
    if (
      runner === 'jest' &&
      /^(?:--ci|--detectOpenHandles|--runInBand|-i|--coverage(?:=true)?|--passWithNoTests(?:=true)?|--pass-with-no-tests(?:=true)?|--colors?|--no-color|--verbose|--silent(?:=false)?)$/u.test(
        arg,
      )
    )
      continue;
    if (
      runner === 'vitest' &&
      /^(?:--run|--watch=false|--coverage(?:=true)?|--passWithNoTests(?:=true)?|--pass-with-no-tests(?:=true)?|--color|--no-color|--silent(?:=false)?)$/u.test(
        arg,
      )
    )
      continue;
    if (runner === 'vitest' || runner === 'jest') {
      // A package-manager hop can append the Vitest subcommand after the script was parsed.
      if (
        runner === 'vitest' &&
        index === 0 &&
        addRun &&
        arg === 'run' &&
        passthrough?.[0] === 'run'
      )
        continue;
      const width = executionOptionWidth(args, index);
      if (width) {
        index += width - 1;
        continue;
      }
    }
    const [name, value] = splitFlag(arg);
    const flag = suiteFlag(name);
    if (options.ignoreProjects && /^--(?:projects?|selectProjects)$/u.test(flag)) {
      if (value === undefined && index + 1 < args.length) index += 1;
      continue;
    }
    if (options.ignoreConfig && /^-(?:c|-config)$/u.test(name)) {
      if (value === undefined && index + 1 < args.length) index += 1;
      continue;
    }
    if (SUITE_FILTER.test(flag) || /^--(?:projects?|selectProjects)$/u.test(flag)) {
      selection.push(flag);
      if (value !== undefined) selection.push(value);
    } else {
      selection.push(arg);
    }
  }
  return selection.join('\0');
}

const STANDARD_CONFIG_ENV_VAR =
  /^(?:CI|NODE_ENV|DEBUG|TZ|HOME|PATH|USER|FORCE_COLOR|NO_COLOR|TERM|GITHUB_ACTIONS|VITEST(?:_[A-Z0-9_]+)?|JEST(?:_[A-Z0-9_]+)?)$/u;

function configReadsCustomEnv(configText: string | null): boolean {
  if (configText === null) return false;
  const clean = stripJsComments(configText);
  for (const match of clean.matchAll(
    /\bprocess\.env(?:\.([A-Za-z_][A-Za-z0-9_]*)|\[['"]([A-Za-z_][A-Za-z0-9_]*)['"]\])/gu,
  )) {
    const name = match[1] ?? match[2];
    if (!name || STANDARD_CONFIG_ENV_VAR.test(name)) continue;
    const after = clean.slice(match.index! + match[0].length);
    // An env read guarded by an inline fallback (`??` / `||`) is an optional setting, not a required prerequisite.
    if (/^\s*(?:\?\?|\|\|)/u.test(after)) continue;
    return true;
  }
  return false;
}

function resolveExplicitConfigPath(scope: string, cfg: string): string | null {
  const trimmed = cfg.trim();
  if (
    !trimmed ||
    trimmed.startsWith('{') ||
    trimmed.startsWith('/') ||
    /^[A-Za-z]:[\\/]/u.test(trimmed) ||
    trimmed.includes('${')
  ) {
    return null;
  }
  const normalized = posix.normalize(scope === '.' ? trimmed : `${scope}/${trimmed}`);
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) return null;
  return normalized;
}

function effectiveVitestConfigPath(
  scope: string,
  args: readonly string[],
  explicitField: string | undefined,
  paths: readonly string[],
  memberMap: ReadonlyMap<string, WorkspaceMember>,
): string | null {
  const explicit = explicitField ?? configArgFrom(args);
  if (explicit) return resolveExplicitConfigPath(scope, explicit);
  const fallback =
    scope === '.'
      ? findConfigFile(paths, '.', /^(?:vitest\.(?:config|workspace)|vite\.config)\.[cm]?[jt]s$/u)
      : (memberMap.get(scope)?.vitestConfig ??
        findConfigFile(
          paths,
          scope,
          /^(?:vitest\.(?:config|workspace)|vite\.config)\.[cm]?[jt]s$/u,
        ));
  return fallback ? resolveExplicitConfigPath(scope, fallback) : null;
}

function missingExplicitConfig(
  paths: readonly string[],
  read: PresetProject['read'],
  scope: string,
  cfg: string,
): string | null {
  const resolvedPath = resolveExplicitConfigPath(scope, cfg);
  if (!resolvedPath) return null;
  if (read(resolvedPath) !== null) return null;
  if (paths.some((entry) => entry === resolvedPath || entry.startsWith(`${resolvedPath}/`))) {
    return null;
  }
  return resolvedPath;
}

function sameTestSelection(existing: PlannedTarget, target: PlannedTarget): boolean {
  if (existing.runner !== target.runner || existing.scope !== target.scope || existing.projects) {
    return false;
  }
  if (existing.runner === 'vitest') {
    const existingProjects = vitestProjectArgs(existing.args ?? []);
    const targetProjects = vitestProjectArgs(target.args ?? []);
    if (existingProjects.length > 0 || targetProjects.length > 0) {
      const existingSet = new Set(existingProjects);
      const targetSet = new Set(targetProjects);
      return (
        testSelection(existing, { ignoreProjects: true }) ===
          testSelection(target, { ignoreProjects: true }) &&
        existingSet.size === targetSet.size &&
        [...targetSet].every((project) => existingSet.has(project))
      );
    }
  }
  return testSelection(existing) === testSelection(target);
}

// Vitest adds --exclude patterns. Jest can replace its configured ignore list, so keep it distinct.
function coversExclusions(existing: PlannedTarget, target: PlannedTarget): boolean {
  if (target.runner !== 'vitest' || existing.scope !== target.scope || existing.projects)
    return false;
  const args = target.args ?? [];
  if (!args.some((arg) => splitFlag(arg)[0] === '--exclude')) return false;
  const before = existing.args ?? [];
  if ((existing.config ?? configArgFrom(before)) !== (target.config ?? configArgFrom(args)))
    return false;
  for (const side of [args, before]) {
    if (side.filter((arg) => /^-(?:c|-config)(?:=|$)/u.test(arg)).length > 1) return false;
  }
  if (testSelection(existing, { ignoreConfig: true }) !== '') return false;
  const selection = testSelection(target, { ignoreConfig: true }).split('\0');
  for (let i = 0; i < selection.length; i++) {
    const [name, inline] = splitFlag(selection[i]!);
    if (name !== '--exclude') return false;
    const value = inline ?? selection[++i];
    if (!value || /^[-!]/u.test(value)) return false;
  }
  return true;
}

function opensWindow({ args = [] }: PlannedTarget): boolean {
  return args.some(
    (arg, i) =>
      arg === '--browser.headless=false' ||
      (arg === '--browser.headless' && args[i + 1] === 'false'),
  );
}

// Only compare plain node --test file lists. A missing match, a filter or an
// unsupported pattern leaves the second script in the plan.
function nodeFilesCovered(
  existing: PlannedTarget,
  target: PlannedTarget,
  paths: readonly string[],
): boolean {
  if (existing.scope !== target.scope) return false;
  const patterns = ({ args = [] }: PlannedTarget) => {
    if (args[0] !== '--test' || args.length < 2) return null;
    const files = args.slice(1).map((arg) => arg.replace(/^\.\//u, ''));
    return files.every(
      (arg) =>
        /^[\w.*?@/][\w.*?@/-]*$/u.test(arg) &&
        !arg.startsWith('/') &&
        !arg.split('/').includes('..'),
    )
      ? files
      : null;
  };
  const first = patterns(existing);
  const second = patterns(target);
  if (!first || !second) return false;
  const prefix = target.scope === '.' ? '' : target.scope + '/';
  const matched = new Set<string>();
  for (const path of paths) {
    if (!path.startsWith(prefix)) continue;
    const file = path.slice(prefix.length);
    const hits = second.filter((pattern) => posix.matchesGlob(file, pattern));
    if (!hits.length) continue;
    if (!first.some((pattern) => posix.matchesGlob(file, pattern))) return false;
    for (const hit of hits) matched.add(hit);
  }
  return second.every((pattern) => matched.has(pattern));
}

function isTargetCovered(
  planned: readonly PlannedTarget[],
  allCoveredBy: ReadonlySet<TestRunner>,
  paths: readonly string[],
  read: PresetProject['read'],
  root: Manifest | null,
  memberMap: ReadonlyMap<string, WorkspaceMember>,
  target: PlannedTarget,
): boolean {
  const { runner, scope, args = [], coverage } = target;
  if (coverage) {
    const manifest = scope === '.' ? root : (memberMap.get(scope)?.manifest ?? null);
    if (
      runner === 'jest' &&
      isRecord(manifest?.['jest']) &&
      'coverageThreshold' in manifest['jest']
    ) {
      return false;
    }
    if (runner === 'vitest' || runner === 'jest') {
      const file =
        configArgFrom(args) ??
        findConfigFile(
          paths,
          scope,
          runner === 'vitest'
            ? /^(?:vitest\.(?:config|workspace)|vite\.config)\.[cm]?[jt]s$/u
            : JEST_CONFIG,
        );
      if (
        file &&
        hasConfigKey(
          read(scope === '.' ? file : posix.normalize(`${scope}/${file}`)),
          runner === 'vitest' ? 'thresholds' : 'coverageThreshold',
        )
      ) {
        return false;
      }
    }
  }
  const cfg = configArgFrom(args);
  const changesScope = args.some((arg) =>
    /^-(?:r|-root|-projects?|-selectProjects|-env|-environment|-mode|-rootDir|t|-testNamePattern|-testPathPattern|-testRegex)$/u.test(
      splitFlag(arg)[0],
    ),
  );
  const filtered = hasSuiteFilter(args);
  return planned.some((existing) => {
    if (existing.runner !== runner) return false;
    if (existing.scope !== scope && !(scope !== '.' && allCoveredBy.has(runner))) return false;
    const existingArgs = existing.args ?? [];
    if (runner === 'mocha') {
      return mochaCovers(existingArgs, existing.config, args);
    }
    if (runner === 'node' && nodeFilesCovered(existing, target, paths)) return true;
    if ((!coverage || existing.coverage) && coversExclusions(existing, target)) return true;
    if (filtered || hasSuiteFilter(existingArgs)) {
      return (!coverage || Boolean(existing.coverage)) && sameTestSelection(existing, target);
    }
    if (coverage && !sameTestSelection(existing, target)) return false;
    const existingCfg = existing.config ?? configArgFrom(existingArgs);
    const sameConfig = cfg
      ? existingCfg === cfg || existingCfg === `${scope}/${cfg}`
      : !configArgFrom(existingArgs);
    if (
      runner === 'vitest' &&
      !existing.projects &&
      existing.scope === scope &&
      testSelection(existing, { ignoreConfig: true }) === '' &&
      testSelection(target, { ignoreConfig: true }) === ''
    ) {
      const existingVitestCfg = effectiveVitestConfigPath(
        existing.scope,
        existingArgs,
        existing.config,
        paths,
        memberMap,
      );
      const targetVitestCfg = effectiveVitestConfigPath(scope, args, undefined, paths, memberMap);
      if (
        existingVitestCfg &&
        targetVitestCfg &&
        vitestConfigCovers(existingVitestCfg, targetVitestCfg, paths, read)
      ) {
        return true;
      }
    }
    // Two non-Mocha commands prove the same tests only when their configs match and their
    // selections are identical after stripping the few non-selecting execution flags (or an
    // unfiltered whole-suite Jest/Vitest run covers a plain positional path subset with no flags).
    if (!sameConfig) return false;
    const existingSelection = testSelection(existing);
    const targetSelection = testSelection(target);
    if (existingSelection === targetSelection || sameTestSelection(existing, target)) {
      return (
        !coverage ||
        Boolean(existing.coverage) ||
        existingSelection === '' ||
        (runner === 'jest' && testSelection(existing, { ignoreConfig: true }) === '') ||
        (runner === 'vitest' && vitestProjectArgs(args).length > 0)
      );
    }
    if (
      (runner === 'jest' || runner === 'vitest') &&
      existingSelection === '' &&
      targetSelection !== '' &&
      targetSelection.split('\0').every((part) => !part.startsWith('-'))
    ) {
      return true;
    }
    return false;
  });
}

function toConfigCommand(
  cmd: PresetCommand,
  cwdPrefix = '',
  nameOverride?: string,
): Record<string, unknown> {
  const cwd = cwdPrefix
    ? cmd.cwd && cmd.cwd !== '.'
      ? posix.join(cwdPrefix, cmd.cwd)
      : cwdPrefix
    : cmd.cwd && cmd.cwd !== '.'
      ? cmd.cwd
      : undefined;
  return {
    name: nameOverride ?? cmd.name,
    tool: cmd.tool,
    ...(cmd.args?.length ? { args: cmd.args } : {}),
    ...(cwd ? { cwd } : {}),
    format: cmd.format,
    reports: cmd.reports,
  };
}

function formatBrowserSuiteNotRunReason(subject: string, entry: Record<string, unknown>): string {
  return `${subject}, not configured automatically beside unit tests; to include it (before the first commit or on the default branch), add ${JSON.stringify(entry)} to "evidence.stack.commands" and "PLAYWRIGHT_BROWSERS_PATH" to "evidence.stack.environment" in temrax.config.json (if an existing config uses the built-in "node" adapter, keep its settings and see docs/design/test-commands.md before switching to "adapter": "command")`;
}

function browserSuiteNotRunReason(
  target: PlannedTarget,
  browserCmd: PresetCommand | string,
  cwdPrefix: string,
  usedNames: Set<string>,
): string {
  const subject = target.scriptKey
    ? `runs browser tests (Playwright) in its separate "${target.scriptKey}" script`
    : 'configures browser tests (Playwright)';
  if (typeof browserCmd === 'string') {
    return `${subject}, not configured automatically beside unit tests`;
  }
  const browserName = cwdPrefix
    ? uniqueCommandName(browserCmd.name, cwdPrefix, usedNames)
    : browserCmd.name;
  const entry = toConfigCommand(browserCmd, cwdPrefix, browserName);
  return formatBrowserSuiteNotRunReason(subject, entry);
}

function scanExtraScripts(
  ctx: ScriptContext,
  planned: PlannedTarget[],
  skippedBrowserTargets: PlannedTarget[],
  allCoveredBy: ReadonlySet<TestRunner>,
  paths: readonly string[],
  read: PresetProject['read'],
  root: Manifest | null,
  memberMap: ReadonlyMap<string, WorkspaceMember>,
  rootPlaywrightConfig: string | undefined,
  skippedMemberPlaywright: ReadonlySet<string>,
  skippedRootScripts: ReadonlySet<string>,
  rootHasVitestBrowserProject: boolean,
  excludedMembers: ReadonlySet<string>,
  rootTestRan: boolean,
  memberOwnScripts: ReadonlyMap<string, PlannedTarget[]>,
  nestedDirs: ReadonlySet<string>,
  notRun: NotRun[],
): boolean | string {
  let added = false;

  const isCovered = (target: PlannedTarget) =>
    isTargetCovered(planned, allCoveredBy, paths, read, root, memberMap, target);

  const scopes: readonly [string, Manifest | null][] = [
    ['.', root],
    ...ctx.members
      .filter((member) => !excludedMembers.has(member.folder))
      .map((member) => [member.folder, member.manifest] as [string, Manifest]),
  ];

  // Process primary/unit secondary scripts before e2e/browser/dts/coverage scripts, and unfiltered
  // scripts before `--grep`/`--fgrep` subsets, so broad suites are planned before narrowed ones.
  const secondaryPriority = (key: string, value: string) => {
    const group = /^test[:_-](?:e2e|browser|dts|types?|cov(?:erage)?)(?:[:_-]|$)/u.test(key)
      ? 2
      : 0;
    const narrowed = /(?:^|\s)(?:--grep|--fgrep|-g|-f)(?:=|\s)/u.test(value) ? 1 : 0;
    return group + narrowed;
  };

  for (const [scope, manifest] of scopes) {
    const scripts = scriptsOf(manifest);
    const orderedKeys = Object.keys(scripts).sort(
      (one, two) =>
        secondaryPriority(one, scripts[one] ?? '') - secondaryPriority(two, scripts[two] ?? '') ||
        (one < two ? -1 : one > two ? 1 : 0),
    );
    // Count how many test:* scripts resolve per runner in packages with no root "test" script.
    // Where main already ran the whole suite with a config-only command (Jest/Vitest), keep
    // that whole-suite command unless exactly one unrestricted script of that runner resolves.
    const testStarCountByRunner = new Map<TestRunner, number>();
    if (!isRealTestScript(scripts['test'])) {
      for (const candidateKey of orderedKeys) {
        if (!/^test[:_-]/u.test(candidateKey) || !isRealTestScript(scripts[candidateKey])) continue;
        const preview = resolveScript(
          { ...ctx, coveredNested: undefined, notRun: [] },
          scope,
          candidateKey,
          scripts[candidateKey],
          scripts,
          0,
          [],
          true,
        );
        if (!Array.isArray(preview)) continue;
        const runnersInKey = new Set(preview.filter((t) => t.scope === scope).map((t) => t.runner));
        for (const r of runnersInKey) {
          testStarCountByRunner.set(r, (testStarCountByRunner.get(r) ?? 0) + 1);
        }
      }
    }
    const calledByPlanned = new Set<string>();
    const collectCalled = (startKey: string) => {
      if (calledByPlanned.has(startKey)) return;
      calledByPlanned.add(startKey);
      const raw = scripts[startKey];
      if (!isRealTestScript(raw)) return;
      const links = splitAndChain(raw);
      if (!links) return;
      for (const link of links) {
        const hopped =
          followScriptHop(link, startKey, scripts) ??
          followWrappedScriptHop(link, startKey, scripts);
        if (hopped) collectCalled(hopped.key);
      }
    };
    if (scope === '.' ? rootTestRan : memberOwnScripts.has(scope)) collectCalled('test');
    for (const entry of planned) {
      if (entry.scope === scope && entry.scriptKey) collectCalled(entry.scriptKey);
    }
    for (const key of orderedKeys) {
      if (!isRealTestScript(scripts[key])) continue;
      if (!/^test[:_-]/u.test(key) && !(scope === '.' && playwrightAlias(key, scripts[key]))) {
        continue;
      }
      if (scope !== '.' && key === 'test:e2e' && skippedMemberPlaywright.has(scope)) continue;
      if (scope === '.' && skippedRootScripts.has(key)) continue;
      if (calledByPlanned.has(key)) continue;
      if (planned.some((entry) => entry.scope === scope && entry.scriptKey === key)) continue;
      if (
        notRun.some(
          (entry) =>
            entry.folder === scope &&
            ((entry.reason.includes(`"${key}"`) &&
              !entry.reason.endsWith(`requires build steps in "${key}"`)) ||
              (key === 'test' &&
                entry.file === manifestPath(scope) &&
                entry.reason.includes('has a test script'))),
        )
      ) {
        continue;
      }
      const value = scripts[key]!;
      const valueLinks = splitAndChain(value);
      if (
        valueLinks &&
        !RUNNER_MENTION.test(value) &&
        valueLinks.every((part) => isPureCheckLink(part, key, scripts, 0))
      ) {
        if (planned.length > 0) {
          notRun.push({
            folder: scope,
            file: manifestPath(scope),
            reason: `runs check tools in its separate "${key}" script, not in unit tests`,
          });
        }
        continue;
      }
      const baseKey = /^(.+)[:_-]local$/u.exec(key)?.[1];
      if (
        baseKey &&
        planned.some(
          (entry) =>
            entry.scope === scope &&
            (entry.scriptKey === baseKey ||
              (baseKey === 'test:e2e' && entry.runner === 'playwright')),
        )
      ) {
        notRun.push({
          folder: scope,
          file: manifestPath(scope),
          reason: `has a separate local "${key}" script that Temrax does not run automatically`,
        });
        continue;
      }
      const hasUnitTests = planned.some((entry) => entry.runner !== 'playwright');
      const parentBuildScript = hasUnitTests
        ? Object.keys(scripts)
            .sort()
            .find((otherKey) => {
              if (otherKey === key || !isRealTestScript(scripts[otherKey])) {
                return false;
              }
              const otherLinks = splitAndChain(scripts[otherKey]!);
              if (!otherLinks || otherLinks.length < 2) return false;
              const callIndex = otherLinks.findIndex(
                (part) => followScriptHop(part, otherKey, scripts)?.key === key,
              );
              if (callIndex <= 0) return false;
              return otherLinks
                .slice(0, callIndex)
                .some(
                  (part) =>
                    isBuildOrCheckScript(part, otherKey, scripts, 0) || /\bbuild\b/iu.test(part),
                );
            })
        : undefined;
      if (parentBuildScript) {
        notRun.push({
          folder: scope,
          file: manifestPath(scope),
          reason: `has a separate "${key}" script that requires build steps in "${parentBuildScript}"`,
        });
        continue;
      }
      const extraNotRun: NotRun[] = [];
      const resolved = resolveScript(
        { ...ctx, coveredNested: undefined, notRun: extraNotRun },
        scope,
        key,
        value,
        scripts,
        0,
        [],
        true,
      );
      if (Array.isArray(resolved)) {
        const rawLinks = splitAndChain(value);
        const hasBuildLink = Boolean(
          rawLinks &&
          rawLinks.length > 1 &&
          rawLinks
            .slice(0, -1)
            .some(
              (part) => isBuildOrCheckScript(part, key, scripts, 0) || /\bbuild\b/iu.test(part),
            ),
        );
        const hasScopeUnitTests = planned.some(
          (entry) => entry.scope === scope && entry.runner !== 'playwright',
        );
        const selectsBrowserOrOmittedProject =
          rootHasVitestBrowserProject &&
          scope === '.' &&
          resolved.some((target) =>
            vitestProjectArgs(target.args ?? []).some((project) =>
              /^(?:e2e|browser)/iu.test(project),
            ),
          );
        const selectsNonUnitProject = resolved.some((target) =>
          vitestProjectArgs(target.args ?? []).some((project) =>
            /^(?:e2e|browser|visual)/iu.test(project),
          ),
        );
        const selectsBrowserEnv =
          /^test[:_-](?:e2e|browser)(?:[:_-]|$)/u.test(key) &&
          /(?:^|\s)[A-Z0-9_]*SCOPE\s*=\s*browser(?:\s|$)|\bbrowser\b/iu.test(value);
        const selectsGatedBrowserMode = resolved.some((target) => {
          if (target.runner !== 'vitest' || !vitestModeArg(target.args ?? [])) return false;
          const explicitCfg = configArgFrom(target.args ?? []);
          const cfgPath = explicitCfg
            ? target.scope === '.'
              ? explicitCfg
              : `${target.scope}/${explicitCfg}`
            : target.scope === '.'
              ? findConfigFile(paths, '.', VITEST_CONFIG)
              : memberMap.get(target.scope)?.vitestConfig
                ? `${target.scope}/${memberMap.get(target.scope)!.vitestConfig}`
                : undefined;
          return Boolean(cfgPath && vitestHasTopLevelBrowser(read(cfgPath), target.args ?? []));
        });
        const hasScopeTrackedJsTests = (targetScope: string) =>
          targetScope === '.'
            ? paths.some(
                (entry) => !/(?:^|\/)node_modules\//u.test(entry) && JS_TEST_FILE.test(entry),
              )
            : memberJsTestFiles(paths, targetScope).length > 0;
        const missingConfigs =
          hasUnitTests && resolved.length > 0
            ? resolved.map((target) => {
                if (
                  target.runner !== 'jest' &&
                  target.runner !== 'vitest' &&
                  target.runner !== 'playwright'
                ) {
                  return null;
                }
                const explicitCfg = configArgFrom(target.args ?? []);
                if (!explicitCfg || !hasScopeTrackedJsTests(target.scope)) return null;
                return missingExplicitConfig(paths, read, target.scope, explicitCfg);
              })
            : [];
        if (missingConfigs.length > 0 && missingConfigs.every((entry) => entry !== null)) {
          notRun.push({
            folder: scope,
            file: manifestPath(scope),
            reason: `references missing config "${missingConfigs[0]!}" in its separate "${key}" script`,
          });
          continue;
        }
        const selectsEnvGatedE2e =
          hasScopeUnitTests &&
          /^test[:_-]e2e(?:[:_-]|$)/iu.test(key) &&
          resolved.length > 0 &&
          resolved.every((target) => target.runner === 'vitest' || target.runner === 'jest') &&
          resolved.some((target) => {
            const explicitCfg = configArgFrom(target.args ?? []);
            if (!explicitCfg) return false;
            const cfgPath = resolveExplicitConfigPath(target.scope, explicitCfg);
            return cfgPath !== null && configReadsCustomEnv(read(cfgPath));
          });
        if (selectsEnvGatedE2e) {
          notRun.push({
            folder: scope,
            file: manifestPath(scope),
            reason: `runs browser or end-to-end tests in its separate "${key}" script, not in unit tests`,
          });
          continue;
        }
        const isSeparateVitestTypecheck =
          hasUnitTests &&
          resolved.length > 0 &&
          resolved.every(
            (target) =>
              target.runner === 'vitest' &&
              (target.args ?? []).some((arg) => /^--typecheck(?:\.only)?(?:=true)?$/u.test(arg)),
          );
        if (isSeparateVitestTypecheck) {
          notRun.push({
            folder: scope,
            file: manifestPath(scope),
            reason: `runs type tests in its separate "${key}" script, not in unit tests`,
          });
          continue;
        }
        const isSeparateVitestBrowserOrE2e =
          hasUnitTests &&
          resolved.length > 0 &&
          resolved.every((target) => target.runner === 'vitest') &&
          (selectsBrowserOrOmittedProject ||
            selectsBrowserEnv ||
            selectsGatedBrowserMode ||
            (hasScopeUnitTests &&
              (selectsNonUnitProject ||
                /^test[:_-](?:browser|visual)(?:[:_-]|$)/iu.test(key) ||
                (scope !== '.' && /^test[:_-]e2e(?:[:_-]|$)/iu.test(key)))) ||
            (/^test[:_-](?:e2e|browser)(?:[:_-]|$)/u.test(key) && hasBuildLink));
        if (isSeparateVitestBrowserOrE2e) {
          notRun.push({
            folder: scope,
            file: manifestPath(scope),
            reason: `runs browser or end-to-end tests in its separate "${key}" script, not in unit tests`,
          });
          continue;
        }
        if (
          resolved.length > 0 &&
          resolved.every(
            (target) =>
              hasDanglingValueFlag(target.args ?? []) ||
              isArglessHelperScript(key, target.runner, target.args ?? []),
          )
        ) {
          if (hasUnitTests) {
            notRun.push({
              folder: scope,
              file: manifestPath(scope),
              reason: `is a helper script "${key}" that expects an argument, not a standalone suite`,
            });
            continue;
          }
          if (resolved.every((target) => hasDanglingValueFlag(target.args ?? []))) {
            return refuse(
              `Script "${key}" in ${manifestPath(scope)} uses a flag that expects an argument.`,
            );
          }
        }
        if (
          hasUnitTests &&
          ctx.pm !== 'bun' &&
          resolved.length > 0 &&
          resolved.every((target) => target.runner === 'bun')
        ) {
          notRun.push({
            folder: scope,
            file: manifestPath(scope),
            reason: `runs Bun in its separate "${key}" script, not in unit tests`,
          });
          continue;
        }
        if (
          hasUnitTests &&
          resolved.length > 0 &&
          resolved.every((target) => target.runner === 'playwright')
        ) {
          for (const target of resolved) {
            if (target.scope !== '.' && excludedMembers.has(target.scope)) continue;
            skippedBrowserTargets.push(target);
          }
          continue;
        }
        if (
          hasUnitTests &&
          scope === '.' &&
          resolved.length > 0 &&
          resolved.every((target) => target.scope !== '.' && !memberMap.has(target.scope))
        ) {
          const folders = [...new Set(resolved.map((target) => target.scope))].join(', ');
          notRun.push({
            folder: scope,
            file: manifestPath(scope),
            reason: `runs a separate nested package (${folders}) in its "${key}" script, not in unit tests`,
          });
          continue;
        }
        let keptAny = false;
        for (const target of resolved) {
          if (target.scope !== '.' && excludedMembers.has(target.scope)) continue;
          const cfg = configArgFrom(target.args ?? []);
          const targetsSkippedMember =
            target.runner === 'playwright' &&
            ((target.scope !== '.' && skippedMemberPlaywright.has(target.scope)) ||
              (target.scope === '.' &&
                cfg !== null &&
                [...skippedMemberPlaywright].some((folder) => cfg.startsWith(`${folder}/`))));
          if (targetsSkippedMember) {
            continue;
          }
          // Check a secondary script before it can replace a working main command.
          if (planned.length && ctx.pm && ctx.rootDeps) {
            const preview = emitTarget(
              target,
              ctx.pm,
              [],
              memberMap.get(target.scope),
              ctx.rootDeps,
              paths.includes('pnpm-workspace.yaml'),
              new Set(),
              false,
              0,
            );
            if (typeof preview === 'string') {
              notRun.push({
                folder: scope,
                file: manifestPath(scope),
                reason: `does not run the separate "${key}" script. ${preview.split(' Name its test command')[0]}`,
              });
              continue;
            }
          }
          if (!isRealTestScript(scripts['test'])) {
            const syntheticIndex = planned.findIndex(
              (entry) =>
                entry.scope === target.scope &&
                entry.runner === target.runner &&
                entry.scriptKey === undefined &&
                !entry.args?.length,
            );
            if (syntheticIndex >= 0) {
              const targetRestricts =
                target.runner !== 'mocha' &&
                (hasSuiteFilter(target.args ?? []) ||
                  hasRunnerPositionals(target.args ?? []) ||
                  Boolean(configArgFrom(target.args ?? [])) ||
                  (target.args ?? []).some((arg) =>
                    /^-(?:t|-testNamePattern|-testPathPattern|-testRegex|-projects?|-selectProjects)$/u.test(
                      splitFlag(arg)[0],
                    ),
                  ));
              const canReplaceSynthetic =
                target.runner === 'mocha' ||
                ((testStarCountByRunner.get(target.runner) ?? 0) === 1 && !targetRestricts);
              if (canReplaceSynthetic) {
                planned[syntheticIndex] = target;
                added = true;
                keptAny = true;
                continue;
              }
            }
          }
          if (isCovered(target)) {
            if (
              target.runner === 'vitest' &&
              !opensWindow(target) &&
              !isInteractiveScript(value, key, scripts)
            ) {
              const visible = planned.findIndex(
                (entry) =>
                  opensWindow(entry) &&
                  (!entry.coverage || target.coverage) &&
                  sameTestSelection(entry, target),
              );
              if (visible >= 0) {
                planned[visible] = target;
                added = true;
                keptAny = true;
                continue;
              }
            }
            if (
              !isInteractiveScript(value, key, scripts) &&
              (target.wrapped || (target.passthrough && target.passthrough.length > 0))
            ) {
              notRun.push({
                folder: scope,
                file: manifestPath(scope),
                reason: `runs the same tests with other settings in its separate "${key}" script`,
              });
            }
            continue;
          }
          if (isInteractiveScript(value, key, scripts)) {
            if (planned.length > 0) {
              notRun.push({
                folder: scope,
                file: manifestPath(scope),
                reason: `runs interactive or debug mode in its separate "${key}" script, not in automated tests`,
              });
            }
            break;
          }
          let upgradeIndex = target.coverage
            ? planned.findIndex((entry) => sameTestSelection(entry, target))
            : -1;
          const isSpecialVitestKey =
            /^test[:_-](?:e2e|browser|visual|dts|types?)(?:[:_-]|$)/iu.test(key);
          if (
            upgradeIndex < 0 &&
            target.runner === 'vitest' &&
            !isSpecialVitestKey &&
            !hasSuiteFilter(target.args ?? []) &&
            !hasRunnerPositionals(target.args ?? []) &&
            vitestProjectArgs(target.args ?? []).length === 0
          ) {
            const targetVitestCfg = effectiveVitestConfigPath(
              target.scope,
              target.args ?? [],
              target.config,
              paths,
              memberMap,
            );
            if (targetVitestCfg && testSelection(target, { ignoreConfig: true }) === '') {
              upgradeIndex = planned.findIndex((entry) => {
                if (
                  entry.runner !== 'vitest' ||
                  entry.scope !== target.scope ||
                  entry.projects ||
                  (entry.wrapped && !target.wrapped) ||
                  hasSuiteFilter(entry.args ?? []) ||
                  hasRunnerPositionals(entry.args ?? []) ||
                  vitestProjectArgs(entry.args ?? []).length > 0 ||
                  testSelection(entry, { ignoreConfig: true }) !== ''
                ) {
                  return false;
                }
                const entryCfg = effectiveVitestConfigPath(
                  entry.scope,
                  entry.args ?? [],
                  entry.config,
                  paths,
                  memberMap,
                );
                return (
                  entryCfg !== null && vitestConfigExtends(targetVitestCfg, entryCfg, paths, read)
                );
              });
            }
          }
          if (upgradeIndex >= 0) planned[upgradeIndex] = target;
          else planned.push(target);
          if (nestedDirs.has(target.scope)) ctx.coveredNested?.add(target.scope);
          added = true;
          keptAny = true;
        }
        if (keptAny) {
          collectCalled(key);
          for (let index = notRun.length - 1; index >= 0; index -= 1) {
            const entry = notRun[index]!;
            if (
              entry.folder === scope &&
              entry.reason.endsWith(`requires build steps in "${key}"`)
            ) {
              notRun.splice(index, 1);
            }
          }
          if (extraNotRun.length > 0) notRun.push(...extraNotRun);
        }
        continue;
      }
      if (hasUnitTests && isBuildOrCheckScript(value, key, scripts, 0)) {
        notRun.push({
          folder: scope,
          file: manifestPath(scope),
          reason: `runs type or build checks in its separate "${key}" script, not in unit tests`,
        });
        continue;
      }
      if (hasUnitTests && /^test[:_-](?:cov(?:erage)?|ci)$/u.test(key)) {
        const unwrapped = stripCoverageWrapper(value);
        if (unwrapped !== null) {
          const hop = followScriptHop(unwrapped, key, scripts);
          if (
            hop &&
            hop.extra.length === 0 &&
            (planned.some((entry) => entry.scope === scope && entry.scriptKey === hop.key) ||
              (hop.key === 'test' && (scope === '.' ? rootTestRan : memberOwnScripts.has(scope))))
          ) {
            continue;
          }
          const parsedInner = inspectScriptLink(unwrapped);
          if (
            parsedInner.kind === 'runner' &&
            !parsedInner.conflict &&
            isCovered({ runner: parsedInner.runner, scope, args: parsedInner.args, coverage: true })
          ) {
            continue;
          }
        }
      }
      const links = splitAndChain(value);
      const hasMain = planned.length > 0;
      const noteExtra = (reason: string) => {
        notRun.push({ folder: scope, file: manifestPath(scope), reason });
      };
      if (!links) {
        if (RUNNER_MENTION.test(value)) {
          if (hasMain) {
            noteExtra(`has a separate "${key}" script using shell syntax that Temrax does not run`);
            continue;
          }
          return refuse(`Found test script "${key}" in ${manifestPath(scope)} using shell syntax.`);
        }
        if (hasMain) {
          noteExtra(`has a separate "${key}" script that Temrax does not run automatically`);
        }
        continue;
      }
      const resolvedLinkKinds = links.map((rawLink) => {
        const hop = followScriptHop(rawLink, key, scripts);
        const effective = hop?.value ?? rawLink;
        return { rawLink, hop, effective, parsed: inspectScriptLink(effective) };
      });
      if (isInteractiveScript(value, key, scripts)) {
        if (hasMain) {
          noteExtra(
            `runs interactive or debug mode in its separate "${key}" script, not in automated tests`,
          );
        }
        continue;
      }
      if (hasUnitTests && resolvedLinkKinds.length > 1) {
        const tail = resolvedLinkKinds.at(-1)!;
        const headNonTest = resolvedLinkKinds
          .slice(0, -1)
          .every(
            ({ effective, parsed }) =>
              parsed.kind === 'check' ||
              (parsed.kind === 'unknown' && !RUNNER_MENTION.test(effective)),
          );
        if (headNonTest && tail.parsed.kind === 'runner' && tail.parsed.runner === 'playwright') {
          noteExtra(`runs Playwright in its separate "${key}" script, not in "test"`);
          continue;
        }
        if (headNonTest && tail.parsed.kind === 'unsupported') {
          noteExtra(`runs ${tail.parsed.runner} in its separate "${key}" script, not in "test"`);
          continue;
        }
      }
      for (const { hop, effective, parsed } of resolvedLinkKinds) {
        const hopLinks = hop && !RUNNER_MENTION.test(effective) ? splitAndChain(effective) : null;
        if (hopLinks?.every((part) => isPureCheckLink(part, hop!.key, scripts, 0))) {
          continue;
        }
        if (parsed.kind === 'check' && parsed.pure) {
          continue;
        }
        if (parsed.kind === 'unsupported') {
          if (hasMain) {
            noteExtra(`runs ${parsed.runner} in its separate "${key}" script, not in "test"`);
            break;
          }
          return refuse(
            `Found test script "${key}" in ${manifestPath(scope)} using ${parsed.runner}.`,
          );
        }
        const subset = hop
          ? resolveScript(ctx, scope, hop.key, hop.value, scripts, 1, hop.extra)
          : parsed.kind === 'task' &&
              parsed.taskRunner.tasks.length > 0 &&
              /^--(?:affected|since)/u.test(parsed.taskRunner.unsupportedFlag ?? '')
            ? resolveScript(
                ctx,
                scope,
                key,
                effective.replace(/\s+--(?:affected|since(?:=\S+)?)/gu, ''),
                scripts,
              )
            : null;
        if (Array.isArray(subset) && subset.every(isCovered)) {
          continue;
        }
        if (hasMain) {
          noteExtra(`has a separate "${key}" script that Temrax does not run automatically`);
          break;
        }
        return typeof resolved === 'string'
          ? resolved
          : refuse(
              `Found test script "${key}" in ${manifestPath(scope)} that Temrax does not run.`,
            );
      }
    }
  }
  return added;
}

const LIVE_SERVER_WRAPPER = /\b(?:start-server-and-test|wait-on|concurrently)\b/u;

function vitestConfigBrowserProvider(
  paths: readonly string[],
  read: PresetProject['read'],
  args: readonly string[],
): 'playwright' | 'other' | null {
  const cfgPath = configArgFrom(args) ?? findConfigFile(paths, '.', VITEST_CONFIG);
  return cfgPath ? vitestBrowserProvider(read(cfgPath), args) : null;
}

function describeOmittedLink(
  raw: string,
  selfKey: string,
  scripts: Readonly<Record<string, string>>,
): string[] {
  const hop =
    followScriptHop(raw, selfKey, scripts) ?? followWrappedScriptHop(raw, selfKey, scripts);
  if (hop) return [`"${hop.key}"`];
  const parsed = inspectScriptLink(raw);
  if (parsed.kind === 'run-all') {
    const expanded = expandRunAll(parsed.rest, selfKey, scripts);
    if (expanded && expanded.length > 0) return expanded.map((name) => `"${name}"`);
  }
  const clean = raw.trim().replace(/\s+/gu, ' ').replaceAll('"', "'");
  const label = clean.length > 48 ? `${clean.slice(0, 45)}...` : clean;
  return label ? [`"${label}"`] : [];
}

function formatOmittedSteps(items: readonly string[]): string {
  if (items.length === 1) return items[0]!;
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  if (items.length <= 6) return `${items.slice(0, -1).join(', ')}, and ${items.at(-1)}`;
  return `${items.slice(0, 5).join(', ')}, and ${items.length - 5} other steps`;
}

function pnpmConfigArgsOf(
  pm: PackageManager | null,
  disablePnpmVersionManage: boolean,
  disablePnpmDepsVerify: boolean,
): readonly string[] {
  if (pm !== 'pnpm') return [];
  return [
    ...(disablePnpmVersionManage ? ['--config.manage-package-manager-versions=false'] : []),
    ...(disablePnpmDepsVerify ? ['--config.verify-deps-before-run=false'] : []),
  ];
}

/** The advice without a line that would run only one of `count` suites or steps. */
const withoutPart = (advice: string, count: number) =>
  wholeSuiteAdvice(advice, { count, isReplaceable: true, isSetUp: false });

/** Whether "test" does more than one thing. A line for its test runner would leave out the rest. */
function hasSeveralSteps(manifest: Manifest | null): boolean {
  const { pretest, test = '', posttest } = scriptsOf(manifest);
  return Boolean(pretest || posttest) || /&&|[|;\r\n]/u.test(test);
}

function splitShellSegments(script: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < script.length; i += 1) {
    const ch = script[i]!;
    if (quote) {
      current += ch;
      if (ch === '\\' && quote === '"' && i + 1 < script.length) {
        i += 1;
        current += script[i]!;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (
      ch === '|' ||
      ch === ';' ||
      ch === '>' ||
      ch === '<' ||
      (ch === '&' && script[i + 1] === '&')
    ) {
      if (current.trim()) segments.push(current.trim());
      current = '';
      if ((ch === '|' && script[i + 1] === '|') || (ch === '&' && script[i + 1] === '&')) i += 1;
      continue;
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

const MOCHA_DEFAULT_TARGET = /^(?:\.\/)?test(?:\/(?:|\*\.(?:js|cjs|mjs)))?$/u;
const MOCHA_DROPPABLE_FLAG =
  /^-(?:w|b|p|j)$|^--(?:watch|dry-run|pass-on-failing-test-suite|bail|parallel|jobs)$/u;

function inspectRawMochaScript(rawTest: string | undefined): {
  readonly runsMocha: boolean;
  readonly dropsSelection: boolean;
} {
  if (!isRealTestScript(rawTest)) return { runsMocha: false, dropsSelection: false };
  const normalized = rawTest.replace(/\\\r?\n/gu, ' ');
  let runsMocha = false;
  for (const segment of splitShellSegments(normalized)) {
    const words = commandWords(segment);
    if (!words) {
      if (/\bmocha\b/u.test(segment)) return { runsMocha: true, dropsSelection: true };
      continue;
    }
    let index = 0;
    let envWrapped = false;
    while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[index]!)) {
      envWrapped = true;
      index += 1;
    }
    const stripExec = () => {
      if (words[index] === 'cross-env') {
        envWrapped = true;
        index += 1;
        while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[index]!)) index += 1;
        if (words[index] === '--') index += 1;
      }
      if (words[index] === 'npx' || words[index] === 'bunx') {
        index += 1;
        while (index < words.length && ['--no-install', '-s', '--silent'].includes(words[index]!))
          index += 1;
      } else if (words[index] === 'pnpm' || words[index] === 'yarn') {
        index += 1;
        if (words[index] === 'exec' || words[index] === 'run') index += 1;
      }
    };
    stripExec();
    stripExec();
    let rest: readonly string[] = words.slice(index);
    if (rest[0] === 'nyc' || rest[0] === 'c8') {
      const stripped = stripCoverageWrapper(rest.join(' '));
      const unwrapped = stripped ? commandWords(stripped) : null;
      if (unwrapped) rest = unwrapped;
    }
    const head = rest[0] ?? '';
    if (
      head === 'node' &&
      rest.slice(1).some((arg) => /(?:^|\/)mocha(?:\.[cm]?js)?$/u.test(arg.replaceAll('\\', '/')))
    ) {
      return { runsMocha: true, dropsSelection: true };
    }
    if (head !== 'mocha' && !/(?:^|\/)mocha(?:\.js)?$/u.test(head.replaceAll('\\', '/'))) continue;
    runsMocha = true;
    if (envWrapped) return { runsMocha: true, dropsSelection: true };
    const args = rest.slice(1);
    for (let argIndex = 0; argIndex < args.length; argIndex += 1) {
      const arg = args[argIndex]!;
      if (arg === '--') continue;
      if (arg === '--reporter' || arg === '-R' || arg === '--reporter-options' || arg === '-O') {
        argIndex += 1;
        continue;
      }
      if (/^--(?:reporter|reporter-options)=/u.test(arg)) continue;
      if (arg === '--jobs' || arg === '-j') {
        argIndex += 1;
        continue;
      }
      if (/^--(?:jobs)=/u.test(arg) || MOCHA_DROPPABLE_FLAG.test(arg)) continue;
      if (!arg.startsWith('-') && MOCHA_DEFAULT_TARGET.test(arg)) continue;
      return { runsMocha: true, dropsSelection: true };
    }
  }
  return { runsMocha, dropsSelection: false };
}

function normalizeMochaExtensions(raw: unknown): string[] | null {
  if (typeof raw === 'string') {
    const items = raw
      .split(',')
      .map((item) => item.trim().replace(/^\./u, '').toLowerCase())
      .filter(Boolean);
    return items.length > 0 ? items : null;
  }
  if (Array.isArray(raw)) {
    const items = raw
      .filter((item): item is string => typeof item === 'string')
      .flatMap((item) => item.split(','))
      .map((item) => item.trim().replace(/^\./u, '').toLowerCase())
      .filter(Boolean);
    return items.length > 0 ? items : null;
  }
  return null;
}

function normalizeMochaSpecs(raw: unknown): string[] {
  if (typeof raw === 'string') {
    const clean = raw.trim();
    return clean ? [clean] : [];
  }
  if (Array.isArray(raw)) {
    return raw
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

function parseYamlStringList(
  lines: readonly string[],
  startIndex: number,
  inline: string,
): string[] {
  const trimmed = inline.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed
      .slice(1, -1)
      .split(',')
      .map((part) =>
        part
          .trim()
          .replace(/^(['"])(.*)\1$/u, '$2')
          .trim(),
      )
      .filter(Boolean);
  }
  if (trimmed.length > 0) {
    const unquoted = trimmed.replace(/^(['"])(.*)\1$/u, '$2').trim();
    return unquoted ? [unquoted] : [];
  }
  const items: string[] = [];
  for (let j = startIndex + 1; j < lines.length; j += 1) {
    const clean = lines[j]!.replace(/\s+#.*$/u, '');
    if (!clean.trim() || clean.trimStart().startsWith('#')) continue;
    const itemMatch = /^\s+-\s+(.+)$/u.exec(clean);
    if (!itemMatch) break;
    const value = itemMatch[1]!
      .trim()
      .replace(/^(['"])(.*)\1$/u, '$2')
      .trim();
    if (value) items.push(value);
  }
  return items;
}

function parseJsStringOrArrayProp(source: string, key: string): string[] | null {
  const arrayMatch = new RegExp(`\\b${key}\\s*:\\s*\\[([^\\]]*)\\]`, 'u').exec(source);
  if (arrayMatch) {
    const items: string[] = [];
    for (const match of arrayMatch[1]!.matchAll(/(['"`])([^'"`\r\n]+)\1/gu)) {
      const value = match[2]!.trim();
      if (value) items.push(value);
    }
    return items;
  }
  const scalarMatch = new RegExp(`\\b${key}\\s*:\\s*(['"\`])([^'"\`\\r\\n]+)\\1`, 'u').exec(source);
  if (scalarMatch) {
    const value = scalarMatch[2]!.trim();
    return value ? [value] : [];
  }
  return null;
}

function expandSimpleBraces(pattern: string, depth = 0): string[] {
  if (depth > 2) return [pattern];
  const match = /^(.*)\{([^{}]+)\}(.*)$/u.exec(pattern);
  if (!match) return [pattern];
  const parts = match[2]!.split(',').map((part) => part.trim());
  if (parts.length > 8) return [pattern];
  return parts.flatMap((part) => expandSimpleBraces(`${match[1]}${part}${match[3]}`, depth + 1));
}

function pathMatchesDirWithExt(
  entry: string,
  dir: string,
  recursive: boolean,
  extSet: ReadonlySet<string>,
): boolean {
  const prefix = dir === '.' || dir === '' ? '' : `${dir}/`;
  if (prefix && !entry.startsWith(prefix)) return false;
  const rel = prefix ? entry.slice(prefix.length) : entry;
  if (!recursive && rel.includes('/')) return false;
  const dot = rel.lastIndexOf('.');
  if (dot <= rel.lastIndexOf('/')) return false;
  return extSet.has(rel.slice(dot + 1).toLowerCase());
}

function specMatchesTrackedFile(
  rawSpec: string,
  paths: readonly string[],
  recursive: boolean,
  extSet: ReadonlySet<string>,
): boolean {
  const clean = rawSpec.trim().replaceAll('\\', '/').replace(/^\.\//u, '').replace(/\/+$/u, '');
  if (!clean || clean.startsWith('!') || clean.startsWith('../')) return false;
  for (const variant of expandSimpleBraces(clean)) {
    if (/[*?]/u.test(variant)) {
      const rx = globToRegExp(variant);
      if (paths.some((entry) => !IGNORED_DIR.test(entry) && rx.test(entry))) return true;
    } else if (paths.includes(variant)) {
      return true;
    } else if (
      paths.some(
        (entry) =>
          !IGNORED_DIR.test(entry) && pathMatchesDirWithExt(entry, variant, recursive, extSet),
      )
    ) {
      return true;
    }
  }
  return false;
}

const MOCHA_DEFAULT_EXTENSIONS = ['js', 'cjs', 'mjs'];

function bareMochaSelectsTests(
  paths: readonly string[],
  read: PresetProject['read'],
  root: Manifest | null,
): boolean {
  const specs: string[] = [];
  let recursive = false;
  let extensions: readonly string[] = MOCHA_DEFAULT_EXTENSIONS;

  const applyRecord = (record: Manifest) => {
    specs.push(...normalizeMochaSpecs(record['spec']));
    if (record['recursive'] === true) recursive = true;
    const parsedExt = normalizeMochaExtensions(record['extension']);
    if (parsedExt) extensions = parsedExt;
  };

  if (isRecord(root?.['mocha'])) applyRecord(root['mocha']);

  const configFile = findConfigFile(paths, '.', MOCHA_CONFIG);
  if (configFile) {
    const text = read(configFile);
    if (text !== null) {
      if (/\.jsonc?$/iu.test(configFile)) {
        try {
          const parsed: unknown = JSON.parse(stripJsComments(text));
          if (isRecord(parsed)) applyRecord(parsed);
        } catch {
          // Unreadable config cannot prove default test selection.
        }
      } else if (/\.ya?ml$/iu.test(configFile)) {
        const lines = text.split(/\r?\n/u);
        for (let i = 0; i < lines.length; i += 1) {
          const clean = lines[i]!.replace(/\s+#.*$/u, '').trim();
          if (!clean || clean.startsWith('#')) continue;
          const specMatch = /^['"]?spec['"]?\s*:(.*)$/iu.exec(clean);
          if (specMatch) specs.push(...parseYamlStringList(lines, i, specMatch[1]!));
          const extMatch = /^['"]?extension['"]?\s*:(.*)$/iu.exec(clean);
          if (extMatch) {
            const parsedExt = normalizeMochaExtensions(parseYamlStringList(lines, i, extMatch[1]!));
            if (parsedExt) extensions = parsedExt;
          }
          if (/^['"]?recursive['"]?\s*:\s*true$/iu.test(clean)) recursive = true;
        }
      } else {
        const stripped = stripJsComments(text);
        const jsSpecs = parseJsStringOrArrayProp(stripped, 'spec');
        if (jsSpecs) specs.push(...jsSpecs);
        const jsExts = parseJsStringOrArrayProp(stripped, 'extension');
        const parsedExt = jsExts ? normalizeMochaExtensions(jsExts) : null;
        if (parsedExt) extensions = parsedExt;
        if (/\brecursive\s*:\s*true\b/u.test(stripped)) recursive = true;
      }
    }
  }

  const extSet = new Set(extensions);
  if (specs.length > 0) {
    return specs.some((pattern) => specMatchesTrackedFile(pattern, paths, recursive, extSet));
  }
  return paths.some(
    (entry) => !IGNORED_DIR.test(entry) && pathMatchesDirWithExt(entry, 'test', recursive, extSet),
  );
}

function detectAdviceRunner(
  refusal: string,
  paths: readonly string[],
  read: PresetProject['read'],
  root: Manifest | null,
  members: readonly WorkspaceMember[],
  rootDeps: ReadonlySet<string>,
  pm: PackageManager | null,
): TestRunner | 'generic' | null {
  if (/Plug'n'Play/u.test(refusal)) return 'generic';
  if (/includes build or check step /u.test(refusal)) return 'generic';
  const rootScriptsMap = scriptsOf(root);
  const rawTest = rootScriptsMap['test'];
  if (isRealTestScript(rawTest) && LIVE_SERVER_WRAPPER.test(rawTest)) return 'generic';
  if (isRealTestScript(rawTest) && /\bng\s+test\b/u.test(rawTest)) return 'generic';
  const namesMemberManifest = members.some(
    (member) =>
      refusal.includes(` in "${member.folder}/package.json"`) ||
      refusal.includes(` in ${member.folder}/package.json`),
  );
  if (
    members.length > 0 &&
    ((isRealTestScript(rawTest) && /\b(?:turbo|lage|vp\s+run)\b|^\s*echo\b/u.test(rawTest)) ||
      namesMemberManifest)
  ) {
    return 'generic';
  }
  const rawMocha = inspectRawMochaScript(rawTest);
  if (rawMocha.dropsSelection) return 'generic';
  const scripts = Object.values(rootScriptsMap);
  const mentions = (pattern: RegExp) => scripts.some((script) => pattern.test(script));
  const rootOnly = members.length === 0;
  const hasVitest =
    rootDeps.has('vitest') ||
    (rootOnly && Boolean(findConfigFile(paths, '.', VITEST_CONFIG))) ||
    mentions(/\bvitest\b/u);
  const hasJest =
    rootDeps.has('jest') ||
    (rootOnly &&
      (Boolean(findConfigFile(paths, '.', JEST_CONFIG)) || root?.['jest'] !== undefined)) ||
    mentions(/\bjest\b/u);
  const hasPlaywright =
    rootDeps.has('@playwright/test') ||
    (rootOnly && Boolean(findConfigFile(paths, '.', PLAYWRIGHT_CONFIG))) ||
    mentions(/\bplaywright\b/u);
  const hasBun =
    pm === 'bun' ||
    rootDeps.has('@types/bun') ||
    rootDeps.has('bun-types') ||
    (rootOnly && paths.includes('bunfig.toml')) ||
    mentions(/\bbun\s+test\b/u);
  const hasNode = mentions(/\bnode\b[^\n]*--test\b/u);
  const hasMochaConfig =
    rootOnly &&
    (Boolean(findConfigFile(paths, '.', MOCHA_CONFIG)) || root?.['mocha'] !== undefined);
  const hasNonConfigJsFile = paths.some(
    (entry) =>
      !IGNORED_DIR.test(entry) &&
      /\.[cm]?[jt]sx?$/iu.test(entry) &&
      !MOCHA_CONFIG.test(posix.basename(entry)),
  );
  const bareMochaWorks = bareMochaSelectsTests(paths, read, root);
  const hasMocha =
    rootOnly &&
    (rootDeps.has('mocha') || hasMochaConfig) &&
    !/does not match the detected test runner/u.test(refusal) &&
    (bareMochaWorks || (rawMocha.runsMocha && !hasNonConfigJsFile));

  if (/\bmocha\b/iu.test(refusal) && hasMocha) return 'mocha';
  if (/\bvitest\b/iu.test(refusal) && hasVitest) return 'vitest';
  if (/\bplaywright\b/iu.test(refusal) && hasPlaywright) return 'playwright';
  if (/\bbun\b/iu.test(refusal) && hasBun) return 'bun';
  if (/\bnode\s+[^\n]*--test\b/iu.test(refusal) && hasNode) return 'node';
  if (/\bjest\b/iu.test(refusal) && hasJest) return 'jest';
  if (hasMocha && !hasVitest && !hasJest) return 'mocha';
  if (hasVitest && !hasJest) return 'vitest';
  if (hasJest && !hasVitest) return 'jest';
  if (hasVitest) return 'vitest';
  if (hasMocha) return 'mocha';
  if (hasPlaywright) return 'playwright';
  if (hasBun) return 'bun';
  if (hasNode) return 'node';
  return 'generic';
}

function workspaceIn({ paths, read }: PresetProject) {
  // Keep all tracked files for scripts that explicitly target compiled output.
  const sources = paths.filter((path) => !copyFolder.test(path));
  const root = paths.includes('package.json') ? readManifest(read, 'package.json') : null;
  return { root, sources, memberFolders: workspaceFolders(sources, read, root) };
}

export function commands(project: PresetProject): PresetAnswer {
  const { paths, read } = project;
  const workspace = workspaceIn(project);
  const initialCwdPrefix =
    project.repository && project.repository.folder !== '.' ? project.repository.folder : '';
  const answer = planCommands(project, workspace, 0, initialCwdPrefix);
  if (typeof answer !== 'string') return answer;
  const { root, memberFolders } = workspace;
  if (typeof memberFolders === 'string') return memberFolders;
  const pmResult = classifyPackageManager(paths, read, root, memberFolders);
  const pm = typeof pmResult === 'string' ? null : pmResult.pm;
  const pnpmConfigArgs =
    typeof pmResult === 'string'
      ? []
      : pnpmConfigArgsOf(
          pm,
          Boolean(pmResult.disablePnpmVersionManage),
          Boolean(pmResult.disablePnpmDepsVerify),
        );
  const rootDeps = dependenciesOf(root);
  const members: WorkspaceMember[] = [];
  for (const folder of memberFolders) {
    const manifest = readManifest(read, `${folder}/package.json`);
    if (!manifest) continue;
    const deps = dependenciesOf(manifest);
    members.push({
      folder,
      name: typeof manifest['name'] === 'string' ? manifest['name'] : null,
      manifest,
      deps,
      jestConfig: findConfigFile(paths, folder, JEST_CONFIG),
      vitestConfig: findConfigFile(paths, folder, VITEST_CONFIG),
      playwrightConfig: findConfigFile(paths, folder, PLAYWRIGHT_CONFIG),
      mochaConfig: findConfigFile(paths, folder, MOCHA_CONFIG),
    });
  }
  const customAdvice =
    /Plug'n'Play/u.test(answer) || !pm
      ? null
      : buildRefusalAdvice({
          refusal: answer,
          paths,
          read,
          root,
          members,
          rootDeps,
          pm,
          pnpmConfigArgs,
          emitTarget: (target, member, used) =>
            emitTarget(
              target,
              pm,
              pnpmConfigArgs,
              member,
              rootDeps,
              paths.includes('pnpm-workspace.yaml'),
              used,
              false,
              0,
            ),
          formatOmittedSteps,
          describeOmittedLink,
          vitestConfigBrowserProvider: (args) => vitestConfigBrowserProvider(paths, read, args),
        });
  const runner = detectAdviceRunner(answer, paths, read, root, members, rootDeps, pm);
  if (
    !customAdvice &&
    runner === 'generic' &&
    answer.startsWith('Temrax has no preset for cypress yet.')
  ) {
    return (
      'Temrax has no preset for cypress yet. Check whether the Cypress suite needs a local app server or browser setup, ' +
      'configure Cypress with --reporter junit and --reporter-options mochaFile={reports}/cypress-[hash].xml ' +
      '(or a separate unit runner if the project has one), and pass --test-command and --test-reports.'
    );
  }
  const advice = fitRefusalAdvice(answer, runner, customAdvice);
  return hasSeveralSteps(root) ? withoutPart(advice, 2) : advice;
}

function planCommands(
  project: PresetProject,
  { root, memberFolders, sources }: ReturnType<typeof workspaceIn>,
  depth = 0,
  cwdPrefix = '',
): PresetAnswer {
  const { paths, read } = project;
  const has = (path: string) => paths.includes(path);
  if (has('package.json') && !root) return refuse('Its package.json is unreadable.');
  if (depth === 0 && has('rush.json') && !has('package.json')) {
    const hasRushTests =
      sources.some((entry) => !IGNORED_DIR.test(entry) && JS_TEST_FILE.test(entry)) ||
      sources.some((entry) => {
        if (posix.basename(entry) !== 'package.json' || IGNORED_DIR.test(entry)) return false;
        const sub = readManifest(read, entry);
        if (!sub) return false;
        const subScripts = scriptsOf(sub);
        return (
          Object.entries(subScripts).some(
            ([name, cmd]) => /(?:^|[:_-])test(?:$|[:_-])/iu.test(name) && isRealTestScript(cmd),
          ) || Object.values(subScripts).some((cmd) => RUNNER_MENTION.test(cmd))
        );
      });
    if (!hasRushTests) return { commands: [], environment: [] };
    return (
      'This is a Rush monorepo (rush.json), which Temrax does not expand automatically. ' +
      'Check the "projects" folders in rush.json and each package\'s test script (often Heft or Jest) for JUnit or Jest JSON output, then pass --test-command, --test-reports and --test-folder for each package with tests.'
    );
  }

  if (typeof memberFolders === 'string') return memberFolders;
  const pmResult = classifyPackageManager(paths, read, root, memberFolders);
  if (typeof pmResult === 'string') return pmResult;
  const {
    pm,
    ignoredLockfiles,
    disablePnpmVersionManage = false,
    disablePnpmDepsVerify = false,
  } = pmResult;
  const pnpmConfigArgs = pnpmConfigArgsOf(pm, disablePnpmVersionManage, disablePnpmDepsVerify);

  const memberMap = new Map<string, WorkspaceMember>();
  const rootDeps = dependenciesOf(root);
  const allDeps = new Set(rootDeps);
  for (const folder of memberFolders) {
    const manifest = readManifest(read, `${folder}/package.json`);
    if (!manifest) return refuse(`Its ${folder}/package.json is unreadable.`);
    const deps = dependenciesOf(manifest);
    for (const dep of deps) allDeps.add(dep);
    memberMap.set(folder, {
      folder,
      name: typeof manifest['name'] === 'string' ? manifest['name'] : null,
      manifest,
      deps,
      jestConfig: findConfigFile(paths, folder, JEST_CONFIG),
      vitestConfig: findConfigFile(paths, folder, VITEST_CONFIG),
      playwrightConfig: findConfigFile(paths, folder, PLAYWRIGHT_CONFIG),
      mochaConfig: findConfigFile(paths, folder, MOCHA_CONFIG),
    });
  }
  const members = [...memberMap.values()];
  const nestedScan = inspectNestedProjects(sources, read, memberFolders);
  if (nestedScan.rootDenoRefusal) return nestedScan.rootDenoRefusal;
  const { nested: rawNested, mainTestFiles, nestedDirs, githubNotRun } = nestedScan;

  const notRun: NotRun[] = [...ignoredLockfiles, ...githubNotRun];
  const coveredNested = new Set<string>();
  const skippedRootScripts = new Set<string>();
  const rootScripts = scriptsOf(root);
  const rawTestScript = rootScripts['test'];
  const turboJson = has('turbo.json') ? readManifest(read, 'turbo.json') : null;
  const turboTasks = turboJson?.['tasks'] ?? turboJson?.['pipeline'];
  const turboRootTasks = new Set(
    isRecord(turboTasks)
      ? Object.keys(turboTasks)
          .filter((key) => key.startsWith('//#'))
          .map((key) => key.slice(3))
      : [],
  );
  const turboTaskDependsOn = new Map<string, readonly string[]>();
  if (isRecord(turboTasks)) {
    for (const [taskName, entry] of Object.entries(turboTasks)) {
      if (!isRecord(entry) || !Array.isArray(entry['dependsOn'])) continue;
      const deps = entry['dependsOn'].filter(
        (dep): dep is string => typeof dep === 'string' && dep.trim().length > 0,
      );
      if (deps.length > 0) turboTaskDependsOn.set(taskName, deps);
    }
  }
  const ctx: ScriptContext = {
    members,
    rootScripts,
    rootDeps,
    turboRootTasks,
    turboTaskDependsOn,
    pm,
    paths,
    read,
    notRun,
    coveredNested,
    skippedRootScripts,
  };

  const rootHasOwnJsTests = sources.some(
    (entry) =>
      JS_TEST_FILE.test(entry) &&
      !IGNORED_DIR.test(posix.dirname(entry)) &&
      !hasAncestor(entry, new Set([...nestedDirs, ...memberFolders])),
  );
  const workspaceEchoRoot =
    members.length > 0 &&
    !rootHasOwnJsTests &&
    isRealTestScript(rawTestScript) &&
    isWorkspaceRootEchoPlaceholder(rawTestScript) &&
    !isRealTestScript(rootScripts['pretest']) &&
    !isRealTestScript(rootScripts['posttest']);

  const rootResult = workspaceEchoRoot
    ? []
    : resolveScript(ctx, '.', 'test', rawTestScript, rootScripts);
  if (
    isRealTestScript(rawTestScript) &&
    (typeof rootResult === 'string' || rootResult === null) &&
    isOwnLauncherCommand(rawTestScript, 'test', rootScripts) &&
    !hasUnitRunnerInScript(rawTestScript, 'test', rootScripts)
  ) {
    return OWN_LAUNCHER_REFUSAL;
  }
  if (typeof rootResult === 'string') return rootResult;
  const rawRootTargets = rootResult ?? [];
  if (rawRootTargets.some((target) => hasDanglingValueFlag(target.args ?? []))) {
    return refuse('Script "test" in package.json uses a flag that expects an argument.');
  }
  const isEmptyMissingJestMember = (
    member: WorkspaceMember,
    targets: readonly PlannedTarget[],
  ): boolean =>
    targets.length > 0 &&
    targets.every((target) => target.runner === 'jest' && !target.args?.length) &&
    !member.deps.has('jest') &&
    !rootDeps.has('jest') &&
    memberJsTestFiles(paths, member.folder).length === 0;
  const rootTargetsByMember = new Map<string, PlannedTarget[]>();
  for (const target of rawRootTargets) {
    if (target.scope === '.') continue;
    const list = rootTargetsByMember.get(target.scope) ?? [];
    list.push(target);
    rootTargetsByMember.set(target.scope, list);
  }
  const skippedEmptyJestMembers = new Set<string>();
  for (const [scope, targets] of rootTargetsByMember) {
    const member = memberMap.get(scope);
    if (member && isEmptyMissingJestMember(member, targets)) {
      skippedEmptyJestMembers.add(scope);
      notRun.push({
        folder: scope,
        file: manifestPath(scope),
        reason: 'declares a bare "jest" test script without a jest dependency or test files',
      });
    }
  }
  const rootTargets =
    skippedEmptyJestMembers.size > 0
      ? rawRootTargets.filter((target) => !skippedEmptyJestMembers.has(target.scope))
      : rawRootTargets;
  const rootExpanded =
    rawRootTargets.length > 1 || rawRootTargets.some((target) => target.scope !== '.');
  const singleRoot = !rootExpanded && rootTargets.length === 1 ? rootTargets[0]! : null;

  const memberOwnScripts = new Map<string, PlannedTarget[]>();
  const skippedMembers: {
    readonly member: WorkspaceMember;
    readonly refusal: string;
    readonly testFiles: number;
  }[] = [];
  const targetedMembers = new Set(
    rawRootTargets.filter((target) => target.scope !== '.').map((target) => target.scope),
  );
  const rootTargetsMembers = rootExpanded && targetedMembers.size > 0;
  const excludedMembers = new Set(
    rootTargetsMembers ? memberFolders.filter((folder) => !targetedMembers.has(folder)) : [],
  );
  for (const member of members) {
    if (targetedMembers.has(member.folder) || excludedMembers.has(member.folder)) continue;
    const memberScripts = scriptsOf(member.manifest);
    if (!isRealTestScript(memberScripts['test'])) continue;
    const resolved = resolveScript(
      ctx,
      member.folder,
      'test',
      memberScripts['test'],
      memberScripts,
    );
    if (typeof resolved === 'string') {
      skippedMembers.push({
        member,
        refusal: resolved,
        testFiles: memberJsTestFiles(paths, member.folder).length,
      });
      continue;
    }
    if (resolved === null) {
      skippedMembers.push({
        member,
        refusal: refuse(
          `Found a test script in "${member.folder}/package.json" that Temrax does not run.`,
        ),
        testFiles: memberJsTestFiles(paths, member.folder).length,
      });
      continue;
    }
    if (resolved.some((target) => hasDanglingValueFlag(target.args ?? []))) {
      skippedMembers.push({
        member,
        refusal: refuse(
          `Script "test" in ${manifestPath(member.folder)} uses a flag that expects an argument.`,
        ),
        testFiles: memberJsTestFiles(paths, member.folder).length,
      });
      continue;
    }
    if (isEmptyMissingJestMember(member, resolved)) {
      notRun.push({
        folder: member.folder,
        file: manifestPath(member.folder),
        reason: 'declares a bare "jest" test script without a jest dependency or test files',
      });
      continue;
    }
    memberOwnScripts.set(member.folder, resolved);
  }

  const rootJestConfig = findConfigFile(paths, '.', JEST_CONFIG);
  const rootHasJest = Boolean(rootJestConfig || root?.['jest'] !== undefined);
  const rootJestProjects =
    (isRecord(root?.['jest']) && 'projects' in root['jest']) ||
    hasConfigKey(rootJestConfig ? read(rootJestConfig) : null, 'projects');
  const rootVitestConfig = findConfigFile(paths, '.', VITEST_CONFIG);
  const rootVitestText = rootVitestConfig ? read(rootVitestConfig) : null;
  const rootVitestInfo = vitestProjectInfo(rootVitestText);
  const rootVitestCovers = Boolean(
    rootVitestConfig &&
    (/^vitest\.workspace\./u.test(rootVitestConfig) ||
      hasConfigKey(rootVitestText, 'projects|workspace')),
  );
  const rootPlaywrightConfig = findConfigFile(paths, '.', PLAYWRIGHT_CONFIG);
  const rootMochaConfig = findConfigFile(paths, '.', MOCHA_CONFIG);
  const rootHasMocha = Boolean(rootMochaConfig || root?.['mocha'] !== undefined);
  const memberHasRunner = (member: WorkspaceMember, runner: TestRunner) =>
    Boolean(memberOwnScripts.get(member.folder)?.some((target) => target.runner === runner));

  const otherFolders = new Set([...nestedDirs, ...memberFolders]);
  const rootTests = sources.filter(
    (entry) =>
      JS_TEST_FILE.test(entry) &&
      !IGNORED_DIR.test(posix.dirname(entry)) &&
      !hasAncestor(entry, otherFolders),
  );
  const rootHasJsTests = rootTests.length > 0;
  const rootHasPlaywrightTests = rootTests.some((entry) =>
    hasPlaywrightRuntimeImport(read(entry) ?? ''),
  );
  const rootHasTestScriptFor = (pattern: RegExp) =>
    Object.entries(rootScripts).some(([key, value]) => {
      if (!/^test(?:[:_-]|$)/u.test(key) || !isRealTestScript(value) || !pattern.test(value)) {
        return false;
      }
      const parsed = inspectScriptLink(value);
      return !(
        parsed.kind === 'runner' &&
        (hasDanglingValueFlag(parsed.args) ||
          isArglessHelperScript(key, parsed.runner, parsed.args))
      );
    });
  const memberHasTests = (folder: string) => memberJsTestFiles(paths, folder).length > 0;
  const mochaExtensions = new Set(MOCHA_DEFAULT_EXTENSIONS);
  const hasMochaTests = (folder: string) => {
    const dir = folder === '.' ? 'test' : `${folder}/test`;
    return (
      !memberMap.has(dir) &&
      !nestedDirs.has(dir) &&
      paths.some((file) => pathMatchesDirWithExt(file, dir, false, mochaExtensions))
    );
  };
  const memberHasPlaywrightTests = (folder: string) =>
    memberJsTestFiles(paths, folder).some((file) => hasPlaywrightRuntimeImport(read(file) ?? ''));
  const memberHasNoOtherRunner = (m: WorkspaceMember, runner: TestRunner) =>
    !memberOwnScripts.has(m.folder) &&
    (runner === 'jest' || (!m.jestConfig && m.manifest['jest'] === undefined)) &&
    (runner === 'vitest' || !m.vitestConfig) &&
    (runner === 'mocha' || (!m.mochaConfig && m.manifest['mocha'] === undefined)) &&
    (runner === 'playwright' || !m.playwrightConfig);
  const jestMembers = members.filter(
    (m) =>
      m.jestConfig ||
      m.manifest['jest'] !== undefined ||
      (m.deps.has('jest') && memberHasNoOtherRunner(m, 'jest') && memberHasTests(m.folder)) ||
      memberHasRunner(m, 'jest'),
  );
  const vitestMembers = members.filter(
    (m) =>
      m.vitestConfig ||
      (m.deps.has('vitest') && memberHasNoOtherRunner(m, 'vitest') && memberHasTests(m.folder)) ||
      memberHasRunner(m, 'vitest'),
  );
  const playwrightMembers = members.filter(
    (m) =>
      m.playwrightConfig ||
      (m.deps.has('@playwright/test') && memberHasPlaywrightTests(m.folder)) ||
      memberHasRunner(m, 'playwright'),
  );
  const mochaMembers = members.filter(
    (m) =>
      m.mochaConfig ||
      m.manifest['mocha'] !== undefined ||
      (m.deps.has('mocha') &&
        memberHasNoOtherRunner(m, 'mocha') &&
        (memberHasTests(m.folder) || hasMochaTests(m.folder))) ||
      memberHasRunner(m, 'mocha') ||
      Object.entries(scriptsOf(m.manifest)).some(
        ([k, v]) => /^test(?:[:_-]|$)/u.test(k) && /\bmocha\b/u.test(v),
      ),
  );

  if (!rootExpanded && rootHasJest && !rootJestProjects) {
    const conflict = jestMembers.find(
      (m) => (m.jestConfig || m.manifest['jest'] !== undefined) && !memberOwnScripts.has(m.folder),
    );
    if (conflict) {
      const cfgPath = conflict.jestConfig
        ? `${conflict.folder}/${conflict.jestConfig}`
        : manifestPath(conflict.folder);
      return refuse(
        `Found member Jest config in "${cfgPath}", but root Jest config lacks "projects".`,
      );
    }
  }
  if (!rootExpanded && rootVitestConfig && !rootVitestCovers) {
    const conflict = vitestMembers.find((m) => m.vitestConfig && !memberOwnScripts.has(m.folder));
    if (conflict) {
      return refuse(
        `Found member Vitest config in "${conflict.folder}/${conflict.vitestConfig}", but root ${rootVitestConfig} lacks "projects" or "workspace".`,
      );
    }
  }

  const planned: PlannedTarget[] = [...rootTargets];
  let vitestBrowserSkipped = false;
  if (
    singleRoot?.runner === 'vitest' &&
    rootVitestInfo.hasBrowserProject &&
    rootVitestInfo.complete &&
    rootVitestInfo.unitProjects.length > 0 &&
    vitestProjectArgs(singleRoot.args ?? []).length === 0
  ) {
    const unitScriptKey = ['test-unit', 'test:unit'].find((key) =>
      isRealTestScript(rootScripts[key]),
    );
    const unitResolved = unitScriptKey
      ? resolveScript(ctx, '.', unitScriptKey, rootScripts[unitScriptKey], rootScripts)
      : null;
    const unitScriptProjects = Array.isArray(unitResolved)
      ? unitResolved.flatMap((entry) => vitestProjectArgs(entry.args ?? []))
      : [];
    const matchesExactlyUnitProjects =
      unitScriptProjects.length > 0 &&
      rootVitestInfo.unitProjects.every((name) =>
        unitScriptProjects.some((pattern) => globToRegExp(pattern).test(name)),
      ) &&
      rootVitestInfo.omittedProjects.every(
        (name) => !unitScriptProjects.some((pattern) => globToRegExp(pattern).test(name)),
      );
    if (
      Array.isArray(unitResolved) &&
      unitResolved.length > 0 &&
      unitResolved.every((entry) => entry.runner === 'vitest') &&
      matchesExactlyUnitProjects
    ) {
      planned.splice(0, planned.length, ...unitResolved);
      vitestBrowserSkipped = true;
    } else {
      const projectArgs = rootVitestInfo.unitProjects.flatMap((name) => ['--project', name]);
      planned[0] = {
        ...singleRoot,
        args: [...(singleRoot.args ?? []), ...projectArgs],
        passthrough: [...(singleRoot.passthrough ?? []), ...projectArgs],
      };
      vitestBrowserSkipped = true;
    }
  }
  const allCoveredBy = new Set<TestRunner>();
  const bunfig = has('bunfig.toml') ? read('bunfig.toml') : null;
  const hasPlanned = (runner: TestRunner, scope?: string) =>
    planned.some(
      (target) => target.runner === runner && (scope === undefined || target.scope === scope),
    );
  const rootSelectsScope =
    singleRoot?.runner === 'jest' &&
    (hasRunnerPositionals(singleRoot.args ?? []) ||
      (singleRoot.args ?? []).some((arg) =>
        /^-(?:c|-config|-projects|-selectProjects|t|-testNamePattern|-testPathPattern|-testRegex)$/u.test(
          splitFlag(arg)[0],
        ),
      ));
  let memberOnlyJest = false;
  let jestProjects: string[] = [];

  if (!rootExpanded) {
    const useMemberVitest =
      (!rootVitestConfig &&
        singleRoot?.runner !== 'vitest' &&
        vitestMembers.some((m) => m.vitestConfig)) ||
      (vitestMembers.length > 0 &&
        !rootVitestCovers &&
        vitestMembers.some((m) => memberOwnScripts.has(m.folder)));
    if (
      !hasPlanned('vitest', '.') &&
      (rootVitestConfig ||
        (rootDeps.has('vitest') &&
          ((!planned.length && rootHasJsTests) ||
            rootHasTestScriptFor(/\b(?:vitest|vp\s+test)\b/u)) &&
          !vitestMembers.length &&
          !memberOwnScripts.size))
    ) {
      planned.push({
        runner: 'vitest',
        scope: '.',
        ...(rootVitestConfig ? { config: rootVitestConfig } : {}),
      });
    }
    if (hasPlanned('vitest', '.') && !useMemberVitest && !singleRoot?.args?.length) {
      allCoveredBy.add('vitest');
    }
    if (useMemberVitest) {
      const rootSelectedProjects = new Set(
        planned
          .filter((entry) => entry.scope === '.' && entry.runner === 'vitest')
          .flatMap((entry) => vitestProjectArgs(entry.args ?? [])),
      );
      for (const member of vitestMembers) {
        const own = memberOwnScripts.get(member.folder)?.filter((t) => t.runner === 'vitest') ?? [];
        const uncoveredOwn = own.filter((target) => {
          const hopProjects = target.fromWorkspaceRoot ? vitestProjectArgs(target.args ?? []) : [];
          return !(
            Boolean(target.fromWorkspaceRoot) &&
            hopProjects.length > 0 &&
            hopProjects.every((project) => rootSelectedProjects.has(project))
          );
        });
        if (own.length > 0) {
          planned.push(...uncoveredOwn);
        } else {
          planned.push({
            runner: 'vitest' as const,
            scope: member.folder,
            ...(member.vitestConfig ? { config: member.vitestConfig } : {}),
          });
        }
      }
    }
    if (
      rootHasJest ||
      (rootDeps.has('jest') &&
        ((!planned.length && rootHasJsTests) || rootHasTestScriptFor(/\bjest\b/u))) ||
      jestMembers.length > 0 ||
      singleRoot?.runner === 'jest'
    ) {
      memberOnlyJest =
        !hasPlanned('jest', '.') && !rootHasJest && jestMembers.length > 0 && !rootSelectsScope;
      if (memberOnlyJest) {
        // A filtered member script cannot stand in for the project's full suite.
        const isUnfilteredMemberJest = (target: PlannedTarget) => {
          if (target.runner !== 'jest') return false;
          const args = target.args ?? [];
          return (
            !hasSuiteFilter(args) &&
            !hasRunnerPositionals(args) &&
            !args.some((arg) =>
              /^-(?:t|-testNamePattern|-testPathPattern|-testRegex|-projects?|-selectProjects)$/u.test(
                splitFlag(arg)[0],
              ),
            )
          );
        };
        jestProjects = jestMembers
          .filter((member) => !memberOwnScripts.get(member.folder)?.some(isUnfilteredMemberJest))
          .map((member) => member.folder);
        if (jestProjects.length)
          planned.push({ runner: 'jest', scope: '.', projects: jestProjects });
      } else if (!hasPlanned('jest', '.')) {
        planned.push({ runner: 'jest', scope: '.' });
      }
      if (!memberOnlyJest && !rootSelectsScope) allCoveredBy.add('jest');
    }
    const membersHoldMocha =
      mochaMembers.length > 0 && !isRealTestScript(rawTestScript) && !rootHasJsTests;
    if (
      !hasPlanned('mocha', '.') &&
      ((rootHasMocha && !membersHoldMocha) ||
        (rootDeps.has('mocha') &&
          (rootHasJsTests || hasMochaTests('.') || rootHasTestScriptFor(/\bmocha\b/u)) &&
          !mochaMembers.length &&
          !memberOwnScripts.size &&
          !planned.length))
    ) {
      planned.push({
        runner: 'mocha',
        scope: '.',
        ...(rootMochaConfig ? { config: rootMochaConfig } : {}),
      });
    }
    if (hasPlanned('mocha', '.') && !mochaMembers.length && !singleRoot?.args?.length) {
      allCoveredBy.add('mocha');
    }
    if (mochaMembers.length > 0 && !hasPlanned('mocha', '.')) {
      for (const member of mochaMembers) {
        const own = memberOwnScripts.get(member.folder)?.filter((t) => t.runner === 'mocha') ?? [];
        planned.push(
          ...(own.length
            ? own
            : [
                {
                  runner: 'mocha' as const,
                  scope: member.folder,
                  ...(member.mochaConfig ? { config: member.mochaConfig } : {}),
                },
              ]),
        );
      }
    }
    if (
      pm === 'bun' &&
      !planned.length &&
      !memberOwnScripts.size &&
      (Boolean(bunfig && /^\s*\[test(?:\.|\])/mu.test(bunfig)) || Boolean(findJsTestFile(paths)))
    ) {
      planned.push({ runner: 'bun', scope: '.' });
    }
    if (hasPlanned('bun', '.') && !singleRoot?.args?.length) allCoveredBy.add('bun');
    if (
      hasPlanned('bun') &&
      bunfig &&
      /\[test\.reporter\][\s\S]*?^\s*junit\s*=|\[test\][\s\S]*?^\s*reporter\.junit\s*=/mu.test(
        bunfig,
      )
    ) {
      return 'Its bunfig.toml configures [test.reporter] junit, which overrides --reporter-outfile in Bun. Remove that setting, or pass --test-command "bun test" --test-reports "<path>".';
    }
  }

  const hasExtraPlaywrightScript = Object.entries(rootScripts).some(
    ([key, value]) =>
      key !== 'test' &&
      isRealTestScript(value) &&
      isTestLikeScript(key, value, '.', paths, read) &&
      /\bplaywright\b/u.test(value.replace(/\bplaywright\s+install(?:-deps)?\b/gu, '')),
  );
  const rootHasPlaywrightE2e =
    isRealTestScript(rootScripts['test:e2e']) && /\bplaywright\b/u.test(rootScripts['test:e2e']);
  const runsDefaultBrowser = (args: readonly string[]) => {
    if (restrictsBrowserSuite(args)) return false;
    const config = configArgFrom(args);
    return !rootPlaywrightConfig || !config || config === rootPlaywrightConfig;
  };
  const aliasRunsDefault = Object.entries(rootScripts).some(([key, value]) => {
    const alias = playwrightAlias(key, value);
    return alias && runsDefaultBrowser(alias.args);
  });
  let pendingBrowser: PlannedTarget | undefined;
  const skippedBrowserTargets: PlannedTarget[] = [];
  if (
    !hasPlanned('playwright', '.') &&
    (rootPlaywrightConfig ||
      (rootDeps.has('@playwright/test') &&
        !playwrightMembers.length &&
        (rootHasPlaywrightTests || rootHasPlaywrightE2e) &&
        (!planned.length || !hasExtraPlaywrightScript || rootHasPlaywrightE2e)))
  ) {
    const e2eScript = rootScripts['test:e2e'];
    const parsed = isRealTestScript(e2eScript) ? inspectScriptLink(e2eScript) : null;
    const useE2eScript =
      parsed?.kind === 'runner' &&
      parsed.runner === 'playwright' &&
      !parsed.conflict &&
      !restrictsBrowserSuite(parsed.args) &&
      (!rootPlaywrightConfig || !configArgFrom(parsed.args));
    const browser: PlannedTarget = useE2eScript
      ? {
          runner: 'playwright',
          scope: '.',
          scriptKey: 'test:e2e',
          args: parsed.args,
          wrapped: parsed.wrapped,
        }
      : {
          runner: 'playwright',
          scope: '.',
          ...(rootPlaywrightConfig ? { config: rootPlaywrightConfig } : {}),
        };
    const hasOtherUnitTests =
      planned.some((entry) => entry.runner !== 'playwright') ||
      [...memberOwnScripts.values()].some((targets) =>
        targets.some((target) => target.runner !== 'playwright'),
      );
    if (hasOtherUnitTests) {
      if (useE2eScript) {
        skippedBrowserTargets.push(browser);
        skippedRootScripts.add('test:e2e');
      } else if (aliasRunsDefault && !rootHasPlaywrightE2e) {
        pendingBrowser = browser;
      } else if (!hasExtraPlaywrightScript) {
        skippedBrowserTargets.push(browser);
      }
    } else if (aliasRunsDefault && !rootHasPlaywrightE2e) {
      pendingBrowser = browser;
    } else {
      planned.push(browser);
    }
  }
  const rootPlaywrightCfgArg =
    singleRoot?.runner === 'playwright' ? configArgFrom(singleRoot.args ?? []) : null;
  const skippedMemberPlaywright = new Set<string>();
  const hasOtherUnitTestsForMembers =
    planned.some((entry) => entry.runner !== 'playwright') ||
    [...memberOwnScripts.values()].some((targets) =>
      targets.some((target) => target.runner !== 'playwright'),
    );
  const hasOtherTests =
    planned.length > 0 ||
    [...memberOwnScripts.values()].some((targets) =>
      targets.some((target) => target.runner !== 'playwright'),
    );
  for (const member of playwrightMembers) {
    if (
      (member.playwrightConfig &&
        rootPlaywrightCfgArg === `${member.folder}/${member.playwrightConfig}`) ||
      hasPlanned('playwright', member.folder)
    ) {
      continue;
    }
    const ownPlaywright = memberOwnScripts
      .get(member.folder)
      ?.find((target) => target.runner === 'playwright');
    if (ownPlaywright) {
      if (hasOtherUnitTestsForMembers) {
        skippedBrowserTargets.push(ownPlaywright);
        skippedMemberPlaywright.add(member.folder);
      } else {
        planned.push(ownPlaywright);
      }
      continue;
    }
    if (hasOtherTests) {
      const separate = separatePlaywrightScript(member, rootScripts);
      if (separate) {
        const sepScript =
          separate.file === 'package.json'
            ? rootScripts[separate.key]
            : scriptsOf(member.manifest)[separate.key];
        const sepParsed = isRealTestScript(sepScript) ? inspectScriptLink(sepScript) : null;
        const useSepScript =
          sepParsed?.kind === 'runner' && sepParsed.runner === 'playwright' && !sepParsed.conflict;
        if (hasOtherUnitTestsForMembers && useSepScript) {
          skippedBrowserTargets.push({
            runner: 'playwright',
            scope: separate.file === 'package.json' ? '.' : member.folder,
            scriptKey: separate.key,
            args: sepParsed.args,
            wrapped: sepParsed.wrapped,
          });
        } else {
          notRun.push({
            folder: member.folder,
            file: separate.file,
            reason: `runs Playwright in its separate "${separate.key}" script, not in "test"`,
          });
        }
        skippedMemberPlaywright.add(member.folder);
        if (separate.file === 'package.json') skippedRootScripts.add(separate.key);
      } else if (excludedMembers.has(member.folder)) {
        const add = folderExample(
          detectNestedRunner(paths, member.folder, member.manifest),
          member.folder,
        );
        notRun.push({
          folder: member.folder,
          file: manifestPath(member.folder),
          reason: `is a workspace member not selected by the root "test" script; to include it, pass ${add}`,
        });
        skippedMemberPlaywright.add(member.folder);
      } else if (member.playwrightConfig) {
        if (hasOtherUnitTestsForMembers) {
          skippedBrowserTargets.push({
            runner: 'playwright',
            scope: member.folder,
            config: member.playwrightConfig,
          });
        } else {
          notRun.push({
            folder: member.folder,
            file: `${member.folder}/${member.playwrightConfig}`,
            reason: 'is not reached by the project test script',
          });
        }
        skippedMemberPlaywright.add(member.folder);
      }
      continue;
    }
    if (member.playwrightConfig) {
      planned.push({
        runner: 'playwright',
        scope: member.folder,
        config: member.playwrightConfig,
      });
    } else if (!rootExpanded) {
      return refuse(
        `Found @playwright/test in "${member.folder}" without a playwright.config file.`,
      );
    }
  }
  const rootSelectedVitestProjects = new Set(
    planned
      .filter((entry) => entry.scope === '.' && entry.runner === 'vitest')
      .flatMap((entry) => vitestProjectArgs(entry.args ?? [])),
  );
  for (const [folder, targets] of memberOwnScripts) {
    for (const target of targets) {
      const rootHopProjects = target.fromWorkspaceRoot ? vitestProjectArgs(target.args ?? []) : [];
      const coveredByRootHop =
        Boolean(target.fromWorkspaceRoot) &&
        target.runner === 'vitest' &&
        rootHopProjects.length > 0 &&
        ((allCoveredBy.has('vitest') && rootVitestCovers) ||
          rootHopProjects.every((project) => rootSelectedVitestProjects.has(project)));
      const alreadyCovered =
        coveredByRootHop ||
        (allCoveredBy.has(target.runner) &&
          !(target.runner === 'vitest' && rootVitestConfig && !rootVitestCovers) &&
          !target.wrapped &&
          !target.args?.length);
      if (!hasPlanned(target.runner, folder) && !alreadyCovered) planned.push(target);
    }
  }

  const rootNodeTargets = planned.filter(
    (target) => target.runner === 'node' && target.scope === '.',
  );
  const rootNodePositionals: string[] = [];
  for (const target of rootNodeTargets) {
    const positionals = nodePositionalArgs(target.args ?? []);
    if (positionals.length === 0) allCoveredBy.add('node');
    else rootNodePositionals.push(...positionals);
  }

  const coveredMembers = new Set(
    planned.filter((target) => target.scope !== '.').map((target) => target.scope),
  );
  const executedRootMembers = new Set<string>();
  for (const folder of jestProjects) {
    coveredMembers.add(folder);
    executedRootMembers.add(folder);
  }
  if (rootPlaywrightCfgArg) {
    for (const member of playwrightMembers) {
      if (
        member.playwrightConfig &&
        rootPlaywrightCfgArg === `${member.folder}/${member.playwrightConfig}`
      ) {
        coveredMembers.add(member.folder);
        executedRootMembers.add(member.folder);
      }
    }
  }
  for (const folder of skippedMemberPlaywright) coveredMembers.add(folder);
  for (const folder of excludedMembers) {
    if (coveredMembers.has(folder)) continue;
    const member = memberMap.get(folder)!;
    const hasTests =
      memberJsTestFiles(paths, folder).length > 0 ||
      isRealTestScript(scriptsOf(member.manifest)['test']) ||
      Boolean(member.jestConfig || member.vitestConfig || member.playwrightConfig);
    if (hasTests) {
      const add = folderExample(detectNestedRunner(paths, folder, member.manifest), folder);
      notRun.push({
        folder,
        file: manifestPath(folder),
        reason: `is a workspace member not selected by the root "test" script; to include it, pass ${add}`,
      });
    }
    coveredMembers.add(folder);
  }
  if (rootNodePositionals.length > 0 && !allCoveredBy.has('node')) {
    for (const member of memberFolders) {
      const testFiles = memberJsTestFiles(paths, member);
      if (testFiles.some((file) => rootNodePositionals.some((arg) => nodeArgReaches(arg, file)))) {
        executedRootMembers.add(member);
      }
      if (coveredMembers.has(member)) continue;
      if (
        testFiles.length > 0 &&
        testFiles.every((file) => rootNodePositionals.some((arg) => nodeArgReaches(arg, file)))
      ) {
        coveredMembers.add(member);
      }
    }
  }
  const rootVitestArgs = planned
    .filter((target) => target.runner === 'vitest' && target.scope === '.')
    .flatMap((target) => (target.args ?? []).filter((arg) => !arg.startsWith('-')));
  if (rootVitestArgs.length > 0 && !allCoveredBy.has('vitest')) {
    for (const member of memberFolders) {
      const base = posix.basename(member);
      if (
        rootVitestArgs.some(
          (arg) =>
            arg === member ||
            arg === base ||
            arg.startsWith(`${member}/`) ||
            nodeArgReaches(arg, member),
        )
      ) {
        executedRootMembers.add(member);
        coveredMembers.add(member);
      }
    }
  }

  let skippedMemberFiles = 0;
  if (skippedMembers.length > 0) {
    if (planned.length === 0) return skippedMembers[0]!.refusal;
    skippedMemberFiles = skippedMembers.reduce((sum, entry) => sum + entry.testFiles, 0);
    const coveredMainFiles = Math.max(0, mainTestFiles - skippedMemberFiles);
    if (coveredMainFiles === 0 || skippedMemberFiles > coveredMainFiles) {
      const largest = [...skippedMembers].sort(
        (one, two) =>
          two.testFiles - one.testFiles || (one.member.folder < two.member.folder ? -1 : 1),
      )[0]!;
      return largest.refusal;
    }
    for (const entry of skippedMembers) {
      coveredMembers.add(entry.member.folder);
      notRun.push({
        folder: entry.member.folder,
        file: manifestPath(entry.member.folder),
        reason: `has a test script that Temrax does not run automatically; to include it, pass ${folderExample('generic', entry.member.folder)}`,
      });
    }
  }
  const skippedPlaywrightFiles = [...skippedMemberPlaywright].reduce(
    (sum, folder) => sum + memberJsTestFiles(paths, folder).length,
    0,
  );
  const effectiveMainTestFiles = Math.max(
    0,
    mainTestFiles - skippedMemberFiles - skippedPlaywrightFiles,
  );

  let addedExtra = false;
  if (planned.length > 0 || !isRealTestScript(rawTestScript)) {
    const extraResult = scanExtraScripts(
      ctx,
      planned,
      skippedBrowserTargets,
      allCoveredBy,
      paths,
      read,
      root,
      memberMap,
      rootPlaywrightConfig,
      skippedMemberPlaywright,
      skippedRootScripts,
      rootVitestInfo.hasBrowserProject,
      excludedMembers,
      rootTargets.length > 0,
      memberOwnScripts,
      nestedDirs,
      notRun,
    );
    if (typeof extraResult === 'string') return extraResult;
    addedExtra = extraResult;
    if (addedExtra) {
      for (const target of planned) {
        if (target.scope !== '.') coveredMembers.add(target.scope);
      }
    }
  }
  // A declared alias may be skipped, for example when it has a lifecycle hook.
  // Only a scheduled equivalent can take the place of the default browser run.
  if (
    pendingBrowser &&
    ![...planned, ...skippedBrowserTargets].some(
      (target) =>
        target.runner === 'playwright' &&
        target.scope === '.' &&
        runsDefaultBrowser(target.args ?? []),
    )
  )
    planned.push(pendingBrowser);
  if (
    vitestBrowserSkipped &&
    rootVitestConfig &&
    rootVitestInfo.omittedProjects.length > 0 &&
    !notRun.some((entry) => entry.folder === '.' && entry.file === rootVitestConfig)
  ) {
    const names = ` (${rootVitestInfo.omittedProjects.join(', ')})`;
    notRun.push({
      folder: '.',
      file: rootVitestConfig,
      reason: `runs separate browser or end-to-end Vitest projects${names}, not in unit tests`,
    });
  }
  for (let i = 0; i < planned.length; i += 1) {
    const target = planned[i]!;
    if (target.runner === 'vitest' && vitestProjectArgs(target.args ?? []).length === 0) {
      const explicitConfig = configArgFrom(target.args ?? []);
      const cfgPath = explicitConfig
        ? target.scope === '.'
          ? explicitConfig
          : `${target.scope}/${explicitConfig}`
        : target.scope === '.'
          ? rootVitestConfig
          : memberMap.get(target.scope)?.vitestConfig
            ? `${target.scope}/${memberMap.get(target.scope)!.vitestConfig}`
            : undefined;
      if (target.scope !== '.' && cfgPath) {
        const memberText = read(cfgPath);
        const memberInfo = vitestProjectInfo(memberText);
        if (
          memberInfo.hasBrowserProject &&
          memberInfo.complete &&
          memberInfo.unitProjects.length > 0
        ) {
          const projectArgs = memberInfo.unitProjects.flatMap((name) => ['--project', name]);
          planned[i] = {
            ...target,
            args: [...(target.args ?? []), ...projectArgs],
            passthrough: [...(target.passthrough ?? []), ...projectArgs],
          };
          if (
            memberInfo.omittedProjects.length > 0 &&
            !notRun.some((entry) => entry.folder === target.scope && entry.file === cfgPath)
          ) {
            notRun.push({
              folder: target.scope,
              file: cfgPath,
              reason: `runs separate browser or end-to-end Vitest projects (${memberInfo.omittedProjects.join(', ')}), not in unit tests`,
            });
          }
          continue;
        }
      }
      const browserConfig =
        target.scope === '.'
          ? cfgPath && vitestHasTopLevelBrowser(read(cfgPath), target.args ?? [])
            ? cfgPath
            : rootVitestConfig
              ? vitestNestedBrowserConfig(
                  paths,
                  read,
                  rootVitestConfig,
                  rootVitestCovers
                    ? vitestMembers.flatMap((m) =>
                        m.vitestConfig ? [`${m.folder}/${m.vitestConfig}`] : [],
                      )
                    : [],
                )
              : null
          : cfgPath && vitestHasBrowserConfig(read(cfgPath), target.args ?? [])
            ? cfgPath
            : null;
      if (browserConfig) {
        return (
          `Vitest configuration "${browserConfig}" enables browser tests, which need a browser that Temrax does not install. ` +
          'Name the unit test command with --project, for example --test-command "npx --no-install vitest run --project <name> --reporter=junit --outputFile={reports}/vitest.xml" --test-reports "{reports}/vitest.xml". ' +
          'If all tests run in a browser and the browser is installed on this machine, omit --project, keep any --mode or --config flags from your test script, and add --test-environment PLAYWRIGHT_BROWSERS_PATH.'
        );
      }
    }
    if (target.runner !== 'mocha') continue;
    const manifest = target.scope === '.' ? root : (memberMap.get(target.scope)?.manifest ?? null);
    const problem = mochaConfigProblem(
      read,
      paths,
      target.scope,
      manifest,
      configArgFrom(target.args ?? []),
    );
    if (problem) return problem;
  }

  // Refuse Mocha, Node, or Jest targets pointing at untracked compiled output (`out/`, `lib/`,
  // `dist/`, or `tsconfig.json` `outDir`) when no `pre<script>` or inline build step runs first.
  const builtScopes = new Set<string>();
  for (const target of planned) {
    if (targetBuildsScope(target, paths, read, root, memberMap)) {
      builtScopes.add(target.scope);
      continue;
    }
    const unbuilt = findUnbuiltCompiledTarget(
      target,
      pm,
      paths,
      read,
      root,
      memberMap,
      target.runner === 'node' ? nodePositionalArgs(target.args ?? []) : [],
      builtScopes,
    );
    if (!unbuilt) continue;
    const scriptLabel = unbuilt.scriptKey ?? 'test';
    const preHookLabel = `pre${scriptLabel}`;
    const emittedTarget = emitTarget(
      target,
      pm,
      pnpmConfigArgs,
      target.scope === '.' ? undefined : memberMap.get(target.scope),
      rootDeps,
      has('pnpm-workspace.yaml'),
      new Set(),
      false,
      0,
    );
    const printed = typeof emittedTarget === 'string' ? null : printedTestOptions(emittedTarget);
    const testCmdAdvice = !printed
      ? 'name its command and reports'
      : 'value' in printed
        ? `specify the command and reports for ${JSON.stringify(printed.value)} in the project settings`
        : `pass ${printed.options}`;
    if (unbuilt.nonEmitting) {
      const ne = unbuilt.nonEmitting;
      if (ne.configPath) {
        const overrideFlag =
          ne.setting === 'noEmit and emitDeclarationOnly'
            ? '--noEmit false --emitDeclarationOnly false'
            : ne.setting === 'noEmit'
              ? '--noEmit false'
              : '--emitDeclarationOnly false';
        return (
          `Tests in "${manifestPath(unbuilt.scope)}" run compiled files in "${unbuilt.compiledDir}" ("${unbuilt.pattern}"), ` +
          `which are not tracked in Git. The TypeScript compiler step in "${ne.hookScript}" emits no JavaScript because "${ne.setting}" is enabled in "${ne.configPath}", so a fresh checkout fails before running tests. ` +
          `Enable JavaScript output (disable "${ne.setting}" in "${ne.configPath}", pass "${overrideFlag}", or use a build tsconfig) and run "temrax init" again, ` +
          `or wrap a JavaScript-emitting build command and the test command in a script and ${testCmdAdvice}.`
        );
      }
      const cliFlags =
        ne.setting === 'noEmit and emitDeclarationOnly'
          ? '--noEmit" and "--emitDeclarationOnly'
          : `--${ne.setting}`;
      return (
        `Tests in "${manifestPath(unbuilt.scope)}" run compiled files in "${unbuilt.compiledDir}" ("${unbuilt.pattern}"), ` +
        `which are not tracked in Git. The TypeScript compiler step in "${ne.hookScript}" emits no JavaScript because "${cliFlags}" is passed on the command line, so a fresh checkout fails before running tests. ` +
        `Remove "${cliFlags}" so TypeScript emits JavaScript and run "temrax init" again, ` +
        `or wrap a JavaScript-emitting build command and the test command in a script and ${testCmdAdvice}.`
      );
    }
    return (
      `Tests in "${manifestPath(unbuilt.scope)}" run compiled files in "${unbuilt.compiledDir}" ("${unbuilt.pattern}"), ` +
      `which are not tracked in Git and have no build step in "${scriptLabel}" or "${preHookLabel}", so a fresh checkout fails before running tests. ` +
      `Run "${unbuilt.buildCommand}" in "${preHookLabel}" (or before the runner in "${scriptLabel}") and run "temrax init" again, ` +
      `or wrap "${unbuilt.buildCommand}" and the test command in a script and ${testCmdAdvice}.`
    );
  }

  // A browser suite beside unit tests is never configured automatically; move any remaining
  // Playwright target to skippedBrowserTargets so it appears under notRun with the finished way.
  if (planned.some((target) => target.runner !== 'playwright')) {
    for (let i = planned.length - 1; i >= 0; i -= 1) {
      if (planned[i]!.runner === 'playwright') {
        const [removed] = planned.splice(i, 1);
        skippedBrowserTargets.unshift(removed!);
      }
    }
  }
  for (const pw of skippedBrowserTargets) {
    if (pw.scope === '.' && pw.scriptKey) skippedRootScripts.add(pw.scriptKey);
    if (pw.scope !== '.') skippedMemberPlaywright.add(pw.scope);
  }

  // Solo Playwright targets whose config declares a baseURL without an effective webServer
  // (or references an unbuilt local webServer executable / localhost spec URLs) cannot run
  // without an external server started outside Temrax; move them to notRun.
  let droppedPlaywrightNoServer = false;
  for (let i = planned.length - 1; i >= 0; i -= 1) {
    const target = planned[i]!;
    if (target.runner !== 'playwright') continue;
    const kind = playwrightMissingServerKind(target, rootPlaywrightConfig, memberMap, paths, read);
    if (
      kind !== 'remote' &&
      kind !== 'local-base-url' &&
      kind !== 'unbuilt-server' &&
      kind !== 'proxy-backend'
    ) {
      continue;
    }
    const cfg = playwrightConfigFileOf(target, rootPlaywrightConfig, memberMap);
    planned.splice(i, 1);
    droppedPlaywrightNoServer = true;
    notRun.push({
      folder: target.scope,
      file: cfg ?? manifestPath(target.scope),
      reason:
        kind === 'remote'
          ? 'configures Playwright against a remote URL without a webServer'
          : kind === 'unbuilt-server'
            ? 'configures Playwright webServer with an unbuilt local executable, so Temrax does not run it automatically'
            : kind === 'proxy-backend'
              ? 'configures Playwright webServer behind a Vite proxy to an external local backend, so Temrax does not start that backend'
              : 'configures Playwright with a baseURL but no webServer, so Temrax does not start an external server',
    });
  }

  const hasUnitTests = planned.some((target) => target.runner !== 'playwright');
  const declaredUnsupported = UNSUPPORTED_RUNNERS.filter((name) => allDeps.has(name));
  if (declaredUnsupported.length > 0) {
    if (
      !planned.length ||
      (!hasUnitTests && declaredUnsupported.some((name) => E2E_UNSUPPORTED.has(name)))
    ) {
      return refuse(`Temrax has no preset for ${declaredUnsupported[0]!} yet.`);
    }
    const scopes: readonly [string, ReadonlySet<string>][] = [
      ['.', rootDeps],
      ...members.map((member) => [member.folder, member.deps] as [string, ReadonlySet<string>]),
    ];
    for (const runner of declaredUnsupported) {
      for (const [scope, deps] of scopes) {
        if (!deps.has(runner)) continue;
        const alreadyNamed = notRun.some(
          (entry) => entry.folder === scope && entry.reason.includes(runner),
        );
        if (alreadyNamed) continue;
        const cfg = runner === 'cypress' ? findConfigFile(paths, scope, CYPRESS_CONFIG) : undefined;
        const file = cfg ? (scope === '.' ? cfg : `${scope}/${cfg}`) : manifestPath(scope);
        notRun.push({
          folder: scope,
          file,
          reason: E2E_UNSUPPORTED.has(runner)
            ? `declares ${runner} for separate browser tests, which Temrax does not run`
            : `declares ${runner}, which Temrax has no preset for yet`,
        });
      }
    }
  }
  function hasDockerTestDependency(deps: ReadonlySet<string> | undefined): boolean {
    if (!deps) return false;
    if (deps.has('testcontainers')) return true;
    for (const dep of deps) {
      if (dep.startsWith('@testcontainers/')) return true;
    }
    return false;
  }

  const result: PresetCommand[] = [];
  const notes = new Set<string>();
  const environment: string[] = [];
  const usedNames = new Set<string>();
  const seenKeys = new Set<string>();
  let needsDockerHost = false;
  const singleLegacy =
    planned.length === 1 &&
    planned[0]!.scope === '.' &&
    (planned[0]!.runner === 'node' || planned[0]!.runner === 'vitest');
  const totalPlaywright = planned.filter((target) => target.runner === 'playwright').length;
  const hasPnpmWorkspace = has('pnpm-workspace.yaml');
  for (const target of planned) {
    const dedupKey = `${target.runner}\0${target.scope}\0${target.scriptKey ?? ''}\0${(target.args ?? []).join('\0')}`;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);
    const command = emitTarget(
      target,
      pm,
      pnpmConfigArgs,
      target.scope === '.' ? undefined : memberMap.get(target.scope),
      rootDeps,
      hasPnpmWorkspace,
      usedNames,
      singleLegacy,
      totalPlaywright,
    );
    if (typeof command === 'string') return command;
    result.push(command);
    if (members.length && project.ignored) {
      const selected = new Set([target.scope]);
      if (target.scope === '.') {
        for (const folder of memberFolders) {
          if (
            !excludedMembers.has(folder) &&
            (executedRootMembers.has(folder) || allCoveredBy.has(target.runner))
          )
            selected.add(folder);
        }
      }
      for (const note of workspaceBuildNotes({
        project,
        root,
        memberMap,
        selected,
        pm,
        target,
        command,
        cwdPrefix,
      }))
        notes.add(note);
    }
    if (command.reports === 'stdout' && !environment.includes('PLAYWRIGHT_BROWSERS_PATH')) {
      environment.push('PLAYWRIGHT_BROWSERS_PATH');
    }
    if (!needsDockerHost) {
      if (hasDockerTestDependency(rootDeps)) {
        needsDockerHost = true;
      } else if (target.scope !== '.') {
        needsDockerHost = hasDockerTestDependency(memberMap.get(target.scope)?.deps);
      } else {
        for (const member of members) {
          if (excludedMembers.has(member.folder)) continue;
          if (
            (allCoveredBy.has(target.runner) || executedRootMembers.has(member.folder)) &&
            hasDockerTestDependency(member.deps)
          ) {
            needsDockerHost = true;
            break;
          }
        }
      }
    }
  }
  if (needsDockerHost && !environment.includes('DOCKER_HOST')) {
    environment.push('DOCKER_HOST');
  }

  if (skippedBrowserTargets.length > 0 && result.length > 0) {
    const seenSkippedBrowser = new Set<string>();
    const pwUsedNames = new Set(usedNames);
    for (const pw of skippedBrowserTargets) {
      const key = `${pw.scope}\0${pw.scriptKey ?? ''}\0${pw.config ?? ''}\0${(pw.args ?? []).join('\0')}`;
      if (seenSkippedBrowser.has(key)) continue;
      seenSkippedBrowser.add(key);
      const pwCmd = emitTarget(
        pw,
        pm,
        pnpmConfigArgs,
        pw.scope === '.' ? undefined : memberMap.get(pw.scope),
        rootDeps,
        hasPnpmWorkspace,
        pwUsedNames,
        false,
        1,
      );
      const pwConfigFile = playwrightConfigFileOf(pw, rootPlaywrightConfig, memberMap);
      const file = pw.scriptKey ? manifestPath(pw.scope) : (pwConfigFile ?? manifestPath(pw.scope));
      const reason = browserSuiteNotRunReason(pw, pwCmd, cwdPrefix, pwUsedNames);
      notRun.push({ folder: pw.scope, file, reason });
    }
  }

  if (planned.length > 0) {
    accountForTests(
      ctx,
      planned,
      allCoveredBy,
      paths,
      read,
      root,
      members,
      memberMap,
      excludedMembers,
      skippedMemberPlaywright,
      skippedRootScripts,
      rootTargets.length > 0,
      memberOwnScripts,
      jestProjects.length > 0,
      rootVitestConfig,
      rootVitestInfo,
      nestedDirs,
      notRun,
    );
  }

  if (result.length > MAX_COMMANDS) {
    return refuse(
      `Found ${result.length} JavaScript test commands, and Temrax runs at most ${MAX_COMMANDS}.`,
    );
  }
  const nested = rawNested.filter((entry) => !coveredNested.has(entry.folder));
  if (!result.length) {
    if (droppedPlaywrightNoServer) {
      return { commands: [], environment: [], keepAdapter: false, notRun };
    }
    if (!isRealTestScript(rawTestScript)) {
      if (depth === 0 && nested.length > 0) {
        return planNestedSubprojects(
          project,
          nested,
          mainTestFiles,
          nestedDirs,
          memberFolders,
          notRun,
          cwdPrefix,
        );
      }
      const testFile = findMainJsTestFile(paths, nestedDirs, memberFolders);
      if (testFile) {
        return refuse(
          `Found JavaScript or TypeScript tests (${testFile}), but no recognized test runner or script in package.json.`,
        );
      }
      // Point 1(c): never claim `withoutTests` while any test-like script exists in root or members.
      const unrunScopes: readonly [string, Manifest | null][] = [
        ['.', root],
        ...members.map((member) => [member.folder, member.manifest] as [string, Manifest]),
      ];
      for (const [scope, manifest] of unrunScopes) {
        const scripts = scriptsOf(manifest);
        for (const key of Object.keys(scripts).sort()) {
          const value = scripts[key];
          if (!isRealTestScript(value) || !isTestLikeScript(key, value)) continue;
          const links = splitAndChain(value);
          if (
            links &&
            !scriptMentionsTestCommand(value) &&
            links.every((part) => isPureCheckLink(part, key, scripts, 0))
          ) {
            continue;
          }
          return refuse(
            `Found test script "${key}" in ${manifestPath(scope)} that Temrax does not run.`,
          );
        }
      }
      const nodeFile = sources.find((path) => !IGNORED_DIR.test(path) && isNodeTestFile(path));
      if (nodeFile) {
        notRun.push({
          folder: '.',
          file: nodeFile,
          reason: 'matches Node’s test pattern, so add a test script to package.json',
        });
      }
      const hasProjectContent = root !== null && Object.keys(root).length > 0;
      return {
        commands: [],
        environment: [],
        ...(hasProjectContent && !nodeFile ? { withoutTests: ['.'] } : {}),
        keepAdapter:
          (pm === 'npm' || pm === 'pnpm') &&
          ignoredLockfiles.length === 0 &&
          githubNotRun.length === 0 &&
          memberFolders.length === 0 &&
          !has('pnpm-workspace.yaml') &&
          !root?.['workspaces'],
        ...(notRun.length ? { notRun } : {}),
      };
    }
    if (isOwnLauncherCommand(rawTestScript, 'test', rootScripts)) return OWN_LAUNCHER_REFUSAL;
    if (KNOWN_DEV_RUNNERS.some(([pkg]) => rootDeps.has(pkg))) {
      return refuse('Its package.json test script does not match the detected test runner.');
    }
    return refuse('Temrax does not know the test script of its package.json.');
  }
  if (isRealTestScript(rawTestScript) && rootResult === null) {
    if (isOwnLauncherCommand(rawTestScript, 'test', rootScripts)) return OWN_LAUNCHER_REFUSAL;
    return refuse('Its package.json test script does not match the detected test runner.');
  }
  if (memberFolders.length > 0 && !allCoveredBy.size && !rootSelectsScope) {
    for (const member of memberFolders) {
      if (coveredMembers.has(member)) continue;
      const testFiles = memberJsTestFiles(paths, member);
      const uncovered =
        rootNodePositionals.length > 0
          ? testFiles.find((file) => !rootNodePositionals.some((arg) => nodeArgReaches(arg, file)))
          : testFiles[0];
      if (uncovered) {
        return refuse(
          `Found test files in workspace member "${member}" (${uncovered}), but no test script or runner configuration covers it.`,
        );
      }
    }
  }
  if (memberOnlyJest && !allCoveredBy.size && planned.every((target) => target.runner === 'jest')) {
    const rootTestFile = sources.find(
      (entry) =>
        !hasAncestor(entry, otherFolders) && !IGNORED_DIR.test(entry) && JS_TEST_FILE.test(entry),
    );
    if (rootTestFile) {
      return refuse(
        `Found root test file "${rootTestFile}" outside the Jest workspace members (${jestMembers.map((m) => m.folder).join(', ')}).`,
      );
    }
  }

  if (nested.length > 0) {
    const nestedTestFiles = nested.reduce((sum, entry) => sum + entry.testFiles, 0);
    if (nestedTestFiles > effectiveMainTestFiles) {
      const largest = [...nested].sort(
        (one, two) => two.testFiles - one.testFiles || (one.folder < two.folder ? -1 : 1),
      )[0]!;
      return withoutPart(largest.refusal, nested.length + (effectiveMainTestFiles > 0 ? 1 : 0));
    }
    for (const entry of nested) {
      notRun.push({ folder: entry.folder, file: entry.file, reason: entry.reason });
    }
  }

  const rootPlaywrightConfigs = paths.filter(
    (entry) => !entry.includes('/') && PLAYWRIGHT_CONFIG.test(entry),
  );
  const rootPlaywrightStatic =
    rootPlaywrightConfigs.length <= 1 &&
    (rootPlaywrightConfigs.length === 0 ||
      isStaticPlaywrightConfig(read(rootPlaywrightConfigs[0]!)));
  const NODE_PRELOAD_FLAG = /^-(?:r|-require|-import|-loader|-experimental-loader)(?:=|$)/u;
  const hasRootNodePlaywrightConflict =
    planned.some((target) => target.runner === 'node') && rootPlaywrightConfigs.length > 0;
  const fitsLegacy =
    !rootExpanded &&
    !addedExtra &&
    skippedBrowserTargets.length === 0 &&
    !hasRootNodePlaywrightConflict &&
    !has('pnpm-workspace.yaml') &&
    !(memberFolders.length > 0 && planned.some((target) => target.runner !== 'node')) &&
    ignoredLockfiles.length === 0 &&
    githubNotRun.length === 0 &&
    planned.every(
      (target) =>
        target.scope === '.' &&
        (target.scriptKey === undefined || target.scriptKey === 'test') &&
        /^(?:node|playwright)$/u.test(target.runner) &&
        !target.wrapped &&
        (target.runner === 'node'
          ? target.scriptKey === 'test'
            ? readNodeTestScript(rawTestScript).outcome === 'read' ||
              (target.args ?? []).some((arg) => NODE_PRELOAD_FLAG.test(arg))
            : !target.args?.length
          : !target.args?.length && !target.addRun && rootPlaywrightStatic),
    );
  return {
    commands: result,
    environment,
    ...(notes.size ? { notes: [...notes] } : {}),
    keepAdapter:
      !notes.size &&
      (pm === 'npm' || pm === 'pnpm') &&
      !disablePnpmVersionManage &&
      fitsLegacy &&
      !needsDockerHost,
    ...(notRun.length ? { notRun } : {}),
  };
}

const PLAYWRIGHT_RUNTIME_REQUIRE = /\brequire\s*\(\s*['"]@playwright\/test['"]\s*\)/u;

function hasPlaywrightRuntimeImport(source: string): boolean {
  const clean = stripJsComments(source);
  if (PLAYWRIGHT_RUNTIME_REQUIRE.test(clean)) return true;
  for (const match of clean.matchAll(
    /(?:^|[;\r\n])\s*import\s+((?:(?!\bimport\b|\bfrom\b)[^;])*?)\s+from\s+['"]@playwright\/test['"]/gu,
  )) {
    const clause = match[1]!.trim();
    if (!clause || /^type\b/u.test(clause)) continue;
    if (clause.startsWith('{') && clause.endsWith('}')) {
      const specs = clause
        .slice(1, -1)
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean);
      if (specs.some((spec) => !/^type\s+/u.test(spec))) return true;
      continue;
    }
    return true;
  }
  return false;
}

function hasAncestor(entry: string, folders: ReadonlySet<string>): boolean {
  for (let end = entry.lastIndexOf('/'); end > 0; end = entry.lastIndexOf('/', end - 1)) {
    if (folders.has(entry.slice(0, end))) return true;
  }
  return false;
}

const TEST_LIKE_SCRIPT_NAME =
  /(?:^|[^a-zA-Z])(?:tests?|specs?|e2e|integration|cypress|playwright)(?:$|[^a-zA-Z])|^(?:tests?|specs?|e2e|integration|cypress|playwright)(?=[A-Z])|(?:Tests?|Specs?|E2e|Integration|Cypress|Playwright)(?:$|[^a-z])/u;

const TEST_RUNNER_ANYWHERE =
  /\b(?:jest|vitest|playwright|mocha|cypress|ava|karma|jasmine|tap|webdriverio|wdio|nightwatch|testcafe|codeceptjs|cucumber-js|uvu|tape|qunit|web-test-runner|react-scripts\s+test|ng\s+test|hardhat\s+test|detox\s+test|tsx\s+--test|ts-node\s+--test|node\s+--test|bun\s+test|vp\s+test)\b|(?:^|\s)(?:test|e2e)(?:\s|$)/iu;

const PLAYWRIGHT_INSTALL_ONLY =
  /^\s*(?:(?:npx|pnpm|yarn|bunx)\s+(?:(?:--no-install|exec|-s|--silent)\s+)*)?playwright\s+install\b/u;

const KNOWN_DEV_RUNNERS: readonly (readonly [string, TestRunner])[] = [
  ['jest', 'jest'],
  ['vitest', 'vitest'],
  ['mocha', 'mocha'],
  ['@playwright/test', 'playwright'],
];

function scriptMentionsTestCommand(value: string): boolean {
  if (PLAYWRIGHT_INSTALL_ONLY.test(value)) return false;
  if (RUNNER_MENTION.test(value) || TEST_RUNNER_ANYWHERE.test(value)) return true;
  const links = splitAndChain(value);
  if (!links) return false;
  return links.some((raw) => {
    const unwrapped = stripCoverageWrapper(raw) ?? raw;
    const parsed = inspectScriptLink(unwrapped);
    return parsed.kind === 'runner' || parsed.kind === 'unsupported';
  });
}

const NON_TEST_UTILITY_SCRIPT_KEY =
  /^(?:(?:pre|post)?(?:install|build|compile|bundle|dist|clean|format|lint|style|typecheck|check|prepare|release|publish|start|dev|serve|preview|watch|storybook|update|upgrade|set-version|trigger|shellcheck|generate|codegen|featureflags|migrate|seed|docs?))(?:[:_-]|$)/iu;

const LAUNCHER_RUNNER_INVOCATION =
  /(?:^|[;&|]\s*|\b(?:yarn|npm\s+run|pnpm(?:\s+exec)?|npx|bunx|exec)\s+)(?:jest|vitest|playwright\s+test|mocha|cypress\s+run|ava|karma|jasmine|tap|node\s+[^\n]*--test|bun\s+test|vp\s+test)\b/mu;

function resolveLocalLauncherFile(
  value: string,
  scope: string,
  paths: readonly string[],
): string | null {
  const words = commandWords(value);
  if (!words || words.length === 0) return null;
  let candidate: string | null = null;
  const first = words[0]!;
  if (/^(?:\.\/|scripts\/|bin\/|tools\/)/u.test(first)) {
    candidate = first;
  } else if (
    (first === 'sh' ||
      first === 'bash' ||
      first === 'node' ||
      first === 'tsx' ||
      first === 'ts-node' ||
      first === 'bun') &&
    words[1] &&
    !words[1].startsWith('-')
  ) {
    candidate = words[1];
  }
  if (!candidate) return null;
  const normalized = posix.normalize(
    scope === '.' ? candidate.replace(/^\.\//u, '') : `${scope}/${candidate.replace(/^\.\//u, '')}`,
  );
  if (normalized.startsWith('..') || normalized.startsWith('/')) return null;
  if (/^\.env(?:\.|$)/iu.test(posix.basename(normalized))) return null;
  return paths.includes(normalized) ? normalized : null;
}

function launcherRunsTestRunner(
  key: string,
  value: string,
  scope: string,
  paths: readonly string[],
  read: PresetProject['read'],
): boolean {
  if (NON_TEST_UTILITY_SCRIPT_KEY.test(key)) return false;
  const file = resolveLocalLauncherFile(value, scope, paths);
  if (!file) return false;
  const content = read(file);
  if (!content) return false;
  const stripped =
    file.endsWith('.sh') || file.endsWith('.bash')
      ? content.replace(/(?:^|\s)#[^\r\n]*/gu, '')
      : stripJsComments(content);
  return LAUNCHER_RUNNER_INVOCATION.test(stripped);
}

function isTestLikeScript(
  key: string,
  value: string,
  scope?: string,
  paths?: readonly string[],
  read?: PresetProject['read'],
): boolean {
  if (TEST_LIKE_SCRIPT_NAME.test(key) || scriptMentionsTestCommand(value)) return true;
  if (scope !== undefined && paths && read) {
    return launcherRunsTestRunner(key, value, scope, paths, read);
  }
  return false;
}

/**
 * Whether a script runs an interactive/watch/debugger mode of a known runner (never emitted as a
 * command, always named in `notRun`). Never mistakes Mocha's `-u`/`--ui` interface flag or an
 * unknown tool's `-u`/`--debug` flag for an interactive runner mode.
 */
function isInteractiveScript(
  value: string,
  key: string,
  scripts: Readonly<Record<string, string>>,
): boolean {
  const links = splitAndChain(value);
  if (!links) return false;
  return links.some((rawLink) => {
    const hop =
      followScriptHop(rawLink, key, scripts) ?? followWrappedScriptHop(rawLink, key, scripts);
    const effective = hop?.value ?? rawLink;
    const parsed = inspectScriptLink(effective);
    const effectiveWords = commandWords(effective);
    const isCypressOpen = Boolean(
      effectiveWords &&
      ((effectiveWords[0] === 'cypress' && effectiveWords[1] === 'open') ||
        (effectiveWords[1] === 'cypress' && effectiveWords[2] === 'open')),
    );
    if (isCypressOpen) return true;
    if (parsed.kind === 'runner') {
      if (parsed.conflict && DEV_FLAG.test(parsed.conflict)) return true;
      if (
        parsed.runner === 'vitest' &&
        parsed.addRun &&
        /(?:^|[:_-])watch(?:$|[:_-])/iu.test(key)
      ) {
        return true;
      }
      if (hop?.extra.length) {
        const extraConflict = hop.extra.find((arg) => {
          if (parsed.runner === 'mocha' && (arg === '-u' || arg === '--ui')) return false;
          return DEV_FLAG.test(arg);
        });
        if (extraConflict) return true;
      }
      return false;
    }
    return false;
  });
}

/**
 * End-of-preset audit: lists every test-like script, every project of a parsed Vitest config,
 * and every declared test runner in active manifests. Every test-like entry has only two answers:
 * run by a planned command (covering the same files) or named under `notRun`.
 */
function accountForTests(
  ctx: ScriptContext,
  planned: readonly PlannedTarget[],
  allCoveredBy: ReadonlySet<TestRunner>,
  paths: readonly string[],
  read: PresetProject['read'],
  root: Manifest | null,
  members: readonly WorkspaceMember[],
  memberMap: ReadonlyMap<string, WorkspaceMember>,
  excludedMembers: ReadonlySet<string>,
  skippedMemberPlaywright: ReadonlySet<string>,
  skippedRootScripts: ReadonlySet<string>,
  rootTestRan: boolean,
  memberOwnScripts: ReadonlyMap<string, PlannedTarget[]>,
  jestUsesProjects: boolean,
  rootVitestConfig: string | undefined,
  rootVitestInfo: ReturnType<typeof vitestProjectInfo>,
  nestedDirs: ReadonlySet<string>,
  notRun: NotRun[],
): void {
  const scopes: readonly [string, Manifest | null][] = [
    ['.', root],
    ...members
      .filter(
        (member) =>
          !excludedMembers.has(member.folder) ||
          !notRun.some((entry) => entry.folder === member.folder),
      )
      .map((member) => [member.folder, member.manifest] as [string, Manifest]),
  ];

  // 1. Account for every test-like script (by name or by runner/test command anywhere in body).
  for (const [scope, manifest] of scopes) {
    const scripts = scriptsOf(manifest);
    const scopeTestRan = scope === '.' ? rootTestRan : memberOwnScripts.has(scope);
    for (const key of Object.keys(scripts).sort()) {
      const value = scripts[key];
      if (!isRealTestScript(value)) continue;
      // npm/pnpm/yarn/bun lifecycle hooks run automatically with their target script.
      const hookTarget = /^(?:pre|post)(.+)$/u.exec(key)?.[1];
      if (
        hookTarget &&
        ((hookTarget === 'test' && scopeTestRan) ||
          planned.some((entry) => entry.scope === scope && entry.scriptKey === hookTarget))
      ) {
        continue;
      }
      if (!isTestLikeScript(key, value, scope, paths, read)) continue;

      if (key === 'test' && scopeTestRan) continue;
      if (planned.some((entry) => entry.scope === scope && entry.scriptKey === key)) continue;
      if (
        notRun.some(
          (entry) =>
            entry.folder === scope &&
            ((entry.reason.includes(`"${key}"`) &&
              !entry.reason.endsWith(`requires build steps in "${key}"`)) ||
              (key === 'test' &&
                entry.file === manifestPath(scope) &&
                entry.reason.includes('has a test script'))),
        )
      ) {
        continue;
      }
      if (scope === '.' && skippedRootScripts.has(key)) continue;
      if (
        scope !== '.' &&
        skippedMemberPlaywright.has(scope) &&
        SEPARATE_PLAYWRIGHT_KEYS.includes(key as (typeof SEPARATE_PLAYWRIGHT_KEYS)[number])
      ) {
        continue;
      }
      if (isInteractiveScript(value, key, scripts)) {
        notRun.push({
          folder: scope,
          file: manifestPath(scope),
          reason: `runs interactive or debug mode in its separate "${key}" script, not in automated tests`,
        });
        continue;
      }

      const links = splitAndChain(value);
      if (
        links &&
        !scriptMentionsTestCommand(value) &&
        links.every((part) => isPureCheckLink(part, key, scripts, 0))
      ) {
        notRun.push({
          folder: scope,
          file: manifestPath(scope),
          reason: `runs check tools in its separate "${key}" script, not in unit tests`,
        });
        continue;
      }

      const baseKey = /^(.+)[:_-]local$/u.exec(key)?.[1];
      if (
        baseKey &&
        planned.some(
          (entry) =>
            entry.scope === scope &&
            (entry.scriptKey === baseKey ||
              (baseKey === 'test:e2e' && entry.runner === 'playwright')),
        )
      ) {
        notRun.push({
          folder: scope,
          file: manifestPath(scope),
          reason: `has a separate local "${key}" script that Temrax does not run automatically`,
        });
        continue;
      }

      // Root task-runner script delegating solely to member scripts that are all already accounted for.
      if (scope === '.' && links && links.length === 1) {
        const parsed = inspectScriptLink(links[0]!);
        if (
          parsed.kind === 'task' &&
          !parsed.taskRunner.unsupportedFlag &&
          parsed.taskRunner.tasks.length > 0
        ) {
          const matchedMembers = members.filter((member) =>
            parsed.taskRunner.tasks.some((task) =>
              isRealTestScript(scriptsOf(member.manifest)[task]),
            ),
          );
          if (
            matchedMembers.length > 0 &&
            matchedMembers.every((member) =>
              parsed.taskRunner.tasks.every((task) => {
                if (!isRealTestScript(scriptsOf(member.manifest)[task])) return true;
                return (
                  excludedMembers.has(member.folder) ||
                  planned.some(
                    (entry) => entry.scope === member.folder && entry.scriptKey === task,
                  ) ||
                  notRun.some(
                    (entry) => entry.folder === member.folder && entry.reason.includes(`"${task}"`),
                  )
                );
              }),
            )
          ) {
            continue;
          }
        }
      }

      // Direct or coverage-wrapped hop to a planned script (with no extra scope arguments).
      const unwrapped = stripCoverageWrapper(value) ?? value;
      const hop = followScriptHop(unwrapped, key, scripts);
      if (
        hop &&
        hop.extra.length === 0 &&
        (planned.some((entry) => entry.scope === scope && entry.scriptKey === hop.key) ||
          (hop.key === 'test' && scopeTestRan))
      ) {
        continue;
      }

      // Check strict coverage when the script resolves to known runner target(s).
      const resolved = resolveScript(
        { ...ctx, notRun: [] },
        scope,
        key,
        value,
        scripts,
        0,
        [],
        true,
      );
      if (
        Array.isArray(resolved) &&
        resolved.length > 0 &&
        resolved.every((target) =>
          isTargetCovered(planned, allCoveredBy, paths, read, root, memberMap, target),
        )
      ) {
        continue;
      }

      // Multi-link chain where every link is either a pure check, already named in notRun, or covered.
      if (
        links &&
        links.length > 1 &&
        links.every((part) => {
          if (isPureCheckLink(part, key, scripts, 0)) return true;
          const partHop = followScriptHop(part, key, scripts);
          if (
            partHop &&
            notRun.some(
              (entry) => entry.folder === scope && entry.reason.includes(`"${partHop.key}"`),
            )
          ) {
            return true;
          }
          const partResolved = resolveScript(
            { ...ctx, notRun: [] },
            scope,
            partHop?.key ?? key,
            part,
            scripts,
            1,
            [],
            true,
          );
          return (
            Array.isArray(partResolved) &&
            partResolved.length > 0 &&
            partResolved.every((target) =>
              isTargetCovered(planned, allCoveredBy, paths, read, root, memberMap, target),
            )
          );
        })
      ) {
        continue;
      }

      notRun.push({
        folder: scope,
        file: manifestPath(scope),
        reason: `has a separate "${key}" script that Temrax does not run automatically`,
      });
    }
  }

  // 2. Account for every project of a completely parsed Vitest configuration.
  if (rootVitestConfig && rootVitestInfo.complete) {
    const allProjects = [...rootVitestInfo.unitProjects, ...rootVitestInfo.omittedProjects];
    const rootVitestTargets = planned.filter(
      (target) => target.runner === 'vitest' && target.scope === '.',
    );
    if (
      allProjects.length > 0 &&
      rootVitestTargets.length > 0 &&
      rootVitestTargets.every((target) => vitestProjectArgs(target.args ?? []).length > 0)
    ) {
      const selectedPatterns = rootVitestTargets.flatMap((target) =>
        vitestProjectArgs(target.args ?? []),
      );
      const unrunProjects = allProjects.filter(
        (name) =>
          !selectedPatterns.some((pattern) => globToRegExp(pattern).test(name)) &&
          !notRun.some(
            (entry) =>
              entry.folder === '.' &&
              entry.file === rootVitestConfig &&
              entry.reason.includes(name),
          ),
      );
      if (unrunProjects.length > 0) {
        notRun.push({
          folder: '.',
          file: rootVitestConfig,
          reason: `has Vitest projects (${unrunProjects.join(', ')}) not run by the configured test commands`,
        });
      }
    }
  }

  // 2b. Account for mode-gated Vitest browser configurations when no separate browser script is named.
  for (const [scope] of scopes) {
    const cfg =
      scope === '.'
        ? rootVitestConfig
        : memberMap.get(scope)?.vitestConfig
          ? `${scope}/${memberMap.get(scope)!.vitestConfig}`
          : undefined;
    if (!cfg) continue;
    const state = vitestBrowserConfigState(read(cfg));
    if (!state.unconditional && state.gatedModes.length > 0) {
      const alreadyNamed = notRun.some(
        (entry) => entry.folder === scope && /\bbrowser\b/iu.test(entry.reason),
      );
      if (!alreadyNamed) {
        const modes = state.gatedModes.map((mode) => `"${mode}"`).join(', ');
        notRun.push({
          folder: scope,
          file: cfg,
          reason: `enables separate browser tests in mode ${modes}, which Temrax does not run automatically`,
        });
      }
    }
  }

  // 3. Account for every declared test runner in dependencies / devDependencies.
  for (const [scope, manifest] of scopes) {
    const deps = dependenciesOf(manifest);
    for (const [pkg, runner] of KNOWN_DEV_RUNNERS) {
      if (!deps.has(pkg)) continue;
      const isRun = planned.some(
        (target) =>
          target.runner === runner &&
          (target.scope === scope ||
            (scope === '.' && members.length > 0) ||
            (scope !== '.' && allCoveredBy.has(runner)) ||
            (scope !== '.' && runner === 'jest' && jestUsesProjects)),
      );
      if (isRun) continue;
      const isNamed = notRun.some(
        (entry) =>
          (entry.folder === scope || (scope === '.' && members.length > 0)) &&
          (entry.reason.toLowerCase().includes(runner) ||
            entry.reason.includes(pkg) ||
            (runner === 'playwright' && skippedMemberPlaywright.size > 0)),
      );
      if (isNamed) continue;
      notRun.push({
        folder: scope,
        file: manifestPath(scope),
        reason: `declares ${pkg}, but no test script that Temrax runs starts it`,
      });
    }
    for (const unsupported of UNSUPPORTED_RUNNERS) {
      if (!deps.has(unsupported)) continue;
      const isNamed = notRun.some(
        (entry) =>
          (entry.folder === scope || (scope === '.' && members.length > 0)) &&
          entry.reason.includes(unsupported),
      );
      if (isNamed) continue;
      notRun.push({
        folder: scope,
        file: manifestPath(scope),
        reason: `declares ${unsupported}, which Temrax has no preset for yet`,
      });
    }
  }

  // 4. Account for nested Jest/Vitest config files tucked inside subfolders of active scopes
  // (for example `private/react-native-fantom/config/jest.config.js`) that no planned command selects.
  // Nested Playwright configs stay accounted for by Tier 1 in `account.ts`.
  const plannedConfigs = new Set<string>();
  for (const target of planned) {
    const explicit = configArgFrom(target.args ?? []);
    if (explicit) {
      plannedConfigs.add(
        target.scope === '.' ? explicit : posix.normalize(`${target.scope}/${explicit}`),
      );
    }
  }
  const activeScopeFolders = new Set(scopes.map(([scope]) => scope));
  const memberFolderList = [...memberMap.keys()].sort((a, b) => b.length - a.length);
  for (const file of paths) {
    const base = posix.basename(file);
    const runnerLabel = JEST_CONFIG.test(base)
      ? 'Jest'
      : VITEST_CONFIG.test(base)
        ? 'Vitest'
        : null;
    if (!runnerLabel) continue;
    const dir = posix.dirname(file);
    if (IGNORED_DIR.test(dir) || /(?:^|\/)(?:evals?|benchmarks?)(?:\/|$)/iu.test(dir)) continue;
    if (dir === '.' || memberMap.has(dir) || plannedConfigs.has(file)) continue;
    const ownerMember = memberFolderList.find((folder) => file.startsWith(`${folder}/`)) ?? '.';
    if (!activeScopeFolders.has(ownerMember)) continue;
    if (excludedMembers.has(ownerMember)) continue;
    // Skip files belonging to a separate nested package (already handled by `nested`).
    if (
      paths.includes(`${dir}/package.json`) ||
      [...nestedDirs].some((nestedDir) => file.startsWith(`${nestedDir}/`))
    ) {
      continue;
    }
    if (ownerMember === '.' && runnerLabel === 'Jest' && jestUsesProjects) continue;
    if (ownerMember === '.' && runnerLabel === 'Vitest' && rootVitestConfig) {
      const rootText = read(rootVitestConfig) ?? '';
      if (/(?:^|[{,\s])['"]?(?:projects|workspace)['"]?\s*:/mu.test(stripJsComments(rootText))) {
        continue;
      }
    }
    if (notRun.some((entry) => entry.file === file)) continue;
    notRun.push({
      folder: ownerMember,
      file,
      reason: `has a separate ${runnerLabel} configuration that Temrax does not run automatically`,
    });
  }
}

function findMainJsTestFile(
  paths: readonly string[],
  nestedDirs: ReadonlySet<string>,
  members: readonly string[],
): string | undefined {
  for (const entry of paths) {
    if (
      copyFolder.test(entry) ||
      IGNORED_DIR.test(posix.dirname(entry)) ||
      !JS_TEST_FILE.test(entry)
    )
      continue;
    let bestDir: string | null = null;
    let bestIsMember = false;
    for (const member of members) {
      if (entry.startsWith(`${member}/`) && (bestDir === null || member.length > bestDir.length)) {
        bestDir = member;
        bestIsMember = true;
      }
    }
    for (const dir of nestedDirs) {
      if (entry.startsWith(`${dir}/`) && (bestDir === null || dir.length > bestDir.length)) {
        bestDir = dir;
        bestIsMember = false;
      }
    }
    if (bestDir === null || bestIsMember) return entry;
  }
  return undefined;
}

function planNestedSubprojects(
  parent: PresetProject,
  nested: readonly NestedProject[],
  mainTestFiles: number,
  nestedDirs: ReadonlySet<string>,
  members: readonly string[],
  notRun: NotRun[],
  cwdPrefix = '',
): PresetAnswer {
  const { paths, read } = parent;
  interface AdoptedCommand {
    readonly command: PresetCommand;
    readonly folder: string;
    readonly file: string;
    readonly isBrowser: boolean;
  }
  const adopted: AdoptedCommand[] = [];
  const entryMeta = new Map<string, { environment: readonly string[]; notes: readonly string[] }>();
  const environment: string[] = [];
  const notes: string[] = [];
  const usedNames = new Set<string>();
  let coveredTestFiles = 0;
  const skipped: NestedProject[] = [];

  // Parents precede members. Count each member's files with its workspace, even on refusal.
  const pending = new Map(nested.map((entry) => [entry.folder, entry]));
  for (const entry of pending.values()) {
    if (entry.kind !== 'package' || (!entry.hasRealTestScript && !entry.hasConfig)) {
      skipped.push(entry);
      continue;
    }
    const prefix = `${entry.folder}/`;
    const subPaths = paths
      .filter((path) => path.startsWith(prefix))
      .map((path) => path.slice(prefix.length));
    const subRead: PresetProject['read'] = (path) => read(`${entry.folder}/${path}`);
    const project = {
      paths: subPaths,
      read: subRead,
      ...(parent.ignored && {
        ignored: (path: string, candidates: () => readonly string[]) =>
          parent.ignored!(prefix + path, () => candidates().map((file) => prefix + file)),
      }),
    };
    const workspace = workspaceIn(project);
    let testFiles = entry.testFiles;
    if (typeof workspace.memberFolders !== 'string') {
      for (const folder of workspace.memberFolders) {
        const member = prefix + folder;
        testFiles += pending.get(member)?.testFiles ?? 0;
        pending.delete(member);
      }
    }
    const nestedPrefix = cwdPrefix ? posix.join(cwdPrefix, entry.folder) : entry.folder;
    const subAnswer = planCommands(project, workspace, 1, nestedPrefix);
    if (typeof subAnswer === 'string') {
      const cause = subAnswer.replace(/\s+Name its test command[\s\S]*$/u, '').replace(/\.$/u, '');
      const add = folderExample(entry.runner, entry.folder);
      skipped.push({
        ...entry,
        testFiles,
        reason: `could not be set up automatically (${cause}); to include it, pass ${add}`,
        refusal: withoutPart(
          `Found a nested JavaScript project in "${entry.folder}" outside workspaces: ${cause}. Name its test command, for example ${add}.`,
          hasSeveralSteps(workspace.root) ? 2 : 1,
        ),
      });
      continue;
    }
    if (subAnswer.commands.length === 0) {
      skipped.push({ ...entry, testFiles });
      continue;
    }
    coveredTestFiles += testFiles;
    entryMeta.set(entry.folder, {
      environment: subAnswer.environment,
      notes: subAnswer.notes ?? [],
    });
    for (const command of subAnswer.commands) {
      const cwd = command.cwd ? posix.join(entry.folder, command.cwd) : entry.folder;
      const name = usedNames.has(command.name)
        ? uniqueCommandName(command.name, entry.folder, usedNames)
        : command.name;
      usedNames.add(name);
      adopted.push({
        command: { ...command, name, cwd },
        folder: entry.folder,
        file: entry.file,
        isBrowser: command.reports === 'stdout',
      });
    }
    for (const item of subAnswer.notRun ?? []) {
      notRun.push({
        folder: item.folder === '.' ? entry.folder : posix.join(entry.folder, item.folder),
        file: posix.join(entry.folder, item.file),
        reason: item.reason,
      });
    }
  }

  const hasUnitCommands = adopted.some((item) => !item.isBrowser);
  const kept: AdoptedCommand[] = [];
  const browserOmitted: AdoptedCommand[] = [];
  for (const item of adopted) {
    if (hasUnitCommands && item.isBrowser) browserOmitted.push(item);
    else kept.push(item);
  }

  if (kept.length > MAX_COMMANDS) {
    return refuse(
      `Found ${kept.length} JavaScript test commands, and Temrax runs at most ${MAX_COMMANDS}.`,
    );
  }
  const skippedTestFiles = mainTestFiles + skipped.reduce((sum, entry) => sum + entry.testFiles, 0);
  if (kept.length > 0 && coveredTestFiles >= skippedTestFiles) {
    const keptFolders = new Set(kept.map((item) => item.folder));
    for (const folder of keptFolders) {
      const meta = entryMeta.get(folder);
      if (!meta) continue;
      for (const name of meta.environment) {
        if (hasUnitCommands && name === 'PLAYWRIGHT_BROWSERS_PATH') continue;
        if (!environment.includes(name)) environment.push(name);
      }
      for (const note of meta.notes) {
        if (!notes.includes(note)) notes.push(note);
      }
    }
    for (const item of browserOmitted) {
      const entryJson = toConfigCommand(item.command, cwdPrefix);
      notRun.push({
        folder: item.command.cwd ?? item.folder,
        file: item.file,
        reason: formatBrowserSuiteNotRunReason('configures browser tests (Playwright)', entryJson),
      });
    }
    for (const entry of skipped) {
      notRun.push({ folder: entry.folder, file: entry.file, reason: entry.reason });
    }
    if (mainTestFiles > 0) {
      notRun.push({
        folder: '.',
        file: 'package.json',
        reason:
          'has root test files with no test script or runner; add them with --test-command and --test-reports',
      });
    }
    return {
      commands: kept.map((item) => item.command),
      environment,
      keepAdapter: false,
      ...(notes.length ? { notes } : {}),
      ...(notRun.length ? { notRun } : {}),
    };
  }
  const largestSkippedFiles = skipped.reduce((max, entry) => Math.max(max, entry.testFiles), 0);
  if (paths.includes('lerna.json') && (mainTestFiles > 0 || skipped.length > 0)) {
    return (
      'This is a Lerna monorepo (lerna.json), which Temrax could not configure automatically. ' +
      'Check the packages listed in lerna.json (or "workspaces" in package.json) and each package\'s test script for JUnit or Jest JSON output, then pass --test-command, --test-reports and --test-folder for each package with tests.'
    );
  }
  if (mainTestFiles > 0 && (skipped.length === 0 || mainTestFiles >= largestSkippedFiles)) {
    const testFile = findMainJsTestFile(paths, nestedDirs, members);
    if (testFile) {
      return refuse(
        `Found JavaScript or TypeScript tests (${testFile}), but no recognized test runner or script in package.json.`,
      );
    }
  }
  if (skipped.length > 0) {
    const largest = [...skipped].sort(
      (one, two) => two.testFiles - one.testFiles || (one.folder < two.folder ? -1 : 1),
    )[0]!;
    return withoutPart(largest.refusal, skipped.length + kept.length + (mainTestFiles > 0 ? 1 : 0));
  }
  return { commands: [], environment: [] };
}
