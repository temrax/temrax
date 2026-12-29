// Project-specific copyable CLI lines for refused JavaScript projects.
// Every function here runs ONLY after `planCommands` has already refused the project, so no refusal
// ever becomes an automatic setup guess. Every emitted line passes cross-shell quoting validation
// and `temrax init` multi-command option parity (`--test-command`, `--test-reports`, `--test-format`,
// `--test-folder`).
import { posix } from 'node:path';
import { commandWords } from '../commands/command-line.ts';
import { shellWord } from '../shell-word.ts';
import {
  GENERIC_EXAMPLE,
  OWN_LAUNCHER_REFUSAL,
  VITEST_CONFIG,
  findConfigFile,
  findUnbuiltCompiledTarget,
  isRealTestScript,
  scriptsOf,
  splitFlag,
  stripJsComments,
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
  nodePositionalArgs,
  resolveScript,
  splitAndChain,
} from './javascript-scripts.ts';
import type { PresetCommand, PresetProject } from './types.ts';

const MAX_COPYABLE_WORKSPACE_COMMANDS = 6;
const MAX_WRAPPER_BYTES = 32_768;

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

interface ForwardedLauncher {
  readonly runner: TestRunner;
  readonly addRun: boolean;
}

function resolveTrackedScript(
  rawPath: string,
  scope: string,
  paths: readonly string[],
): string | null {
  const clean = rawPath.replaceAll('\\', '/').replace(/^\.\//u, '');
  if (!clean || clean.startsWith('/')) return null;
  const normalized = posix.normalize(scope === '.' ? clean : `${scope}/${clean}`);
  if (normalized === '..' || normalized.startsWith('../')) return null;
  return paths.includes(normalized) ? normalized : null;
}

function inspectShellWrapper(
  text: string,
  allowedDeps: ReadonlySet<string>,
): ForwardedLauncher | null {
  const lines = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
  const execLines = lines.filter((line) => /^exec\s+/u.test(line));
  if (execLines.length !== 1) return null;
  const match = /^exec\s+(.+?)\s+"\$@"\s*$/u.exec(execLines[0]!);
  if (!match) return null;
  const body = match[1]!.trim();
  if (/[|&;<>`]/u.test(body)) return null;
  // Detect conflicting reporter/watch/output flags already fixed in the exec line.
  if (
    /(?:^|\s)(?:--reporter(?:=|\s|$)|-R(?:\s|$)|--outputFile(?:=|\s|$)|--test-reporter(?:=|\s|$)|--watch(?:All)?(?:=|\s|$))/u.test(
      body,
    )
  ) {
    return null;
  }
  // Check the head command (allowing `"$(dirname "$0")/../node_modules/.bin/<runner>"` or plain runner).
  const normalizedBody = body.replace(/\$\(\s*dirname\s+["']?\$0["']?\s*\)/gu, '.');
  const binMatch =
    /^(?:["'][^"']*\/node_modules\/\.bin\/(jest|vitest|mocha)["']|(?:\S*\/)?node_modules\/\.bin\/(jest|vitest|mocha)|(jest|vitest|mocha))\b(.*)$/u.exec(
      normalizedBody,
    );
  if (binMatch) {
    const runner = (binMatch[1] ?? binMatch[2] ?? binMatch[3]) as 'jest' | 'vitest' | 'mocha';
    if (!allowedDeps.has(runner)) return null;
    const rest = binMatch[4] ?? '';
    return {
      runner,
      addRun: runner === 'vitest' && !/(?:^|\s)(?:run|--run)(?:\s|$)/u.test(rest),
    };
  }
  if (/^bun\s+test\b/u.test(body)) return { runner: 'bun', addRun: false };
  if (/^node\b.*\s--test\b/u.test(body)) {
    const bodyWords = commandWords(body);
    if (!bodyWords || bodyWords[0] !== 'node') return null;
    const bodyArgs = bodyWords.slice(1);
    if (bodyArgs.includes('--') || nodePositionalArgs(bodyArgs).length > 0) return null;
    return { runner: 'node', addRun: false };
  }
  return null;
}

function hasLoopAroundSpawn(stripped: string): boolean {
  const spawnPattern = /\b(?:Bun\.spawn(?:Sync)?|spawnSync|spawn|execFileSync|execFile)\s*\(/gu;
  const spawns = [...stripped.matchAll(spawnPattern)];
  if (spawns.length !== 1) return true;
  const spawnIdx = spawns[0]!.index!;
  // Check if any `for (...) {` or `while (...) {` block encloses `spawnIdx`.
  const loopPattern = /\b(?:for|while)\s*\(/gu;
  for (const match of stripped.matchAll(loopPattern)) {
    const start = match.index!;
    if (start > spawnIdx) break;
    // Walk past the (...) condition and then match the {...} block if braced.
    let i = start + match[0].length;
    let parens = 1;
    while (i < stripped.length && parens > 0) {
      if (stripped[i] === '(') parens += 1;
      else if (stripped[i] === ')') parens -= 1;
      i += 1;
    }
    while (i < stripped.length && /\s/u.test(stripped[i]!)) i += 1;
    if (stripped[i] !== '{') continue;
    let depth = 1;
    i += 1;
    while (i < stripped.length && depth > 0) {
      if (stripped[i] === '{') depth += 1;
      else if (stripped[i] === '}') depth -= 1;
      if (i === spawnIdx && depth > 0) return true;
      i += 1;
    }
  }
  // Reject if the spawn sits inside a named helper function called more than once (multi-phase runner).
  const fnPattern = /\bfunction\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/gu;
  for (const match of stripped.matchAll(fnPattern)) {
    const fnName = match[1]!;
    const start = match.index!;
    if (start > spawnIdx) break;
    const openBrace = stripped.indexOf('{', start + match[0].length);
    if (openBrace === -1 || openBrace > spawnIdx) continue;
    let depth = 1;
    let i = openBrace + 1;
    let containsSpawn = false;
    while (i < stripped.length && depth > 0) {
      if (stripped[i] === '{') depth += 1;
      else if (stripped[i] === '}') depth -= 1;
      if (i === spawnIdx && depth > 0) containsSpawn = true;
      i += 1;
    }
    if (containsSpawn) {
      const calls = [...stripped.matchAll(new RegExp(`\\b${fnName}\\s*\\(`, 'gu'))];
      // Declaration + 1 call = 2 occurrences; >= 3 means called multiple times.
      if (calls.length >= 3) return true;
    }
  }
  return false;
}

function inspectJsWrapper(
  text: string,
  resolvedPath: string,
  paths: readonly string[],
  read: PresetProject['read'],
  allowedDeps: ReadonlySet<string>,
): ForwardedLauncher | null {
  const stripped = stripJsComments(text);
  if (hasLoopAroundSpawn(stripped)) return null;
  // Require explicit CLI argument forwarding.
  const directArgv = /\.\.\.\s*process\.argv\.slice\(\s*2\s*\)/u.test(stripped);
  const aliasMatch =
    /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*process\.argv\.slice\(\s*2\s*\)/u.exec(
      stripped,
    );
  const aliasedArgv =
    aliasMatch !== null && new RegExp(`\\.\\.\\.\\s*${aliasMatch[1]}\\b`, 'u').test(stripped);
  const yargsForward =
    /['"]unknown-options-as-args['"]\s*:\s*true/u.test(stripped) &&
    /\.\.\.\s*argv\._\b/u.test(stripped);
  if (!directArgv && !aliasedArgv && !yargsForward) return null;

  // Reject wrappers that unconditionally hardcode a reporter or outputFile.
  if (
    /['"]--(?:reporter|outputFile|test-reporter|watch)(?:=|['"])/u.test(stripped) &&
    !yargsForward
  ) {
    return null;
  }

  // Detect directly referenced runner entrypoints.
  if (
    allowedDeps.has('vitest') &&
    (/(?:vitest\/vitest\.mjs|vitest\/dist\/cli\.js)/u.test(stripped) ||
      (/require\.resolve\(\s*['"]vitest\/package\.json['"]\s*\)/u.test(stripped) &&
        /['"]vitest\.mjs['"]/u.test(stripped)))
  ) {
    const alreadyRun = /['"](?:run|--run)['"]/u.test(stripped);
    return { runner: 'vitest', addRun: !alreadyRun };
  }
  if (allowedDeps.has('jest') && /(?:jest\/bin\/jest|jest-cli\/bin\/jest)/u.test(stripped)) {
    return { runner: 'jest', addRun: false };
  }
  if (allowedDeps.has('mocha') && /mocha\/bin\/mocha/u.test(stripped)) {
    return { runner: 'mocha', addRun: false };
  }

  // Follow one tracked local JS shim (e.g. `./scripts/jest/jest.js` -> `require('jest-cli/bin/jest')`).
  const shimMatches = stripped.matchAll(/['"](\.\/[^'"\r\n]+\.[cm]?js)['"]/gu);
  for (const match of shimMatches) {
    const candidate =
      resolveTrackedScript(match[1]!, '.', paths) ??
      resolveTrackedScript(match[1]!, posix.dirname(resolvedPath), paths);
    if (!candidate) continue;
    const shimText = read(candidate);
    if (!shimText || shimText.length > 4096) continue;
    const shimClean = stripJsComments(shimText);
    if (
      allowedDeps.has('jest') &&
      /\brequire\(\s*['"](?:jest-cli\/bin\/jest|jest\/bin\/jest)['"]\s*\)/u.test(shimClean)
    ) {
      return { runner: 'jest', addRun: false };
    }
    if (
      allowedDeps.has('vitest') &&
      /\b(?:require|import)\(\s*['"](?:vitest\/vitest\.mjs|vitest\/dist\/cli\.js)['"]\s*\)/u.test(
        shimClean,
      )
    ) {
      return { runner: 'vitest', addRun: !/['"](?:run|--run)['"]/u.test(stripped) };
    }
    if (
      allowedDeps.has('mocha') &&
      /\brequire\(\s*['"]mocha\/bin\/mocha(?:\.js)?['"]\s*\)/u.test(shimClean)
    ) {
      return { runner: 'mocha', addRun: false };
    }
  }
  return null;
}

export function inspectForwardingLauncherLink(
  linkText: string,
  scope: string,
  paths: readonly string[],
  read: PresetProject['read'],
  allowedDeps: ReadonlySet<string>,
): ForwardedLauncher | null {
  const words = commandWords(linkText);
  if (!words || words.length === 0) return null;
  // Do not drop env vars standing in front of an inline link.
  if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[0]!) || words[0] === 'cross-env') return null;
  let scriptArg: string | null = null;
  let scriptIdx = -1;
  if (words[0] === 'node' || words[0] === 'bun') {
    let i = 1;
    if (words[0] === 'bun' && words[1] === 'run') i = 2;
    while (i < words.length && words[i]!.startsWith('-')) {
      if (words[i] === '-e' || words[i] === '--eval' || words[i] === '--run') return null;
      i += 1;
    }
    scriptArg = words[i] ?? null;
    scriptIdx = i;
  } else if (words[0] === 'bash' || words[0] === 'sh') {
    scriptArg = words[1] ?? null;
    scriptIdx = 1;
  } else if (words[0]!.includes('/')) {
    scriptArg = words[0]!;
    scriptIdx = 0;
  }
  if (!scriptArg) return null;
  const trailingArgs = scriptIdx >= 0 ? words.slice(scriptIdx + 1) : [];
  if (
    trailingArgs.some((arg) =>
      /^(?:--reporter(?:=|$)|-R$|--outputFile(?:=|$)|--test-reporter(?:-destination)?(?:=|$)|--watch(?:All)?(?:=|$))/u.test(
        arg,
      ),
    )
  ) {
    return null;
  }
  const resolved = resolveTrackedScript(scriptArg, scope, paths);
  if (!resolved) return null;
  const text = read(resolved);
  if (!text || text.length > MAX_WRAPPER_BYTES) return null;
  let forwarded: ForwardedLauncher | null = null;
  if (resolved.endsWith('.sh') || /^#!.*\b(?:ba|da|z|a|k)?sh\b/u.test(text)) {
    forwarded = inspectShellWrapper(text, allowedDeps);
  } else if (/\.[cm]?[jt]sx?$/iu.test(resolved)) {
    forwarded = inspectJsWrapper(text, resolved, paths, read, allowedDeps);
  }
  if (!forwarded) return null;
  // Node ignores trailing `--test-reporter` flags when positional test files or `--` precede them.
  if (
    forwarded.runner === 'node' &&
    (trailingArgs.includes('--') || nodePositionalArgs(trailingArgs).length > 0)
  ) {
    return null;
  }
  return forwarded;
}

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

  // Case 1a: `./node_modules/(mocha|jest|vitest)/bin/...` invoked directly (e.g. apocas/dockerode).
  const nmMatch =
    /^(?:\.\/)?node_modules\/(mocha|jest|vitest)\/(?:bin\/[^/]+|vitest\.mjs|dist\/cli\.js)$/u.exec(
      words[0]!.replaceAll('\\', '/'),
    );
  if (nmMatch) {
    const runner = nmMatch[1] as 'mocha' | 'jest' | 'vitest';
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

export function buildRefusalAdvice(input: RefusalAdviceInput): string | null {
  if (/Plug'n'Play/u.test(input.refusal)) return null;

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
