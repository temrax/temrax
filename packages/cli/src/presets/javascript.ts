// JavaScript and TypeScript (`docs/technologies/javascript.md`): runs project test scripts through
// their package manager (npm, pnpm, Yarn Classic/Berry node-modules, Bun) and appends only report
// flags. Config-only setups and plain npm/pnpm projects keep direct commands and the version 7
// Node adapter byte for byte. Unhandled runners, scripts, or filters are refused by name.
import { posix } from 'node:path';
import { UNSAFE_FOR_SCRIPTS } from '../commands/run-command.ts';
import {
  IGNORED_DIR,
  JEST_CONFIG,
  JS_TEST_FILE,
  MAX_COMMANDS,
  MOCHA_CONFIG,
  NON_TEST_SCRIPT,
  PLAYWRIGHT_CONFIG,
  RUNNER_MENTION,
  UNSUPPORTED_RUNNERS,
  VITEST_CONFIG,
  classifyPackageManager,
  configArgFrom,
  dependenciesOf,
  findConfigFile,
  findJsTestFile,
  fitRefusalAdvice,
  globToRegExp,
  hasConfigKey,
  isRealTestScript,
  isRecord,
  manifestPath,
  mochaConfigProblem,
  nestedProjectProblem,
  readManifest,
  refuse,
  scriptsOf,
  splitFlag,
  vitestProjectInfo,
  workspaceFolders,
  type Manifest,
  type PackageManager,
  type PlannedTarget,
  type ScriptContext,
  type TestRunner,
  type WorkspaceMember,
} from './javascript-project.ts';
import {
  DEV_FLAG,
  followScriptHop,
  inspectScriptLink,
  isPureCheckScript,
  nodePositionalArgs,
  normalizeMochaArgs,
  resolveScript,
  splitAndChain,
} from './javascript-scripts.ts';
import type { NotRun, PresetAnswer, PresetCommand, PresetProject } from './types.ts';

export { javascriptExternalNote } from './javascript-project.ts';

export const title = 'JavaScript';
export const markers = ['package.json', 'bun.lock', 'bun.lockb', 'bunfig.toml'];

const JEST_FLAGS = ['--ci', '--no-cache', '--no-watchman', '--json'];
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
  if (target.runner === 'jest') return [...passthrough, ...JEST_FLAGS, `--outputFile=${file}`];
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
  disablePnpmVersionManage: boolean,
  member: WorkspaceMember | undefined,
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
    const flags = reportFlags(target, file, name);
    if (
      UNSAFE_FOR_SCRIPTS.test(target.scriptKey) ||
      /\s/u.test(target.scriptKey) ||
      flags.some((arg) => UNSAFE_FOR_SCRIPTS.test(arg))
    ) {
      return refuse(`Script "${target.scriptKey}" has characters unsafe on Windows.`);
    }
    const pnpmConfigArgs =
      pm === 'pnpm' && disablePnpmVersionManage
        ? ['--config.manage-package-manager-versions=false']
        : [];
    if (isRoot) {
      if (pm === 'npm')
        return makeCommand('npm', ['--silent', 'run', target.scriptKey, '--', ...flags]);
      if (pm === 'yarn4') return makeCommand('yarn', ['run', target.scriptKey, ...flags]);
      return makeCommand(pm === 'yarn1' ? 'yarn' : pm, [
        ...pnpmConfigArgs,
        '--silent',
        'run',
        target.scriptKey,
        ...flags,
      ]);
    }
    if (pm === 'npm') {
      return makeCommand('npm', [
        '--silent',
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
        '--silent',
        ...selector,
        'run',
        target.scriptKey,
        ...flags,
      ]);
    }
    if (pm === 'bun') {
      return makeCommand('bun', [
        '--silent',
        '--cwd',
        target.scope,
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
    const scoped = isRoot ? args : scopeNodeArgs(target.scope, args);
    return typeof scoped === 'string'
      ? refuse(`Found unsupported path argument "${scoped}" in "${target.scope}/package.json".`)
      : makeCommand('node', [
          '--test-reporter=junit',
          `--test-reporter-destination=${file}`,
          ...scoped,
        ]);
  }
  if (target.runner === 'vitest') {
    const cfg = !isRoot ? (target.config ?? member?.vitestConfig) : undefined;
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

function scanExtraScripts(
  ctx: ScriptContext,
  planned: PlannedTarget[],
  allCoveredBy: ReadonlySet<TestRunner>,
  paths: readonly string[],
  read: PresetProject['read'],
  root: Manifest | null,
  memberMap: ReadonlyMap<string, WorkspaceMember>,
  skippedMemberPlaywright: ReadonlySet<string>,
  skippedRootScripts: ReadonlySet<string>,
  rootHasVitestBrowserProject: boolean,
  notRun: NotRun[],
): boolean | string {
  let added = false;

  const hasCoverageThresholds = (scope: string, runner: TestRunner, args: readonly string[]) => {
    const manifest = scope === '.' ? root : (memberMap.get(scope)?.manifest ?? null);
    if (
      runner === 'jest' &&
      isRecord(manifest?.['jest']) &&
      'coverageThreshold' in manifest['jest']
    ) {
      return true;
    }
    if (runner !== 'vitest' && runner !== 'jest') return false;
    const file =
      configArgFrom(args) ??
      findConfigFile(
        paths,
        scope,
        runner === 'vitest'
          ? /^(?:vitest\.(?:config|workspace)|vite\.config)\.[cm]?[jt]s$/u
          : JEST_CONFIG,
      );
    return Boolean(
      file &&
      hasConfigKey(
        read(scope === '.' ? file : posix.normalize(`${scope}/${file}`)),
        runner === 'vitest' ? 'thresholds' : 'coverageThreshold',
      ),
    );
  };

  const isCovered = (
    runner: TestRunner,
    scope: string,
    args: readonly string[],
    coverage: boolean,
  ) => {
    if (coverage && hasCoverageThresholds(scope, runner, args)) return false;
    const cfg = configArgFrom(args);
    const changesScope = args.some((arg) =>
      /^-(?:r|-root|-projects|-env|-environment|-mode|-rootDir)$/u.test(splitFlag(arg)[0]),
    );
    const projects = runner === 'vitest' ? vitestProjectArgs(args) : [];
    const mochaNormalized = runner === 'mocha' ? normalizeMochaArgs(args).join('\0') : null;
    return planned.some((existing) => {
      if (existing.runner !== runner) return false;
      if (existing.scope !== scope && !(scope !== '.' && allCoveredBy.has(runner))) return false;
      if (runner === 'mocha' && mochaNormalized !== null) {
        const existingNormalized = normalizeMochaArgs(existing.args ?? []).join('\0');
        if (existingNormalized === mochaNormalized) return true;
      }
      if (runner === 'vitest' && projects.length > 0) {
        const existingProjects = vitestProjectArgs(existing.args ?? []);
        if (existingProjects.length > 0) {
          return existingProjects.join('\0') === projects.join('\0');
        }
      }
      const existingCfg = existing.config ?? configArgFrom(existing.args ?? []);
      return cfg
        ? existingCfg === cfg || existingCfg === `${scope}/${cfg}`
        : !changesScope && !configArgFrom(existing.args ?? []);
    });
  };

  const scopes: readonly [string, Manifest | null][] = [
    ['.', root],
    ...ctx.members.map((member) => [member.folder, member.manifest] as [string, Manifest]),
  ];

  // Process primary/unit secondary scripts before e2e/browser/dts/coverage scripts so
  // test:*-only packages (with no "test" script) discover unit tests before evaluating e2e/dts.
  const secondaryPriority = (key: string) =>
    /^test[:_-](?:e2e|browser|dts|types?|cov(?:erage)?)(?:[:_-]|$)/u.test(key) ? 1 : 0;

  for (const [scope, manifest] of scopes) {
    const scripts = scriptsOf(manifest);
    const orderedKeys = Object.keys(scripts).sort(
      (one, two) =>
        secondaryPriority(one) - secondaryPriority(two) || (one < two ? -1 : one > two ? 1 : 0),
    );
    for (const key of orderedKeys) {
      if (
        !/^test[:_-]/u.test(key) ||
        !isRealTestScript(scripts[key]) ||
        NON_TEST_SCRIPT.test(key)
      ) {
        continue;
      }
      if (scope !== '.' && key === 'test:e2e' && skippedMemberPlaywright.has(scope)) continue;
      if (scope === '.' && skippedRootScripts.has(key)) continue;
      if (planned.some((entry) => entry.scope === scope && entry.scriptKey === key)) continue;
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
        continue;
      }
      const value = scripts[key]!;
      const hasUnitTests = planned.some((entry) => entry.runner !== 'playwright');
      const resolved = resolveScript(ctx, scope, key, value, scripts, 0, [], true);
      if (Array.isArray(resolved)) {
        const isSeparateVitestBrowserOrE2e =
          hasUnitTests &&
          resolved.length > 0 &&
          resolved.every((target) => target.runner === 'vitest') &&
          (/^test[:_-](?:e2e|browser)(?:[:_-]|$)/u.test(key) ||
            (rootHasVitestBrowserProject &&
              scope === '.' &&
              resolved.some((target) =>
                vitestProjectArgs(target.args ?? []).some((project) =>
                  /^(?:e2e|browser)/iu.test(project),
                ),
              )));
        if (isSeparateVitestBrowserOrE2e) {
          notRun.push({
            folder: scope,
            file: manifestPath(scope),
            reason: `runs browser or end-to-end tests in its separate "${key}" script, not in unit tests`,
          });
          continue;
        }
        for (const target of resolved) {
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
          if (hasUnitTests && target.runner === 'playwright' && cfg !== null) {
            const cfgPath = target.scope === '.' ? cfg : posix.normalize(`${target.scope}/${cfg}`);
            if (hasConfigKey(read(cfgPath), 'webServer')) {
              notRun.push({
                folder: scope,
                file: manifestPath(scope),
                reason: `runs Playwright with a webServer in its separate "${key}" script, not in "test"`,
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
              planned[syntheticIndex] = target;
              added = true;
              continue;
            }
          }
          if (isCovered(target.runner, target.scope, target.args ?? [], Boolean(target.coverage))) {
            continue;
          }
          const upgradeIndex = target.coverage
            ? planned.findIndex(
                (entry) =>
                  entry.scope === target.scope &&
                  entry.runner === target.runner &&
                  configArgFrom(entry.args ?? []) === configArgFrom(target.args ?? []),
              )
            : -1;
          if (upgradeIndex >= 0) planned[upgradeIndex] = target;
          else planned.push(target);
          added = true;
        }
        continue;
      }
      if (hasUnitTests && isPureCheckScript(value, key, scripts, 0)) {
        notRun.push({
          folder: scope,
          file: manifestPath(scope),
          reason: `runs type or build checks in its separate "${key}" script, not in unit tests`,
        });
        continue;
      }
      if (
        hasUnitTests &&
        /^test[:_-](?:cov(?:erage)?|ci)$/u.test(key) &&
        /^(?:nyc|c8)\b/u.test(value.trim())
      ) {
        continue;
      }
      const links = splitAndChain(value);
      if (!links) {
        if (RUNNER_MENTION.test(value)) {
          return refuse(`Found test script "${key}" in ${manifestPath(scope)} using shell syntax.`);
        }
        continue;
      }
      const resolvedLinkKinds = links.map((rawLink) => {
        const hop = followScriptHop(rawLink, key, scripts);
        const effective = hop?.value ?? rawLink;
        return { rawLink, hop, effective, parsed: inspectScriptLink(effective) };
      });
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
          notRun.push({
            folder: scope,
            file: manifestPath(scope),
            reason: `runs Playwright in its separate "${key}" script, not in "test"`,
          });
          continue;
        }
        if (
          headNonTest &&
          tail.parsed.kind === 'unsupported' &&
          E2E_UNSUPPORTED.has(tail.parsed.runner)
        ) {
          notRun.push({
            folder: scope,
            file: manifestPath(scope),
            reason: `runs ${tail.parsed.runner} in its separate "${key}" script, not in "test"`,
          });
          continue;
        }
      }
      for (const { hop, effective, parsed } of resolvedLinkKinds) {
        const hopLinks = hop && !RUNNER_MENTION.test(effective) ? splitAndChain(effective) : null;
        if (
          hopLinks?.every((part) => {
            const kind = inspectScriptLink(part).kind;
            return kind === 'check' || kind === 'unknown';
          })
        ) {
          continue;
        }
        if (
          parsed.kind === 'check' ||
          (parsed.kind === 'unknown' && !RUNNER_MENTION.test(effective))
        ) {
          continue;
        }
        if (parsed.kind === 'unsupported') {
          if (hasUnitTests && E2E_UNSUPPORTED.has(parsed.runner)) {
            notRun.push({
              folder: scope,
              file: manifestPath(scope),
              reason: `runs ${parsed.runner} in its separate "${key}" script, not in "test"`,
            });
            continue;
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
        if (
          Array.isArray(subset) &&
          subset.every((entry) =>
            isCovered(entry.runner, entry.scope, entry.args ?? [], Boolean(entry.coverage)),
          )
        ) {
          continue;
        }
        if (
          parsed.kind === 'runner' &&
          parsed.conflict &&
          DEV_FLAG.test(parsed.conflict) &&
          isCovered(
            parsed.runner,
            scope,
            parsed.args.filter((arg) => !DEV_FLAG.test(arg)),
            false,
          )
        ) {
          continue;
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

function detectAdviceRunner(
  refusal: string,
  paths: readonly string[],
  read: PresetProject['read'],
  root: Manifest | null,
  members: readonly WorkspaceMember[],
  allDeps: ReadonlySet<string>,
  pm: PackageManager | null,
): TestRunner | 'generic' | null {
  const scripts = [
    ...Object.values(scriptsOf(root)),
    ...members.flatMap((member) => Object.values(scriptsOf(member.manifest))),
  ];
  const mentions = (pattern: RegExp) => scripts.some((script) => pattern.test(script));
  const hasVitest =
    allDeps.has('vitest') ||
    Boolean(findConfigFile(paths, '.', VITEST_CONFIG)) ||
    members.some((member) => Boolean(member.vitestConfig)) ||
    mentions(/\bvitest\b/u);
  const hasJest =
    allDeps.has('jest') ||
    Boolean(findConfigFile(paths, '.', JEST_CONFIG)) ||
    root?.['jest'] !== undefined ||
    members.some((member) => Boolean(member.jestConfig || member.manifest['jest'] !== undefined)) ||
    mentions(/\bjest\b/u);
  const hasPlaywright =
    allDeps.has('@playwright/test') ||
    Boolean(findConfigFile(paths, '.', PLAYWRIGHT_CONFIG)) ||
    members.some((member) => Boolean(member.playwrightConfig)) ||
    mentions(/\bplaywright\b/u);
  const hasBun =
    pm === 'bun' ||
    allDeps.has('@types/bun') ||
    allDeps.has('bun-types') ||
    paths.includes('bunfig.toml') ||
    mentions(/\bbun\s+test\b/u);
  const hasNode = mentions(/\bnode\b[^\n]*--test\b/u);
  const hasMocha =
    allDeps.has('mocha') ||
    Boolean(findConfigFile(paths, '.', MOCHA_CONFIG)) ||
    root?.['mocha'] !== undefined ||
    members.some((member) =>
      Boolean(member.mochaConfig || member.manifest['mocha'] !== undefined),
    ) ||
    mentions(/\bmocha\b/u);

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
  if (/Temrax has no preset for .+ yet\./u.test(refusal)) return 'generic';
  void read;
  return null;
}

export function commands(project: PresetProject): PresetAnswer {
  const { paths, read } = project;
  const answer = planCommands(project);
  if (typeof answer !== 'string') return answer;
  const root = paths.includes('package.json') ? readManifest(read, 'package.json') : null;
  const memberFolders = workspaceFolders(paths, read, root);
  const pmResult = classifyPackageManager(paths, read, root, memberFolders);
  const pm = typeof pmResult === 'string' ? null : pmResult.pm;
  const allDeps = new Set(dependenciesOf(root));
  const members: WorkspaceMember[] = [];
  for (const folder of memberFolders) {
    const manifest = readManifest(read, `${folder}/package.json`);
    if (!manifest) continue;
    const deps = dependenciesOf(manifest);
    for (const dep of deps) allDeps.add(dep);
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
  return fitRefusalAdvice(
    answer,
    detectAdviceRunner(answer, paths, read, root, members, allDeps, pm),
  );
}

function planCommands({ paths, read }: PresetProject): PresetAnswer {
  const has = (path: string) => paths.includes(path);
  const root = has('package.json') ? readManifest(read, 'package.json') : null;
  if (has('package.json') && !root) return refuse('Its package.json is unreadable.');

  const memberFolders = workspaceFolders(paths, read, root);
  const pmResult = classifyPackageManager(paths, read, root, memberFolders);
  if (typeof pmResult === 'string') return pmResult;
  const { pm, disablePnpmVersionManage = false } = pmResult;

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
  const nested = nestedProjectProblem(paths, read, memberFolders);
  if (nested) return nested;
  const unsupported = UNSUPPORTED_RUNNERS.find(
    (name) => !E2E_UNSUPPORTED.has(name) && allDeps.has(name),
  );
  if (unsupported) return refuse(`Temrax has no preset for ${unsupported} yet.`);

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
  const ctx: ScriptContext = { members, rootScripts, turboRootTasks };

  const rootResult = resolveScript(ctx, '.', 'test', rawTestScript, rootScripts);
  if (typeof rootResult === 'string') return rootResult;
  const rootTargets = rootResult ?? [];
  const rootExpanded = rootTargets.length > 1 || rootTargets.some((target) => target.scope !== '.');
  const singleRoot = !rootExpanded && rootTargets.length === 1 ? rootTargets[0]! : null;

  const memberOwnScripts = new Map<string, PlannedTarget[]>();
  const targetedMembers = new Set(
    rootTargets.filter((target) => target.scope !== '.').map((target) => target.scope),
  );
  for (const member of members) {
    if (targetedMembers.has(member.folder)) continue;
    const memberScripts = scriptsOf(member.manifest);
    if (!isRealTestScript(memberScripts['test'])) continue;
    const resolved = resolveScript(
      ctx,
      member.folder,
      'test',
      memberScripts['test'],
      memberScripts,
    );
    if (typeof resolved === 'string') return resolved;
    if (resolved === null) {
      return refuse(
        `Found a test script in "${member.folder}/package.json" that Temrax does not run.`,
      );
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

  const jestMembers = members.filter(
    (m) =>
      m.jestConfig ||
      m.manifest['jest'] !== undefined ||
      m.deps.has('jest') ||
      memberHasRunner(m, 'jest'),
  );
  const vitestMembers = members.filter(
    (m) => m.vitestConfig || m.deps.has('vitest') || memberHasRunner(m, 'vitest'),
  );
  const playwrightMembers = members.filter(
    (m) => m.playwrightConfig || m.deps.has('@playwright/test') || memberHasRunner(m, 'playwright'),
  );
  const mochaMembers = members.filter(
    (m) =>
      m.mochaConfig ||
      m.manifest['mocha'] !== undefined ||
      m.deps.has('mocha') ||
      memberHasRunner(m, 'mocha'),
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
  const notRun: NotRun[] = [];
  let vitestBrowserSkipped = false;
  if (
    singleRoot?.runner === 'vitest' &&
    rootVitestInfo.hasBrowserProject &&
    vitestProjectArgs(singleRoot.args ?? []).length === 0
  ) {
    const unitScriptKey = ['test-unit', 'test:unit'].find((key) =>
      isRealTestScript(rootScripts[key]),
    );
    const unitResolved = unitScriptKey
      ? resolveScript(ctx, '.', unitScriptKey, rootScripts[unitScriptKey], rootScripts)
      : null;
    if (
      Array.isArray(unitResolved) &&
      unitResolved.length > 0 &&
      unitResolved.every((entry) => entry.runner === 'vitest') &&
      unitResolved.some((entry) => vitestProjectArgs(entry.args ?? []).length > 0)
    ) {
      planned.splice(0, planned.length, ...unitResolved);
      vitestBrowserSkipped = true;
    } else if (rootVitestInfo.unitProjects.length > 0) {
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
    (singleRoot.args ?? []).some((arg) =>
      /^-(?:c|-config|-projects|-selectProjects)$/u.test(splitFlag(arg)[0]),
    );
  let jestUsesProjects = false;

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
        (rootDeps.has('vitest') && !vitestMembers.length && !memberOwnScripts.size))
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
      for (const member of vitestMembers) {
        const own = memberOwnScripts.get(member.folder)?.filter((t) => t.runner === 'vitest') ?? [];
        planned.push(
          ...(own.length
            ? own
            : [
                {
                  runner: 'vitest' as const,
                  scope: member.folder,
                  ...(member.vitestConfig ? { config: member.vitestConfig } : {}),
                },
              ]),
        );
      }
    }
    if (
      rootHasJest ||
      rootDeps.has('jest') ||
      jestMembers.length > 0 ||
      singleRoot?.runner === 'jest'
    ) {
      jestUsesProjects =
        !hasPlanned('jest', '.') && !rootHasJest && jestMembers.length > 0 && !rootSelectsScope;
      if (jestUsesProjects) {
        planned.push({ runner: 'jest', scope: '.', projects: jestMembers.map((m) => m.folder) });
      } else if (!hasPlanned('jest', '.')) {
        planned.push({ runner: 'jest', scope: '.' });
      }
      if (!jestUsesProjects && !rootSelectsScope) allCoveredBy.add('jest');
    }
    if (
      !hasPlanned('mocha', '.') &&
      (rootHasMocha ||
        (rootDeps.has('mocha') &&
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
      (allDeps.has('@types/bun') ||
        allDeps.has('bun-types') ||
        Boolean(bunfig && /^\s*\[test(?:\.|\])/mu.test(bunfig)) ||
        Boolean(findJsTestFile(paths)))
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
    ([key, value]) => /^test[:_-]/u.test(key) && /\bplaywright\b/u.test(value),
  );
  if (
    !hasPlanned('playwright', '.') &&
    (rootPlaywrightConfig ||
      (rootDeps.has('@playwright/test') &&
        !playwrightMembers.length &&
        (!planned.length ||
          !hasExtraPlaywrightScript ||
          isRealTestScript(rootScripts['test:e2e']))))
  ) {
    const e2eScript = rootScripts['test:e2e'];
    const parsed = isRealTestScript(e2eScript) ? inspectScriptLink(e2eScript) : null;
    const useE2eScript =
      parsed?.kind === 'runner' &&
      parsed.runner === 'playwright' &&
      !parsed.conflict &&
      (!rootPlaywrightConfig || !configArgFrom(parsed.args));
    planned.push(
      useE2eScript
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
          },
    );
  }
  const rootPlaywrightCfgArg =
    singleRoot?.runner === 'playwright' ? configArgFrom(singleRoot.args ?? []) : null;
  const skippedMemberPlaywright = new Set<string>();
  const skippedRootScripts = new Set<string>();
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
      planned.push(ownPlaywright);
      continue;
    }
    if (hasOtherTests) {
      const separate = separatePlaywrightScript(member, rootScripts);
      if (separate) {
        notRun.push({
          folder: member.folder,
          file: separate.file,
          reason: `runs Playwright in its separate "${separate.key}" script, not in "test"`,
        });
        skippedMemberPlaywright.add(member.folder);
        if (separate.file === 'package.json') skippedRootScripts.add(separate.key);
      } else if (member.playwrightConfig) {
        notRun.push({
          folder: member.folder,
          file: `${member.folder}/${member.playwrightConfig}`,
          reason: 'is not reached by the project test script',
        });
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
  for (const [folder, targets] of memberOwnScripts) {
    for (const target of targets) {
      const alreadyCovered =
        !target.wrapped &&
        !target.args?.length &&
        allCoveredBy.has(target.runner) &&
        !(target.runner === 'vitest' && rootVitestConfig && !rootVitestCovers);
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
  if (jestUsesProjects) for (const member of jestMembers) coveredMembers.add(member.folder);
  if (rootPlaywrightCfgArg) {
    for (const member of playwrightMembers) {
      if (
        member.playwrightConfig &&
        rootPlaywrightCfgArg === `${member.folder}/${member.playwrightConfig}`
      ) {
        coveredMembers.add(member.folder);
      }
    }
  }
  for (const folder of skippedMemberPlaywright) coveredMembers.add(folder);
  if (rootNodePositionals.length > 0 && !allCoveredBy.has('node')) {
    for (const member of memberFolders) {
      if (coveredMembers.has(member)) continue;
      const testFiles = memberJsTestFiles(paths, member);
      if (
        testFiles.length > 0 &&
        testFiles.every((file) => rootNodePositionals.some((arg) => nodeArgReaches(arg, file)))
      ) {
        coveredMembers.add(member);
      }
    }
  }

  let addedExtra = false;
  if (planned.length > 0 || !isRealTestScript(rawTestScript)) {
    const extraResult = scanExtraScripts(
      ctx,
      planned,
      allCoveredBy,
      paths,
      read,
      root,
      memberMap,
      skippedMemberPlaywright,
      skippedRootScripts,
      rootVitestInfo.hasBrowserProject,
      notRun,
    );
    if (typeof extraResult === 'string') return extraResult;
    addedExtra = extraResult;
  }
  if (
    vitestBrowserSkipped &&
    rootVitestConfig &&
    !notRun.some((entry) => entry.folder === '.' && /browser|end-to-end/iu.test(entry.reason))
  ) {
    const names = rootVitestInfo.browserProjects.length
      ? ` (${rootVitestInfo.browserProjects.join(', ')})`
      : '';
    notRun.push({
      folder: '.',
      file: rootVitestConfig,
      reason: `runs browser tests${names} in a separate Vitest project, not in unit tests`,
    });
  }
  for (const target of planned) {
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

  const hasUnitTests = planned.some((target) => target.runner !== 'playwright');
  const e2eUnsupported = UNSUPPORTED_RUNNERS.filter(
    (name) => E2E_UNSUPPORTED.has(name) && allDeps.has(name),
  );
  if (e2eUnsupported.length > 0) {
    if (!hasUnitTests) {
      return refuse(`Temrax has no preset for ${e2eUnsupported[0]!} yet.`);
    }
    const scopes: readonly [string, ReadonlySet<string>][] = [
      ['.', rootDeps],
      ...members.map((member) => [member.folder, member.deps] as [string, ReadonlySet<string>]),
    ];
    for (const runner of e2eUnsupported) {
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
          reason: `declares ${runner} for separate browser tests, which Temrax does not run`,
        });
      }
    }
  }

  const result: PresetCommand[] = [];
  const environment: string[] = [];
  const usedNames = new Set<string>();
  const seenKeys = new Set<string>();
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
      disablePnpmVersionManage,
      target.scope === '.' ? undefined : memberMap.get(target.scope),
      hasPnpmWorkspace,
      usedNames,
      singleLegacy,
      totalPlaywright,
    );
    if (typeof command === 'string') return command;
    result.push(command);
    if (command.reports === 'stdout' && !environment.includes('PLAYWRIGHT_BROWSERS_PATH')) {
      environment.push('PLAYWRIGHT_BROWSERS_PATH');
    }
  }

  if (result.length > MAX_COMMANDS) {
    return refuse(
      `Found ${result.length} JavaScript test commands, and Temrax runs at most ${MAX_COMMANDS}.`,
    );
  }
  if (!result.length) {
    if (!isRealTestScript(rawTestScript)) {
      const testFile = findJsTestFile(paths);
      return testFile
        ? refuse(
            `Found JavaScript or TypeScript tests (${testFile}), but no recognized test runner or script in package.json.`,
          )
        : {
            commands: [],
            environment: [],
            withoutTests: ['.'],
            keepAdapter: pm === 'npm' || pm === 'pnpm',
          };
    }
    return refuse('Temrax does not know the test script of its package.json.');
  }
  if (isRealTestScript(rawTestScript) && rootResult === null) {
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
  if (
    jestUsesProjects &&
    !allCoveredBy.size &&
    planned.every((target) => target.runner === 'jest')
  ) {
    const rootTestFile = paths.find(
      (entry) =>
        !memberFolders.some((member) => entry.startsWith(`${member}/`)) &&
        !IGNORED_DIR.test(entry) &&
        JS_TEST_FILE.test(entry),
    );
    if (rootTestFile) {
      return refuse(
        `Found root test file "${rootTestFile}" outside the Jest workspace members (${jestMembers.map((m) => m.folder).join(', ')}).`,
      );
    }
  }

  const fitsLegacy =
    !rootExpanded &&
    !addedExtra &&
    planned.every(
      (target) =>
        target.scope === '.' &&
        (target.scriptKey === undefined || target.scriptKey === 'test') &&
        /^(?:node|vitest|playwright)$/u.test(target.runner) &&
        !target.wrapped &&
        (target.runner === 'node' || (!target.args?.length && !target.addRun)),
    );
  return {
    commands: result,
    environment,
    keepAdapter: (pm === 'npm' || pm === 'pnpm') && !disablePnpmVersionManage && fitsLegacy,
    ...(notRun.length ? { notRun } : {}),
  };
}
