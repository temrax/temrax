// Project-specific copyable CLI lines for refused JavaScript projects.
// Every function here runs ONLY after `planCommands` has already refused the project, so no refusal
// ever becomes an automatic setup guess. Every emitted line passes cross-shell quoting validation
// and `temrax init` multi-command option parity (`--test-command`, `--test-reports`, `--test-format`,
// `--test-folder`).
import { commandWords } from '../commands/command-line.ts';
import { shellWord } from '../shell-word.ts';
import {
  inspectForwardingLauncherLink,
  parseDirectNodeModulesRunner,
} from './javascript-dispatch.ts';
import {
  GENERIC_EXAMPLE,
  OWN_LAUNCHER_REFUSAL,
  VITEST_CONFIG,
  dependenciesOf,
  findConfigFile,
  findUnbuiltCompiledTarget,
  isRealTestScript,
  readManifest,
  scriptsOf,
  splitFlag,
  vitestBrowserProvider,
  type Manifest,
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
  hasUnitRunnerInScript,
  inspectScriptLink,
  isArglessHelperScript,
  nodeBuildScript,
  resolveScript,
  splitAndChain,
  stripCoverageWrapper,
} from './javascript-scripts.ts';
import type { PresetCommand, PresetProject } from './types.ts';

const MAX_COPYABLE_WORKSPACE_COMMANDS = 6;

const DEDICATED_UNIT_SCRIPT = /^(?:test[:_-]?(?:unit|src|node)|js-test-unit|unit)$/iu;
const SIBLING_SKIP_KEY =
  /(?:e2e|watch|cov|coverage|debug|perf|bench|live|browser|ui|headed|docker|shard|smoke|all|ci|update|snap|type|lint|check|build|deprecated|visual|storybook|mutation|integration|acceptance|recovery|host|ext|install|pack|release|compat|changed|affected|focus|fast|full|generated|prepare|with-build)/iu;
const SIBLING_UNIT_KEY = /^test[:_-][a-z0-9][a-z0-9:_-]*$/iu;
const LIVE_SERVER_WRAPPER = /\b(?:start-server-and-test|wait-on|concurrently)\b/u;

export interface RefusalAdviceInput {
  readonly refusal: string;
  readonly paths: readonly string[];
  readonly read: PresetProject['read'];
  readonly root: Manifest | null;
  readonly members: readonly WorkspaceMember[];
  readonly rootDeps: ReadonlySet<string>;
  readonly pm: PackageManager | null;
  readonly pnpmConfigArgs: readonly string[];
  readonly switchStop: () => string | null;
  readonly emitTarget: (
    target: PlannedTarget,
    member: WorkspaceMember | undefined,
    used: Set<string>,
  ) => PresetCommand | string;
  readonly formatOmittedSteps: (items: readonly string[]) => string;
  readonly describeOmittedLink: (
    raw: string,
    selfKey: string,
    scripts: Readonly<Record<string, string>>,
  ) => string[];
  readonly vitestConfigBrowserProvider: (args: readonly string[]) => 'playwright' | 'other' | null;
}

function hasUntrackedPositionalTarget(target: PlannedTarget, paths: readonly string[]): boolean {
  if (target.runner !== 'mocha' && target.runner !== 'node' && target.runner !== 'jest') {
    return false;
  }
  const args = target.args ?? [];
  const prefix = target.scope === '.' ? '' : `${target.scope}/`;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token.startsWith('-')) {
      const [flag, inline] = splitFlag(token);
      if (
        inline === undefined &&
        /^-(?:r|-require|R|-reporter|O|-reporter-options?|t|-timeout|s|-slow|g|-grep|f|-fgrep|u|-ui|j|-jobs|-config|-file|-extension|-node-option|-retries|-globals|-ignore|-exclude|-loader|-import|-package|C|-conditions|-test-name-pattern|-test-skip-pattern|-test-timeout|-test-concurrency|-test-shard|-test-isolation|-test-global-setup)$/u.test(
          flag,
        )
      ) {
        i += 1;
      }
      continue;
    }
    // Skip regex/glob patterns handled elsewhere; check concrete file/folder paths (e.g. `gen/test`).
    const clean = token.replaceAll('\\', '/').replace(/^\.\//u, '').replace(/\/+$/u, '');
    if (!clean || /[*?[\]{}()]/u.test(clean) || clean.startsWith('/')) continue;
    const full = `${prefix}${clean}`;
    const matched = paths.some((entry) => entry === full || entry.startsWith(`${full}/`));
    if (!matched) return true;
  }
  return false;
}

function hasUnsafeLifecycleHook(key: string, scripts: Readonly<Record<string, string>>): boolean {
  return [`pre${key}`, `post${key}`].some((hook) => isRealTestScript(scripts[hook]));
}

function runnerDeclared(
  runner: TestRunner,
  deps: ReadonlySet<string>,
  paths: readonly string[],
  members: readonly WorkspaceMember[],
): boolean {
  if (runner === 'node' || runner === 'bun') return true;
  if (runner === 'vitest') {
    return (
      deps.has('vitest') ||
      deps.has('vite-plus') ||
      (Boolean(findConfigFile(paths, '.', VITEST_CONFIG)) &&
        members.some((m) => m.deps.has('vitest') || m.deps.has('vite-plus')))
    );
  }
  if (runner === 'jest') return deps.has('jest');
  if (runner === 'mocha') return deps.has('mocha');
  return deps.has('@playwright/test');
}

function formatSingleCommand(
  target: PresetCommand,
): { command: string; report: string; format: string; folder: string } | { value: string } {
  const args = [target.tool, ...(target.args ?? [])];
  const line = args
    .map((arg) => (arg === '' || /[\s&;()]/u.test(arg) ? `'${arg}'` : arg))
    .join(' ');
  const read = commandWords(line);
  const command = shellWord(line);
  if (!command || read?.length !== args.length || args.some((arg, i) => arg !== read[i])) {
    return { value: args.find((arg) => /[$%!`"'\\\r\n]/u.test(arg)) ?? line };
  }
  const rawReport = target.reports === 'stdout' ? 'stdout' : target.reports[0]!.files;
  const report = shellWord(rawReport);
  if (!report) return { value: rawReport };
  const rawFolder = target.cwd && target.cwd !== '.' ? target.cwd : '.';
  const folder = rawFolder === '.' ? '.' : shellWord(rawFolder);
  if (folder === null) return { value: rawFolder };
  return { command, report, format: target.format, folder };
}

export function printedTestOptions(target: PresetCommand): { options: string } | { value: string } {
  return formatCommandOptions([target]);
}

export function formatCommandOptions(
  commands: readonly PresetCommand[],
): { options: string } | { value: string } {
  const parts: { command: string; report: string; format: string; folder: string }[] = [];
  for (const cmd of commands) {
    const formatted = formatSingleCommand(cmd);
    if ('value' in formatted) return formatted;
    parts.push(formatted);
  }
  if (parts.length === 0) return { value: '' };
  if (parts.length === 1) {
    const only = parts[0]!;
    const format = only.format === 'junit-xml' ? '' : ` --test-format ${only.format}`;
    const folder = only.folder === '.' ? '' : ` --test-folder ${only.folder}`;
    return {
      options: `--test-command ${only.command}${format} --test-reports ${only.report}${folder}`,
    };
  }
  const allDefaultFormat = parts.every((part) => part.format === 'junit-xml');
  const sameFormat = !allDefaultFormat && parts.every((part) => part.format === parts[0]!.format);
  const mixedFormat = !allDefaultFormat && !sameFormat;
  const allRootFolder = parts.every((part) => part.folder === '.');
  const sameFolder = !allRootFolder && parts.every((part) => part.folder === parts[0]!.folder);
  const mixedFolder = !allRootFolder && !sameFolder;

  const tokens: string[] = [];
  for (const part of parts) {
    tokens.push(`--test-command ${part.command}`);
    if (mixedFormat) tokens.push(`--test-format ${part.format}`);
    tokens.push(`--test-reports ${part.report}`);
    if (mixedFolder) tokens.push(`--test-folder ${part.folder}`);
  }
  if (sameFormat) tokens.push(`--test-format ${parts[0]!.format}`);
  if (sameFolder) tokens.push(`--test-folder ${parts[0]!.folder}`);
  return { options: tokens.join(' ') };
}

export { inspectForwardingLauncherLink };

// Builder 1: Direct `./node_modules/<runner>/...` or conflicting reporter/watch flag in root `test`.
function buildDirectRewriteAdvice(input: RefusalAdviceInput): string | null {
  const { root, rootDeps, pm, paths, members, emitTarget } = input;
  if (!pm || !root) return null;
  const scripts = scriptsOf(root);
  const rawTest = scripts['test'];
  if (!isRealTestScript(rawTest) || hasUnsafeLifecycleHook('test', scripts)) return null;
  const links = splitAndChain(rawTest);
  if (!links || links.length !== 1) return null;
  const words = commandWords(links[0]!);
  if (!words || words.length === 0) return null;
  // Never drop env vars, cross-env, or loaders.
  if (
    /^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[0]!) ||
    words[0] === 'cross-env' ||
    words[0] === 'dotenv'
  ) {
    return null;
  }

  // Case 1a: `./node_modules/<runner>/...` invoked directly (strictly tied to runner package).
  const directRunner = parseDirectNodeModulesRunner(words[0]!);
  if (directRunner) {
    const runner = directRunner;
    if (!runnerDeclared(runner, rootDeps, paths, members)) return null;
    const rawArgs = words.slice(1);
    const cleaned: string[] = [];
    for (let i = 0; i < rawArgs.length; i += 1) {
      const arg = rawArgs[i]!;
      const [flag, inline] = splitFlag(arg);
      if (
        runner === 'mocha' &&
        (flag === '-R' ||
          flag === '--reporter' ||
          flag === '-O' ||
          flag === '--reporter-options' ||
          flag === '--reporter-option')
      ) {
        if (inline === undefined) i += 1;
        continue;
      }
      if (DEV_FLAG.test(arg)) continue;
      cleaned.push(arg);
    }
    const target: PlannedTarget = {
      runner,
      scope: '.',
      args: runner === 'vitest' ? cleaned.filter((a) => a !== 'run' && a !== '--run') : cleaned,
    };
    const emitted = emitTarget(target, undefined, new Set());
    if (typeof emitted === 'string') return null;
    const formatted = formatCommandOptions([emitted]);
    if ('value' in formatted) return null;
    return `Name its test command, for example ${formatted.options}.`;
  }

  // Case 1b: Direct `node --test` refused for `--test-reporter=...` (e.g. jaydenseric/graphql-upload).
  if (words[0] === 'node' && words.includes('--test')) {
    const parsed = inspectScriptLink(links[0]!);
    if (parsed.kind !== 'runner' || parsed.runner !== 'node' || !parsed.conflict) return null;
    if (!/^--test-reporter(?:-destination)?(?:=|$)/u.test(parsed.conflict)) return null;
    const rawArgs = words.slice(1);
    const hasGlobCoverage = rawArgs.some(
      (arg) => /^--test-coverage-/u.test(arg) && /[*?[\]]/u.test(arg),
    );
    const cleaned: string[] = [];
    let droppedCoverage = false;
    for (let i = 0; i < rawArgs.length; i += 1) {
      const arg = rawArgs[i]!;
      const [flag, inline] = splitFlag(arg);
      if (flag === '--test-reporter' || flag === '--test-reporter-destination') {
        if (inline === undefined) i += 1;
        continue;
      }
      if (
        hasGlobCoverage &&
        (flag === '--experimental-test-coverage' || flag.startsWith('--test-coverage-'))
      ) {
        if (inline === undefined && flag !== '--experimental-test-coverage') i += 1;
        droppedCoverage = true;
        continue;
      }
      cleaned.push(arg);
    }
    // Put `--test` first, then report flags (via emitTarget's direct node runner), then remaining args.
    const withoutTest = cleaned.filter((arg) => arg !== '--test');
    const emitted = emitTarget(
      { runner: 'node', scope: '.', args: ['--test', ...withoutTest] },
      undefined,
      new Set(),
    );
    if (typeof emitted === 'string') return null;
    // `emitTarget` for node puts `--test-reporter=junit --test-reporter-destination=...` before `args`.
    // Move `--test` before `--test-reporter=junit` for clean standard CLI ordering.
    const reordered: PresetCommand = {
      ...emitted,
      args: ['--test', ...(emitted.args ?? []).filter((arg) => arg !== '--test')],
    };
    const formatted = formatCommandOptions([reordered]);
    if ('value' in formatted) return null;
    const note = droppedCoverage
      ? ' Coverage flags with glob patterns are omitted so the line stays shell-safe.'
      : '';
    return `Name its test command, for example ${formatted.options}.${note}`;
  }

  return null;
}

// Builder 2: Tracked thin forwarding launcher script in root `test` (or reached via a script hop /
// build chain with a dedicated sibling script wrapping the same launcher).
function buildForwardingLauncherAdvice(input: RefusalAdviceInput): string | null {
  const { root, rootDeps, pm, paths, read, emitTarget, formatOmittedSteps, describeOmittedLink } =
    input;
  if (!pm || !root) return null;
  const scripts = scriptsOf(root);
  const rawTest = scripts['test'];
  if (!isRealTestScript(rawTest) || LIVE_SERVER_WRAPPER.test(rawTest)) return null;

  const hookLabels = (name: string, which: 'pre' | 'post') => {
    const hook = `${which}${name}`;
    return isRealTestScript(scripts[hook]) ? [`"${hook}"`] : [];
  };

  // Follow up to 2 direct script hops from `test` (e.g. `test` -> `test:with-build`).
  const visited = new Set<string>();
  let currentKey = 'test';
  let currentVal = rawTest;
  for (let depth = 0; depth < 2; depth += 1) {
    if (visited.has(currentKey)) break;
    visited.add(currentKey);
    const hop = followScriptHop(currentVal, currentKey, scripts);
    if (!hop || hop.extra.length > 0) break;
    currentKey = hop.key;
    currentVal = hop.value;
  }

  const links = splitAndChain(currentVal);
  if (!links || links.length === 0) return null;

  // Case 2a: Single link in `test` (or hopped script) is a proven thin forwarding launcher.
  if (links.length === 1 && !hasUnsafeLifecycleHook(currentKey, scripts)) {
    const forwarded = inspectForwardingLauncherLink(links[0]!, '.', paths, read, rootDeps);
    if (forwarded) {
      const emitted = emitTarget(
        { runner: forwarded.runner, scope: '.', scriptKey: currentKey, addRun: forwarded.addRun },
        undefined,
        new Set(),
      );
      if (typeof emitted === 'string') return null;
      const formatted = formatCommandOptions([emitted]);
      if ('value' in formatted) return null;
      return `Name its test command, for example ${formatted.options}.`;
    }
  }

  // Case 2b: Multi-link chain ends with a proven forwarding launcher AND root has a clean
  // dedicated script invoking that exact launcher link (e.g. `test:run: "node scripts/run-vitest.mjs"`).
  if (links.length > 1) {
    const lastLink = links.at(-1)!;
    const forwarded = inspectForwardingLauncherLink(lastLink, '.', paths, read, rootDeps);
    if (forwarded) {
      const matchingKey = Object.keys(scripts)
        .sort()
        .find(
          (key) =>
            key !== currentKey &&
            key !== 'test' &&
            !hasUnsafeLifecycleHook(key, scripts) &&
            scripts[key]!.trim() === lastLink.trim(),
        );
      if (matchingKey) {
        const emitted = emitTarget(
          {
            runner: forwarded.runner,
            scope: '.',
            scriptKey: matchingKey,
            addRun: forwarded.addRun,
          },
          undefined,
          new Set(),
        );
        if (typeof emitted === 'string') return null;
        const formatted = formatCommandOptions([emitted]);
        if ('value' in formatted) return null;
        const omitted = [
          ...new Set([
            ...hookLabels('test', 'pre'),
            ...(currentKey !== 'test' ? hookLabels(currentKey, 'pre') : []),
            ...links.slice(0, -1).flatMap((link) => describeOmittedLink(link, currentKey, scripts)),
            ...(currentKey !== 'test' ? hookLabels(currentKey, 'post') : []),
            ...hookLabels('test', 'post'),
          ]),
        ];
        const scopePart =
          omitted.length > 0
            ? ` This runs only "${matchingKey}"; ${formatOmittedSteps(omitted)} ${omitted.length === 1 ? 'is' : 'are'} not part of it.`
            : '';
        return `Name its test command, for example ${formatted.options}.${scopePart}`;
      }
    }
  }
  return null;
}

// Single-command check for a named sub-script whose body has leading env assignment(s) such as
// `NODE_PATH=$(pwd) mocha ...` (env stays INSIDE the called script when run via `npm run <key> -- ...`).
function parseEnvPrefixedNamedRunner(
  scriptValue: string,
  allowedDeps: ReadonlySet<string>,
  paths: readonly string[],
  members: readonly WorkspaceMember[],
): {
  readonly runner: TestRunner;
  readonly addRun: boolean;
  readonly args: readonly string[];
} | null {
  if (/[|&;<>`\r\n]/u.test(scriptValue)) return null;
  // Strip leading `KEY=VALUE` assignments (allowing simple `$(pwd)` inside the value).
  const stripped = scriptValue
    .trim()
    .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:\$\([^()\s]+\)|'[^']*'|"[^"]*"|\S+)\s+)+/u, '');
  if (stripped === scriptValue.trim()) return null;
  const parsed = inspectScriptLink(stripped);
  if (
    parsed.kind !== 'runner' ||
    parsed.runner === 'playwright' ||
    parsed.conflict ||
    hasDanglingValueFlag(parsed.args) ||
    (parsed.runner === 'node' && parsed.nodePositional) ||
    !runnerDeclared(parsed.runner, allowedDeps, paths, members)
  ) {
    return null;
  }
  return { runner: parsed.runner, addRun: Boolean(parsed.addRun), args: parsed.args };
}

// Builder 3: Expanded unit script extraction (all links of `test`, `--run` hop arg, env inside
// called script, and safe sibling unit/node script fallback when `sawWrappedUnit` is false).
function buildChainOrSiblingAdvice(input: RefusalAdviceInput): {
  readonly advice: string | null;
  readonly sawWrappedUnit: boolean;
} {
  const {
    paths,
    root,
    members,
    rootDeps,
    pm,
    emitTarget,
    formatOmittedSteps,
    describeOmittedLink,
    vitestConfigBrowserProvider,
  } = input;
  if (!pm || !root) return { advice: null, sawWrappedUnit: false };
  const scripts = scriptsOf(root);
  const rawTest = scripts['test'];
  if (!isRealTestScript(rawTest) || LIVE_SERVER_WRAPPER.test(rawTest)) {
    return { advice: null, sawWrappedUnit: false };
  }

  const visited = new Set<string>();
  let sawWrappedUnit = false;

  const toCleanUnitTarget = (
    linkText: string,
    scriptKey: string | undefined,
    extraArgs: readonly string[] = [],
  ): PlannedTarget | null => {
    const parsed = inspectScriptLink(linkText);
    if (
      parsed.kind !== 'runner' ||
      parsed.runner === 'playwright' ||
      parsed.conflict ||
      hasDanglingValueFlag(parsed.args) ||
      (scriptKey && isArglessHelperScript(scriptKey, parsed.runner, parsed.args)) ||
      !runnerDeclared(parsed.runner, rootDeps, paths, members)
    ) {
      if (scriptKey) {
        const envRunner = parseEnvPrefixedNamedRunner(linkText, rootDeps, paths, members);
        if (envRunner) {
          const envTarget: PlannedTarget = {
            runner: envRunner.runner,
            scope: '.',
            scriptKey,
            args: envRunner.args,
            addRun: envRunner.addRun,
            wrapped: true,
          };
          return hasUntrackedPositionalTarget(envTarget, paths) ? null : envTarget;
        }
      }
      return null;
    }
    const cleanExtra = extraArgs.filter(
      (arg) =>
        arg !== '-s' &&
        arg !== '--silent' &&
        !(parsed.runner === 'vitest' && arg === '--run' && parsed.addRun),
    );
    const candidate: PlannedTarget = {
      runner: parsed.runner,
      scope: '.',
      ...(scriptKey ? { scriptKey } : {}),
      args: parsed.args,
      ...(cleanExtra.length > 0 ? { passthrough: cleanExtra } : {}),
      addRun: parsed.addRun,
      nodePositional: parsed.nodePositional,
      wrapped: parsed.wrapped,
      coverage: parsed.coverage,
    };
    return hasUntrackedPositionalTarget(candidate, paths) ? null : candidate;
  };

  const hookLabels = (name: string, which: 'pre' | 'post') => {
    const hook = `${which}${name}`;
    return isRealTestScript(scripts[hook]) ? [`"${hook}"`] : [];
  };

  const findNamedUnit = (
    key: string,
    value: string,
    depth: number,
    extraArgs: readonly string[] = [],
  ): { readonly target: PlannedTarget; readonly omitted: string[] } | null => {
    if (depth > 3 || visited.has(key)) return null;
    visited.add(key);
    if (
      key !== 'test' &&
      DEDICATED_UNIT_SCRIPT.test(key) &&
      !hasUnsafeLifecycleHook(key, scripts)
    ) {
      const links = splitAndChain(value);
      if (links && links.length === 1) {
        const target = toCleanUnitTarget(links[0]!, key, extraArgs);
        if (target) return { target, omitted: [] };
      } else if (!links) {
        const target = toCleanUnitTarget(value, key, extraArgs);
        if (target) return { target, omitted: [] };
      }
    }
    const links = splitAndChain(value);
    if (!links) return null;
    for (let index = 0; index < links.length; index += 1) {
      const raw = links[index]!;
      const hop = followScriptHop(raw, key, scripts);
      if (hop) {
        if (hop.extra.some((arg) => arg !== '-s' && arg !== '--silent' && arg !== '--run')) {
          continue;
        }
        const found = findNamedUnit(hop.key, hop.value, depth + 1, hop.extra);
        if (found) {
          const before = [
            ...hookLabels(key, 'pre'),
            ...links.slice(0, index).flatMap((link) => describeOmittedLink(link, key, scripts)),
          ];
          const after = [
            ...links.slice(index + 1).flatMap((link) => describeOmittedLink(link, key, scripts)),
            ...hookLabels(key, 'post'),
          ];
          return { target: found.target, omitted: [...before, ...found.omitted, ...after] };
        }
        continue;
      }
      const wrappedHop = followWrappedScriptHop(raw, key, scripts);
      if (wrappedHop) {
        if (hasUnitRunnerInScript(wrappedHop.value, wrappedHop.key, scripts)) {
          sawWrappedUnit = true;
        }
        continue;
      }
      const coverageInner = stripCoverageWrapper(raw);
      const coverageHop = coverageInner ? followScriptHop(coverageInner, key, scripts) : null;
      if (
        coverageHop &&
        !coverageHop.extra.some((arg) => arg !== '-s' && arg !== '--silent' && arg !== '--run')
      ) {
        const found = findNamedUnit(
          coverageHop.key,
          coverageHop.value,
          depth + 1,
          coverageHop.extra,
        );
        if (found) {
          const before = [
            ...hookLabels(key, 'pre'),
            ...links.slice(0, index).flatMap((link) => describeOmittedLink(link, key, scripts)),
          ];
          const after = [
            ...links.slice(index + 1).flatMap((link) => describeOmittedLink(link, key, scripts)),
            ...hookLabels(key, 'post'),
          ];
          return { target: found.target, omitted: [...before, ...found.omitted, ...after] };
        }
        continue;
      }
      const parsed = inspectScriptLink(raw);
      if (parsed.kind === 'run-all') {
        const expanded = expandRunAll(parsed.rest, key, scripts);
        if (!expanded) continue;
        if (parsed.wrapped) {
          if (
            expanded.some(
              (name) =>
                Boolean(scripts[name]) && hasUnitRunnerInScript(scripts[name]!, name, scripts),
            )
          ) {
            sawWrappedUnit = true;
          }
          continue;
        }
        for (let item = 0; item < expanded.length; item += 1) {
          const name = expanded[item]!;
          const sub = scripts[name];
          if (!sub) continue;
          const found = findNamedUnit(name, sub, depth + 1);
          if (found) {
            const before = [
              ...hookLabels(key, 'pre'),
              ...links.slice(0, index).flatMap((link) => describeOmittedLink(link, key, scripts)),
              ...expanded.slice(0, item).map((sibling) => `"${sibling}"`),
            ];
            const after = [
              ...expanded.slice(item + 1).map((sibling) => `"${sibling}"`),
              ...links.slice(index + 1).flatMap((link) => describeOmittedLink(link, key, scripts)),
              ...hookLabels(key, 'post'),
            ];
            return { target: found.target, omitted: [...before, ...found.omitted, ...after] };
          }
        }
      }
    }
    return null;
  };

  let match: {
    readonly target: PlannedTarget;
    readonly omitted: string[];
    readonly stepIndex?: number;
  } | null = findNamedUnit('test', rawTest, 0);

  if (!match) {
    const testLinks = splitAndChain(rawTest);
    if (testLinks && testLinks.length > 1) {
      for (let i = 0; i < testLinks.length; i += 1) {
        const candidate = toCleanUnitTarget(testLinks[i]!, undefined);
        if (!candidate) continue;
        if (candidate.wrapped) {
          sawWrappedUnit = true;
          continue;
        }
        match = {
          target: candidate,
          stepIndex: i,
          omitted: [
            ...hookLabels('test', 'pre'),
            ...testLinks.slice(0, i).flatMap((link) => describeOmittedLink(link, 'test', scripts)),
            ...testLinks.slice(i + 1).flatMap((link) => describeOmittedLink(link, 'test', scripts)),
            ...hookLabels('test', 'post'),
          ],
        };
        break;
      }
    }
  }

  if (!match) return { advice: sawWrappedUnit ? GENERIC_EXAMPLE : null, sawWrappedUnit };

  const { target: chosen, omitted, stepIndex } = match;
  const emitted = emitTarget(chosen, undefined, new Set());
  if (typeof emitted === 'string') return { advice: null, sawWrappedUnit };
  const printed = formatCommandOptions([emitted]);
  const browserProvider =
    chosen.runner === 'vitest' ? vitestConfigBrowserProvider(chosen.args ?? []) : null;
  const envPart =
    browserProvider === 'playwright' ? ' --test-environment PLAYWRIGHT_BROWSERS_PATH' : '';
  const uniqueOmitted = [...new Set(omitted)];
  const stepLabel = chosen.scriptKey
    ? `"${chosen.scriptKey}"`
    : stepIndex === 0
      ? 'the first step of "test"'
      : `step ${(stepIndex ?? 0) + 1} of "test"`;
  const scopePart =
    uniqueOmitted.length > 0
      ? ` This runs only ${stepLabel}; ${formatOmittedSteps(uniqueOmitted)} ${uniqueOmitted.length === 1 ? 'is' : 'are'} not part of it.`
      : '';
  const browserPart =
    browserProvider === 'other'
      ? ' Its Vitest config enables browser mode with another provider, so that browser must be installed.'
      : '';
  if ('value' in printed) {
    return {
      advice: `Name the test command and reports for ${JSON.stringify(printed.value)} in the project settings.${scopePart}${browserPart}`,
      sawWrappedUnit,
    };
  }
  return {
    advice: `Name its test command, for example ${printed.options}${envPart}.${scopePart}${browserPart}`,
    sawWrappedUnit,
  };
}

// Builder 4: Workspace member runnable commands (complete up to 6 members; first member + count above 6).
function buildWorkspaceMemberAdvice(input: RefusalAdviceInput): string | null {
  const { refusal, paths, read, root, members, rootDeps, pm, emitTarget, formatOmittedSteps } =
    input;
  if (!pm || members.length === 0) return null;
  const rootScripts = scriptsOf(root);
  const rawTest = rootScripts['test'];
  if (isRealTestScript(rawTest) && LIVE_SERVER_WRAPPER.test(rawTest)) return null;
  const ctx: ScriptContext = {
    members,
    rootScripts,
    rootDeps,
    turboRootTasks: new Set(),
    pm,
    paths,
    read,
  };
  const memberMap = new Map(members.map((member) => [member.folder, member]));

  interface MemberPlan {
    readonly member: WorkspaceMember;
    readonly targets: readonly PlannedTarget[];
  }
  const runnable: MemberPlan[] = [];
  const unexpanded: string[] = [];

  const sortedMembers = [...members].sort((a, b) => a.folder.localeCompare(b.folder));
  for (const member of sortedMembers) {
    const memberScripts = scriptsOf(member.manifest);
    const memberTest = memberScripts['test'];
    if (!isRealTestScript(memberTest)) continue;
    const allowedDeps = new Set([...rootDeps, ...member.deps]);
    const resolved = resolveScript(ctx, member.folder, 'test', memberTest, memberScripts);
    if (
      Array.isArray(resolved) &&
      resolved.length > 0 &&
      resolved.every(
        (target) =>
          target.runner !== 'playwright' &&
          runnerDeclared(target.runner, allowedDeps, paths, members) &&
          !hasUntrackedPositionalTarget(target, paths) &&
          findUnbuiltCompiledTarget(target, pm, paths, read, root, memberMap, [], new Set()) ===
            null,
      )
    ) {
      runnable.push({ member, targets: resolved });
      continue;
    }
    // Check tracked thin forwarding launcher inside workspace member (e.g. `../../bin/mocha`).
    const links = splitAndChain(memberTest);
    if (links && links.length === 1 && !hasUnsafeLifecycleHook('test', memberScripts)) {
      const forwarded = inspectForwardingLauncherLink(
        links[0]!,
        member.folder,
        paths,
        read,
        allowedDeps,
      );
      if (forwarded) {
        runnable.push({
          member,
          targets: [
            {
              runner: forwarded.runner,
              scope: member.folder,
              scriptKey: 'test',
              addRun: forwarded.addRun,
            },
          ],
        });
        continue;
      }
    }
    unexpanded.push(member.folder);
  }

  if (runnable.length === 0) return null;

  const used = new Set<string>();
  const emittedPairs: {
    readonly folder: string;
    readonly command: PresetCommand;
    readonly target: PlannedTarget;
    readonly member: WorkspaceMember;
  }[] = [];
  for (const plan of runnable) {
    // Keep member advice clean: emit members whose test script maps to a single clean command.
    if (plan.targets.length !== 1) {
      unexpanded.push(plan.member.folder);
      continue;
    }
    const target = plan.targets[0]!;
    const emitted = emitTarget(target, plan.member, used);
    if (typeof emitted === 'string' || 'value' in formatCommandOptions([emitted])) {
      unexpanded.push(plan.member.folder);
      continue;
    }
    emittedPairs.push({
      folder: plan.member.folder,
      command: emitted,
      target,
      member: plan.member,
    });
  }
  if (emittedPairs.length === 0) return null;

  const chosen =
    emittedPairs.length <= MAX_COPYABLE_WORKSPACE_COMMANDS ? emittedPairs : [emittedPairs[0]!];
  const formatted = formatCommandOptions(chosen.map((entry) => entry.command));
  if ('value' in formatted) return null;

  const browserNeedsPlaywright = chosen.some((entry) => {
    if (entry.target.runner !== 'vitest') return false;
    const cfg = entry.member.vitestConfig ?? findConfigFile(paths, '.', VITEST_CONFIG);
    return cfg ? vitestBrowserProvider(read(cfg), entry.target.args ?? []) === 'playwright' : false;
  });
  const envPart = browserNeedsPlaywright ? ' --test-environment PLAYWRIGHT_BROWSERS_PATH' : '';

  const notes: string[] = [];
  if (emittedPairs.length > MAX_COPYABLE_WORKSPACE_COMMANDS) {
    const rest = emittedPairs.slice(1);
    const sample = rest
      .slice(0, 2)
      .map((entry) => `"${entry.folder}"`)
      .join(' and ');
    const needsFolder = Boolean(chosen[0]!.command.cwd && chosen[0]!.command.cwd !== '.');
    const pretestNote = isRealTestScript(rootScripts['pretest'])
      ? ' Root "pretest" is not part of it.'
      : '';
    notes.push(
      `This runs only "${chosen[0]!.folder}"; ${rest.length} other workspace packages (such as ${sample}) also have runnable test scripts — repeat --test-command and --test-reports${needsFolder ? ' and --test-folder' : ''} for each package you want to verify.${pretestNote}`,
    );
  } else {
    const extras: string[] = [];
    if (isRealTestScript(rootScripts['pretest'])) extras.push('"pretest"');
    if (unexpanded.length > 0) {
      extras.push(...unexpanded.map((folder) => `"${folder}"`));
    }
    if (/uses dynamic filter "([^"]+)"/u.test(refusal)) {
      const filterName = /uses dynamic filter "([^"]+)"/u.exec(refusal)![1]!;
      notes.push(
        `This covers ${chosen.map((c) => `"${c.folder}"`).join(', ')}; drop any package outside filter "${filterName}".`,
      );
    } else if (extras.length > 0) {
      notes.push(
        `This runs only ${formatOmittedSteps(chosen.map((c) => `"${c.folder}"`))}; ${formatOmittedSteps(extras)} ${extras.length === 1 ? 'is' : 'are'} not part of it.`,
      );
    }
  }
  const suffix = notes.length > 0 ? ` ${notes.join(' ')}` : '';
  return `Name its test command, for example ${formatted.options}${envPart}.${suffix}`;
}

// Builder 5: Clean sibling unit/node test script in root `package.json` (when root `test` is refused
// and no wrapped env unit was detected).
function buildSiblingUnitScriptAdvice(
  input: RefusalAdviceInput,
  dedicatedOnly: boolean,
): string | null {
  const { paths, root, members, rootDeps, pm, emitTarget, vitestConfigBrowserProvider } = input;
  if (!pm || !root) return null;
  const scripts = scriptsOf(root);
  const candidates: {
    readonly key: string;
    readonly priority: number;
    readonly target: PlannedTarget;
  }[] = [];

  for (const key of Object.keys(scripts).sort()) {
    if (key === 'test') continue;
    const isDedicated = DEDICATED_UNIT_SCRIPT.test(key);
    const isSiblingSuite =
      !dedicatedOnly && !isDedicated && SIBLING_UNIT_KEY.test(key) && !SIBLING_SKIP_KEY.test(key);
    if (!isDedicated && !isSiblingSuite) continue;
    if (hasUnsafeLifecycleHook(key, scripts)) continue;
    const value = scripts[key]!;
    if (!isRealTestScript(value)) continue;
    const links = splitAndChain(value);
    if (!links || links.length !== 1) continue;
    const parsed = inspectScriptLink(links[0]!);
    if (
      parsed.kind !== 'runner' ||
      parsed.runner === 'playwright' ||
      parsed.conflict ||
      parsed.wrapped ||
      hasDanglingValueFlag(parsed.args) ||
      isArglessHelperScript(key, parsed.runner, parsed.args) ||
      !runnerDeclared(parsed.runner, rootDeps, paths, members)
    ) {
      continue;
    }
    const candidateTarget: PlannedTarget = {
      runner: parsed.runner,
      scope: '.',
      scriptKey: key,
      args: parsed.args,
      addRun: parsed.addRun,
      nodePositional: parsed.nodePositional,
      coverage: parsed.coverage,
    };
    if (hasUntrackedPositionalTarget(candidateTarget, paths)) continue;
    candidates.push({
      key,
      priority: isDedicated ? 0 : 1,
      target: candidateTarget,
    });
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.priority - b.priority || a.key.localeCompare(b.key));
  const chosen = candidates[0]!;
  const emitted = emitTarget(chosen.target, undefined, new Set());
  if (typeof emitted === 'string') return null;
  const formatted = formatCommandOptions([emitted]);
  if ('value' in formatted) return null;
  const browserProvider =
    chosen.target.runner === 'vitest'
      ? vitestConfigBrowserProvider(chosen.target.args ?? [])
      : null;
  const envPart =
    browserProvider === 'playwright' ? ' --test-environment PLAYWRIGHT_BROWSERS_PATH' : '';
  const extraCount = candidates.length - 1;
  const scopeNote =
    chosen.priority === 0 || extraCount === 0
      ? ` This runs only "${chosen.key}"; "test" is not part of it.`
      : ` This runs only "${chosen.key}"; "test" and ${extraCount} other test ${extraCount === 1 ? 'script is' : 'scripts are'} not part of it.`;
  return `Name its test command, for example ${formatted.options}${envPart}.${scopeNote}`;
}

// Builder 6: Clean unit runner inside a refused nested subproject's `package.json` `&&` chain
// (e.g. `frontend/package.json` running `vitest run && tsx ...`).
function buildNestedSubprojectAdvice(input: RefusalAdviceInput): string | null {
  const { refusal, paths, read, members, rootDeps, emitTarget, formatOmittedSteps } = input;
  const match = /^Script "([^"]+)" in ([^/\s"][^"]*?)\/package\.json /u.exec(refusal);
  if (!match) return null;
  const [, nestedKey, nestedFolder] = match;
  if (!nestedKey || !nestedFolder) return null;
  if (members.some((member) => member.folder === nestedFolder)) return null;
  const manifest = readManifest(read, `${nestedFolder}/package.json`);
  if (!manifest) return null;
  const nestedScripts = scriptsOf(manifest);
  const rawScript = nestedScripts[nestedKey];
  if (
    !isRealTestScript(rawScript) ||
    LIVE_SERVER_WRAPPER.test(rawScript) ||
    hasUnsafeLifecycleHook(nestedKey, nestedScripts)
  ) {
    return null;
  }
  const links = splitAndChain(rawScript);
  if (!links || links.length < 2) return null;
  const nestedDeps = new Set([...rootDeps, ...dependenciesOf(manifest)]);
  for (let index = 0; index < links.length; index += 1) {
    const raw = links[index]!;
    const parsed = inspectScriptLink(raw);
    if (
      parsed.kind !== 'runner' ||
      parsed.runner === 'playwright' ||
      parsed.conflict ||
      parsed.wrapped ||
      hasDanglingValueFlag(parsed.args) ||
      !runnerDeclared(parsed.runner, nestedDeps, paths, members)
    ) {
      continue;
    }
    const candidate: PlannedTarget = {
      runner: parsed.runner,
      scope: nestedFolder,
      args: parsed.args,
      addRun: parsed.addRun,
      nodePositional: parsed.nodePositional,
      coverage: parsed.coverage,
    };
    if (hasUntrackedPositionalTarget(candidate, paths)) continue;
    const emitted = emitTarget({ ...candidate, scope: '.' }, undefined, new Set());
    if (typeof emitted === 'string') continue;
    const scoped: PresetCommand = { ...emitted, cwd: nestedFolder };
    const formatted = formatCommandOptions([scoped]);
    if ('value' in formatted) continue;
    const omitted = links.filter((_, idx) => idx !== index).map((link) => `"${link}"`);
    const scopePart =
      omitted.length > 0
        ? ` This runs only step ${index + 1} of "${nestedKey}" in "${nestedFolder}"; ${formatOmittedSteps(omitted)} ${omitted.length === 1 ? 'is' : 'are'} not part of it.`
        : '';
    return `Name its test command, for example ${formatted.options}.${scopePart}`;
  }
  return null;
}

/**
 * The script, the ignored report and the setup for a build before `node --test`, or `null`. Ask
 * `switchStop` before printing them: the setup command replaces what the built-in adapter checks.
 */
export function nodeBuildLines(
  scripts: Readonly<Record<string, string>>,
  manager: string,
): string | null {
  const script = nodeBuildScript(scripts);
  return script === null
    ? null
    : `Add this entry to "scripts" in package.json.\n"test:temrax": ${JSON.stringify(script)}\n` +
        'Add temrax-report.xml to .gitignore and run\n' +
        `temrax init --test-command "${manager} run test:temrax" --test-reports "temrax-report.xml"`;
}

export function buildRefusalAdvice(input: RefusalAdviceInput): string | null {
  if (/Plug'n'Play/u.test(input.refusal)) return null;

  if (
    input.pm &&
    input.pm !== 'bun' &&
    input.refusal.startsWith('Script "test" in package.json ')
  ) {
    const manager = input.pm.startsWith('yarn') ? 'yarn' : input.pm;
    const lines = nodeBuildLines(
      scriptsOf(input.root),
      [manager, ...input.pnpmConfigArgs].join(' '),
    );
    const stop = lines && input.switchStop();
    if (stop) return stop;
    if (lines)
      return `${lines}\nLand this setup on the default branch first, keeping its current test script.`;
  }

  // 0. Refused nested subproject `&&` chain with a clean runner step (e.g. frontend `vitest && tsx`).
  const nestedAdvice = buildNestedSubprojectAdvice(input);
  if (nestedAdvice) return nestedAdvice;

  // 1. Direct `./node_modules/<runner>/...` or conflicting `node --test` reporter rewrite.
  const direct = buildDirectRewriteAdvice(input);
  if (direct) return direct;

  // 2. Tracked thin forwarding launcher in `test` (shell `exec ... "$@"` or thin JS/TS wrapper).
  const forwarded = buildForwardingLauncherAdvice(input);
  if (forwarded) return forwarded;

  // 3. Expanded clean unit script inside `test` chain / `npm-run-all`.
  const { advice: chainAdvice, sawWrappedUnit } = buildChainOrSiblingAdvice(input);
  if (chainAdvice) return chainAdvice;
  if (sawWrappedUnit) return GENERIC_EXAMPLE;

  // 4. Dedicated root unit/node script when root `test` is refused (e.g. `test-node` in vscode,
  //    `test:node` in style-dictionary, `test:unit` in odota/web).
  if (
    input.refusal === OWN_LAUNCHER_REFUSAL ||
    /does not match the detected test runner|Temrax has no preset for /u.test(input.refusal)
  ) {
    const dedicated = buildSiblingUnitScriptAdvice(input, true);
    if (dedicated) return dedicated;
  }

  // 5. Runnable workspace member scripts (Lerna, dynamic Turbo filter, `vp run`, `echo` root, etc.).
  const workspaceAdvice = buildWorkspaceMemberAdvice(input);
  if (workspaceAdvice) return workspaceAdvice;

  // 6. Clean non-dedicated sibling `test:*` script in root `package.json` (e.g. claude-mem).
  if (
    input.refusal === OWN_LAUNCHER_REFUSAL ||
    /does not match the detected test runner|Temrax has no preset for /u.test(input.refusal)
  ) {
    const sibling = buildSiblingUnitScriptAdvice(input, false);
    if (sibling) return sibling;
  }

  return null;
}
