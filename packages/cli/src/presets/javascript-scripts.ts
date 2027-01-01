// Script, chain, wrapper, and task-runner analysis for the JavaScript preset
// (`docs/technologies/javascript.md`). Determines which known runner a script ends with, expands
// deterministic `&&` chains, `npm-run-all`, `turbo`, `lage`, and `pnpm -r`/`--filter`, and refuses
// contradicting flags, build/check links, dynamic filters, and unhandled orchestrators by name.
import { posix } from 'node:path';
import { commandWords } from '../commands/command-line.ts';
import { shellWord } from '../shell-word.ts';
import {
  inspectForwardingLauncherLink,
  lernaPackagesMatchWorkspaces,
  nodePositionalArgs,
  parseDirectNodeModulesRunner,
  resolveWorkspaceGraphFilter,
  runsNodeTests,
  stripBuiltinNodeTestReporter,
} from './javascript-dispatch.ts';
import {
  MOCHA_BUILTIN_REPORTERS,
  OWN_LAUNCHER_REFUSAL,
  RUNNER_MENTION,
  UNSUPPORTED_RUNNERS,
  globToRegExp,
  isRealTestScript,
  manifestPath,
  readManifest,
  refuse,
  scriptsOf,
  splitFlag,
  type PlannedTarget,
  type ScriptContext,
  type ScriptFilter,
  type TaskRunnerSpec,
  type TestRunner,
  type WorkspaceMember,
} from './javascript-project.ts';

const LINT_FIX_TOOL = /^(?:eslint|oxlint|stylelint)$/u;
const READONLY_CHECK_TOOL =
  /^(?:svelte-check|cspell|knip|sherif|publint|attw|depcheck|markdownlint(?:-cli2?)?|size-limit|lockfile-lint|ls-lint|commitlint|secretlint)$/u;
const BUILD_TOOL =
  /^(?:tsup|tsdown|esbuild|rollup|rolldown|webpack|parcel|swc|babel|rimraf|graphql-codegen|sass|postcss|terser|unbuild|pkgroll|microbundle|wireit|shx|cpy|copyfiles|del-cli|mkdirp)$/u;
const NON_TEST_TASK =
  /^(?:build|compile|bundle|dist|clean|codegen|generate|typecheck|type-check|check-types|lint|format|fmt)(?:[:_-].*)?$/u;

const BUILTIN_COMMANDS = new Set([
  'jest',
  'vitest',
  'playwright',
  'mocha',
  'vp',
  'node',
  'bun',
  'test',
  'run',
  'exec',
  'x',
  'dlx',
  'turbo',
  'lage',
  'nx',
  'cross-env',
  'dotenv',
  'npm-run-all',
  'npm-run-all2',
  'run-s',
  'run-p',
  ...UNSUPPORTED_RUNNERS,
]);

const CONFLICTS: Record<TestRunner, RegExp> = {
  node: /^--(?:watch|inspect(?:-brk)?(?:=.*)?|debug(?:-brk)?(?:=.*)?|test-reporter(?:-destination)?(?:=.*)?)$/u,
  bun: /^(?:--watch|--inspect(?:-brk)?(?:=.*)?|--debug(?:-brk)?(?:=.*)?|-u|--update-snapshots|--reporter(?:-outfile)?(?:=.*)?)$/u,
  jest: /^(?:--watch|--watchAll|--inspect(?:-brk)?(?:=.*)?|--debug(?:-brk)?(?:=.*)?|-u|--updateSnapshot|--outputFile(?:=.*)?|--testResultsProcessor(?:=.*)?|-b|--bail(?:=(?!false$|0$).*)?)$/u,
  vitest:
    /^(?:--watch(?:=true)?|--watchAll|--ui|--open|--inspect(?:-brk)?(?:=.*)?|--debug(?:-brk)?(?:=.*)?|-u|--update(?:=.*)?|--updateSnapshot|--outputFile(?:=.*)?)$/u,
  playwright:
    /^(?:--ui|--headed|--debug(?:=.*)?|--watch|--inspect(?:-brk)?(?:=.*)?|-u|--last-failed|--output(?:=.*)?|--reporter(?:=.*)?|--update-snapshots(?:=(?!none$).*)?)$/u,
  mocha:
    /^(?:--|-w|--watch(?:=true)?|--watch-files(?:=.*)?|--watch-ignore(?:=.*)?|--inspect(?:-brk)?(?:=.*)?|--debug(?:-brk)?(?:=.*)?|--dry-run|--list-interfaces|--list-reporters|--pass-on-failing-test-suite|-O|--reporter-options?(?:=.*)?)$/u,
};

export const DEV_FLAG =
  /^(?:watch|inspect|-w|--watch(?:=true)?|--watchAll|--ui|--open|--headed|--debug(?:=.*)?|--debug-brk(?:=.*)?|--inspect(?:=.*)?|--inspect-brk(?:=.*)?|-u|--update(?:=.*)?|--updateSnapshot|--update-snapshots(?:=(?!none$).*)?)$/u;

const TASK_BOOL_FLAG =
  /^-(?:s|p|i|v|W)$|^--(?:continue|parallel|no-cache|force|no-daemon|if-present|silent|recursive|no-bail|stream|worktree|no-prefix|no-sort|no-progress)$/u;
const TASK_VALUE_FLAG =
  /^-j$|^--(?:concurrency|output-logs|log-order|ui|env-mode|loglevel|npm-client)$/u;
const FILTER_FLAG = /^-F$|^--(?:filter|scope|to|ignore)$/u;

export { nodePositionalArgs };

export function splitAndChain(script: string): string[] | null {
  const parts: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < script.length; index += 1) {
    const ch = script[index]!;
    if (quote) {
      if (quote === '"' && (ch === '$' || ch === '`')) return null;
      current += ch;
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
    } else if (ch === '&' && script[index + 1] === '&') {
      if (!current.trim()) return null;
      parts.push(current.trim());
      current = '';
      index += 1;
    } else if (/[|&;<>$`()\r\n]/u.test(ch)) {
      return null;
    } else {
      current += ch;
    }
  }
  return quote === null && current.trim() ? [...parts, current.trim()] : null;
}

function stripExecutor(words: readonly string[]): readonly string[] {
  if (words[0] === 'bun' && words[1] === 'x') return words.slice(2);
  if (!['npx', 'yarn', 'pnpm', 'bunx'].includes(words[0] ?? '')) return words;
  let index = 1;
  while (
    index < words.length &&
    ['--no-install', 'exec', '-s', '--silent'].includes(words[index]!)
  ) {
    index += 1;
  }
  if (
    (words[0] === 'pnpm' || words[0] === 'yarn') &&
    words[index] === 'run' &&
    /^(?:jest|vitest|playwright|mocha|vp)$/u.test(words[index + 1] ?? '')
  ) {
    index += 1;
  }
  return words.slice(index);
}

function stripCoverageTokens(inner: readonly string[]): readonly string[] | null {
  if (inner[0] !== 'nyc' && inner[0] !== 'c8') return null;
  let index = 1;
  while (index < inner.length) {
    const token = inner[index]!;
    if (token === '--') {
      index += 1;
      break;
    }
    if (!token.startsWith('-')) break;
    const [flag, inline] = splitFlag(token);
    if (
      inline === undefined &&
      /^-(?:r|-reporter|o|-report-dir|-reports-dir|t|-temp-dir|-temp-directory|n|-include|x|-exclude|e|-extension|i|-require|-cwd|-config|-nycrc-path|-src|-lines|-branches|-functions|-statements|-watermarks|-wrapper-length)$/u.test(
        flag,
      )
    ) {
      index += 2;
    } else {
      index += 1;
    }
  }
  const remainder = inner.slice(index);
  return remainder.length > 0 ? remainder : null;
}

function isDirectOrEnvRunner(tokens: readonly string[]): boolean {
  let index = 0;
  while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(tokens[index]!)) index += 1;
  let current = stripExecutor(tokens.slice(index));
  if (current[0] === 'cross-env') {
    let arg = 1;
    while (arg < current.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(current[arg]!)) arg += 1;
    current = stripExecutor(current.slice(current[arg] === '--' ? arg + 1 : arg));
  }
  const tool = current[0] ?? '';
  return (
    tool === 'mocha' ||
    tool === 'jest' ||
    tool === 'vitest' ||
    tool === 'playwright' ||
    (tool === 'vp' && current[1] === 'test') ||
    (tool === 'bun' && current[1] === 'test') ||
    (tool === 'node' && runsNodeTests(current.slice(1)))
  );
}

function managerName(tool: string): string {
  return /^p?npm\.cmd$/iu.test(tool) ? tool.slice(0, -4).toLowerCase() : tool;
}

function unwrapCommand(words: readonly string[]) {
  let index = 0;
  while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[index]!)) index += 1;
  let wrapped = index > 0;
  let rest = words.slice(index);
  for (let step = 0; step < 3; step += 1) {
    if (rest.length) rest[0] = managerName(rest[0]!);
    const inner = stripExecutor(rest);
    if (inner[0] === 'cross-env-shell') return { rest: [] as string[], wrapped: true, shell: true };
    if (inner[0] === 'cross-env') {
      let arg = 1;
      while (arg < inner.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(inner[arg]!)) arg += 1;
      rest = inner.slice(inner[arg] === '--' ? arg + 1 : arg);
      wrapped = true;
    } else if (inner[0] === 'dotenv' || inner[0] === 'dotenv-cli') {
      const separator = inner.indexOf('--');
      if (separator === -1) return { rest: [] as string[], wrapped: true, shell: false };
      rest = inner.slice(separator + 1);
      wrapped = true;
    } else if (inner[0] === 'nyc' || inner[0] === 'c8') {
      const after = stripCoverageTokens(inner);
      if (!after || !isDirectOrEnvRunner(after)) break;
      rest = [...after];
      wrapped = true;
    } else {
      break;
    }
  }
  return { rest, wrapped, shell: false };
}

function followScriptHopWords(
  words: readonly string[],
  selfKey: string,
  scripts: Readonly<Record<string, string>>,
) {
  if (words.length < 2) return null;
  const [, second, third] = words;
  const first = managerName(words[0]!);
  const isRun =
    (first === 'node' && second === '--run') ||
    (/^(?:npm|pnpm|yarn|bun)$/u.test(first) && second === 'run');
  const key = isRun
    ? third
    : second === 'test' && /^(?:npm|pnpm|yarn)$/u.test(first)
      ? 'test'
      : /^(?:pnpm|yarn|bun)$/u.test(first)
        ? second
        : undefined;
  if (
    !key ||
    key.startsWith('-') ||
    key === selfKey ||
    (!isRun && (key !== 'test' || first === 'bun') && BUILTIN_COMMANDS.has(key)) ||
    !Object.hasOwn(scripts, key)
  ) {
    return null;
  }
  const rest = words.slice(isRun ? 3 : 2);
  if (
    rest.some((token) =>
      /^-(?:ws|w|r|F|C)$|^--(?:workspaces|workspace|recursive|filter|prefix|dir|cwd)(?:=|$)/u.test(
        token,
      ),
    )
  ) {
    return null;
  }
  const hasDashDash = rest.includes('--');
  return {
    key,
    value: scripts[key]!,
    extra: rest[0] === '--' ? rest.slice(1) : rest,
    pm: first,
    hasDashDash,
  };
}

export function followScriptHop(
  link: string,
  selfKey: string,
  scripts: Readonly<Record<string, string>>,
) {
  const words = commandWords(link);
  return words ? followScriptHopWords(words, selfKey, scripts) : null;
}

export function followWrappedScriptHop(
  link: string,
  selfKey: string,
  scripts: Readonly<Record<string, string>>,
) {
  const words = commandWords(link);
  if (!words) return null;
  const { rest, wrapped, shell } = unwrapCommand(words);
  if (!wrapped || shell) return null;
  return followScriptHopWords(rest, selfKey, scripts);
}

function toFilter(raw: string, negated = false): ScriptFilter {
  if (negated) return { negated: true, expr: raw };
  return raw.startsWith('!')
    ? { negated: true, expr: raw.slice(1) }
    : { negated: false, expr: raw };
}

function followWorkspaceRootHop(
  link: string,
  scope: string,
  ctx: ScriptContext,
): { readonly key: string; readonly value: string; readonly extra: readonly string[] } | null {
  if (scope === '.') return null;
  const words = commandWords(link);
  if (!words || managerName(words[0] ?? '') !== 'pnpm') return null;
  let index = 1;
  let hasRootFlag = false;
  while (index < words.length && words[index]!.startsWith('-')) {
    const token = words[index]!;
    if (token === '-w' || token === '--workspace-root') {
      hasRootFlag = true;
      index += 1;
    } else if (token === '-s' || token === '--silent') {
      index += 1;
    } else {
      return null;
    }
  }
  if (words[index] === 'run') {
    index += 1;
    while (index < words.length && (words[index] === '-w' || words[index] === '--workspace-root')) {
      hasRootFlag = true;
      index += 1;
    }
  }
  if (!hasRootFlag) return null;
  const key = words[index];
  if (!key || key.startsWith('-') || !Object.hasOwn(ctx.rootScripts, key)) return null;
  const rest = words.slice(index + 1);
  return { key, value: ctx.rootScripts[key]!, extra: rest[0] === '--' ? rest.slice(1) : rest };
}

function followPrefixHop(
  link: string,
  ctx: ScriptContext,
): {
  readonly folder: string;
  readonly key: string;
  readonly value: string;
  readonly scripts: Readonly<Record<string, string>>;
  readonly extra: readonly string[];
} | null {
  if (!ctx.read || !ctx.paths) return null;
  const words = commandWords(link);
  if (!words) return null;
  const pm = managerName(words[0] ?? '');
  if (pm !== 'npm' && pm !== 'pnpm' && pm !== 'bun') return null;
  let prefix: string | null = null;
  const remaining: string[] = [];
  for (let index = 1; index < words.length; index += 1) {
    const token = words[index]!;
    if (token === '--') {
      remaining.push(...words.slice(index));
      break;
    }
    if (pm === 'npm' && token === '--prefix') {
      prefix = words[++index] ?? null;
    } else if (pm === 'npm' && token.startsWith('--prefix=')) {
      prefix = token.slice('--prefix='.length);
    } else if (pm === 'pnpm' && (token === '--dir' || token === '-C')) {
      prefix = words[++index] ?? null;
    } else if (pm === 'pnpm' && (token.startsWith('--dir=') || token.startsWith('-C='))) {
      prefix = token.slice(token.indexOf('=') + 1);
    } else if (pm === 'bun' && token === '--cwd') {
      prefix = words[++index] ?? null;
    } else if (pm === 'bun' && token.startsWith('--cwd=')) {
      prefix = token.slice('--cwd='.length);
    } else if (token === '-s' || token === '--silent' || token === '--if-present') {
      continue;
    } else {
      remaining.push(token);
    }
  }
  if (!prefix) return null;
  const folder = posix.normalize(prefix.replaceAll('\\', '/')).replace(/\/+$/u, '');
  if (!folder || folder === '.' || folder.startsWith('/') || folder.startsWith('..')) return null;
  const pkgPath = `${folder}/package.json`;
  if (!ctx.paths.includes(pkgPath)) return null;
  const manifest = readManifest(ctx.read, pkgPath);
  if (!manifest) return null;
  const scripts = scriptsOf(manifest);
  const isRun = remaining[0] === 'run';
  const key = isRun
    ? remaining[1]
    : remaining[0] === 'test' || pm === 'pnpm'
      ? remaining[0]
      : undefined;
  if (!key || !Object.hasOwn(scripts, key)) return null;
  const rest = remaining.slice(isRun ? 2 : 1);
  return {
    folder,
    key,
    value: scripts[key]!,
    scripts,
    extra: rest[0] === '--' ? rest.slice(1) : rest,
  };
}

function unsupportedOrchestrator(words: readonly string[]): string | null {
  const inner = stripExecutor(words);
  if (inner[0] === 'nx') return 'nx';
  if (inner[0] === 'lerna') return 'lerna';
  if (inner[0] === 'rush') return 'rush';
  if (words[0] === 'yarn' && (words[1] === 'workspace' || words[1] === 'workspaces')) {
    return `yarn ${words[1]}`;
  }
  return null;
}

function parseTaskRunner(rest: readonly string[]): TaskRunnerSpec | null {
  const separator = rest.indexOf('--');
  const raw = separator === -1 ? rest : rest.slice(0, separator);
  const passthrough = separator === -1 ? [] : [...rest.slice(separator + 1)];
  const tokens =
    raw[0] === 'pnpm' || raw[0] === 'npm' || raw[0] === 'bun' ? raw : stripExecutor(raw);
  const tool = tokens[0];
  if (
    tool !== 'turbo' &&
    tool !== 'lage' &&
    tool !== 'pnpm' &&
    tool !== 'npm' &&
    tool !== 'bun' &&
    tool !== 'lerna' &&
    tool !== 'vp'
  ) {
    return null;
  }
  if ((tool === 'lerna' || tool === 'vp') && tokens[1] !== 'run') return null;

  let index =
    (tool === 'turbo' || tool === 'lage' || tool === 'bun' || tool === 'lerna' || tool === 'vp') &&
    tokens[1] === 'run'
      ? 2
      : 1;
  const tasks: string[] = [];
  const filters: ScriptFilter[] = [];
  const positional: string[] = [];
  let recursive = tool === 'lerna';
  let unsupportedFlag: string | undefined;

  for (; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const [flag, inlineValue] = splitFlag(token);
    if (
      flag === '--affected' ||
      flag === '--since' ||
      flag === '--include-dependencies' ||
      flag === '--include-dependents' ||
      flag === '--include-merged-tags'
    ) {
      unsupportedFlag = token;
      break;
    }
    if ((tool === 'pnpm' || tool === 'vp') && (flag === '-r' || flag === '--recursive')) {
      recursive = true;
    } else if (tool === 'npm' && (flag === '-ws' || flag === '--workspaces')) {
      recursive = true;
    } else if (tool === 'npm' && (flag === '-w' || flag === '--workspace')) {
      const value = inlineValue ?? tokens[++index];
      if (!value) return null;
      filters.push(toFilter(value, false));
    } else if (FILTER_FLAG.test(flag)) {
      const value = inlineValue ?? tokens[++index];
      if (!value) return null;
      filters.push(toFilter(value, flag === '--ignore'));
    } else if (flag === '--parallel') {
      if (!inlineValue && /^\d+$/u.test(tokens[index + 1] ?? '')) index += 1;
    } else if (TASK_BOOL_FLAG.test(flag)) {
      continue;
    } else if (TASK_VALUE_FLAG.test(flag)) {
      if (!inlineValue) index += 1;
    } else if (token.startsWith('-')) {
      unsupportedFlag = token;
      break;
    } else {
      (tool === 'pnpm' || tool === 'npm' || tool === 'bun' || tool === 'lerna' || tool === 'vp'
        ? positional
        : tasks
      ).push(token);
    }
  }

  if (tool === 'turbo' || tool === 'lage') {
    return tasks.length || unsupportedFlag
      ? { tool, tasks, filters, passthrough, unsupportedFlag }
      : null;
  }
  if (tool === 'bun' && !filters.length) return null;
  if (!recursive && !filters.length) return null;
  if (unsupportedFlag && (tool === 'lerna' || tool === 'vp')) {
    return { tool, tasks, filters, passthrough, unsupportedFlag };
  }
  const taskIndex = positional[0] === 'run' ? 1 : 0;
  const task = positional[taskIndex];
  return task && task !== 'exec' && task !== 'dlx'
    ? {
        tool,
        tasks: [task],
        filters,
        passthrough: [...positional.slice(taskIndex + 1), ...passthrough],
        unsupportedFlag,
      }
    : null;
}

function expandPnpmScriptRegex(
  rest: readonly string[],
  selfKey: string,
  scripts: Readonly<Record<string, string>>,
): {
  readonly pattern: string;
  readonly keys: readonly string[];
  readonly extra: readonly string[];
} | null {
  if (rest[0] !== 'pnpm') return null;
  let index = 1;
  while (index < rest.length && (rest[index] === '-s' || rest[index] === '--silent')) index += 1;
  if (rest[index] === 'run') index += 1;
  const token = rest[index];
  if (!token) return null;
  const match = /^\/(.+)\/$/u.exec(token);
  if (!match) return null;
  const [, body] = match;
  if (!body || body.length > 128 || /(?:[+*]|\{\d+,?\d*\})\s*\)\s*[+*{]/u.test(body)) {
    return null;
  }
  const restArgs = rest.slice(index + 1);
  if (restArgs.some((arg) => /^-(?:r|F|C)$|^--(?:recursive|filter|dir)(?:=|$)/u.test(arg))) {
    return null;
  }
  let regex: RegExp;
  try {
    regex = new RegExp(body);
  } catch {
    return null;
  }
  const keys = Object.keys(scripts)
    .sort()
    .filter((key) => key !== selfKey && regex.test(key));
  const extra = restArgs[0] === '--' ? restArgs.slice(1) : restArgs;
  return { pattern: token, keys, extra };
}

function inspectMochaConflict(args: readonly string[]): string | null {
  if (args[0] === 'inspect') return 'inspect';
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (CONFLICTS.mocha.test(arg)) return arg;
    const [flag, inlineValue] = splitFlag(arg);
    if (flag === '--reporter' || flag === '-R') {
      const reporter = inlineValue ?? args[index + 1];
      if (!reporter || reporter.startsWith('-')) return arg;
      if (!MOCHA_BUILTIN_REPORTERS.has(reporter.toLowerCase())) {
        return inlineValue !== undefined ? arg : `${flag} ${reporter}`;
      }
      if (inlineValue === undefined) index += 1;
    }
  }
  return null;
}

/** Strips Mocha's built-in display reporter flags so equivalent reporter variants compare equal. */
export function normalizeMochaArgs(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    const [flag, inlineValue] = splitFlag(arg);
    if (flag === '--reporter' || flag === '-R') {
      if (inlineValue === undefined) index += 1;
      continue;
    }
    out.push(arg);
  }
  return out;
}

const MOCHA_VALUE_FLAG =
  /^-(?:r|-require|R|-reporter|O|-reporter-option|-reporter-options|t|-timeout|s|-slow|g|-grep|f|-fgrep|u|-ui|j|-jobs|-config|-spec|-file|-extension|-node-option|-retries|-globals|-ignore|-exclude|-loader|-import|-package)$/u;

function parseMochaSpecInfo(args: readonly string[]) {
  const positionals: string[] = [];
  const extensions: string[] = [];
  const loaders: string[] = [];
  let hasNarrowingFilter = false;
  let hasSpecOrFileFlag = false;
  let recursive = false;
  let noConfig = false;
  let config: string | null = null;
  let ui: string | null = null;
  let pkg: string | null = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.startsWith('-')) {
      const [flag, inline] = splitFlag(arg);
      if (flag === '--recursive') recursive = true;
      if (flag === '--no-config') noConfig = true;
      if (flag === '--config') config = inline ?? args[index + 1] ?? null;
      if (flag === '--extension') {
        const val = inline ?? args[index + 1];
        if (val) {
          for (const ext of val.split(',')) {
            const clean = ext.trim().replace(/^\./u, '').toLowerCase();
            if (clean) extensions.push(clean);
          }
        }
      }
      if (/^-(?:r|-require|-import|-loader)$/u.test(flag)) {
        const val = inline ?? args[index + 1];
        if (val) loaders.push(`${flag === '-r' ? '--require' : flag}=${val}`);
      }
      if (flag === '-u' || flag === '--ui') ui = inline ?? args[index + 1] ?? null;
      if (flag === '--package') pkg = inline ?? args[index + 1] ?? null;
      if (/^-(?:g|-grep|f|-fgrep|i|-invert|-exclude|-ignore)$/u.test(flag)) {
        hasNarrowingFilter = true;
      }
      if (/^--(?:spec|file)$/u.test(flag)) {
        hasSpecOrFileFlag = true;
      }
      if (inline === undefined && MOCHA_VALUE_FLAG.test(flag)) index += 1;
      continue;
    }
    positionals.push(arg.replace(/^\.\//u, '').replace(/\/+$/u, ''));
  }
  return {
    positionals,
    extensions: [...new Set(extensions)].sort(),
    loaders: [...new Set(loaders)].sort(),
    ui,
    pkg,
    hasNarrowingFilter,
    hasSpecOrFileFlag,
    recursive,
    noConfig,
    config,
  };
}

/**
 * Whether an already-planned Mocha command runs every test file that a candidate Mocha command runs.
 * Exact normalized-argument matches always count; otherwise an unfiltered existing command covers a
 * candidate on the same config, extensions, and loaders when every candidate spec path is included
 * in the existing spec paths (including when the candidate narrows with `--grep`, `--fgrep`,
 * `--invert`, or `--exclude`).
 */
export function mochaCovers(
  existingArgs: readonly string[],
  existingConfig: string | undefined,
  candidateArgs: readonly string[],
): boolean {
  const existNorm = normalizeMochaArgs(existingArgs).join('\0');
  const candNorm = normalizeMochaArgs(candidateArgs).join('\0');
  if (existNorm === candNorm) return true;
  const exist = parseMochaSpecInfo(existingArgs);
  const cand = parseMochaSpecInfo(candidateArgs);
  if (exist.hasNarrowingFilter || exist.hasSpecOrFileFlag || cand.hasSpecOrFileFlag) return false;
  if (cand.recursive && !exist.recursive) return false;
  if (exist.noConfig !== cand.noConfig) return false;
  const existCfg = exist.config ?? existingConfig ?? null;
  if (cand.config !== null && cand.config !== existCfg) return false;
  if (cand.config === null && exist.config !== null) return false;
  if (exist.extensions.join('\0') !== cand.extensions.join('\0')) return false;
  if (cand.loaders.some((loader) => !exist.loaders.includes(loader))) return false;
  if (exist.ui !== cand.ui || exist.pkg !== cand.pkg) return false;
  if (exist.positionals.length === 0 && cand.positionals.length === 0) {
    return cand.hasNarrowingFilter;
  }
  if (exist.positionals.length === 0 || cand.positionals.length === 0) return false;
  return cand.positionals.every((path) => exist.positionals.includes(path));
}

/** A separate script can keep the build and insert Node's reporters before the file arguments. */
export function nodeBuildScript(scripts: Readonly<Record<string, string>>): string | null {
  const test = scripts['test'];
  if (
    !test ||
    scripts['posttest'] ||
    ['test:temrax', 'pretest:temrax', 'posttest:temrax'].some((key) => Object.hasOwn(scripts, key))
  )
    return null;
  const pretest = scripts['pretest'];
  const steps = splitAndChain(pretest ? `${pretest} && ${test}` : test);
  if (!steps || steps.length < 2) return null;
  const last = steps.pop()!;
  const parsed = inspectScriptLink(last);
  if (
    parsed.kind !== 'runner' ||
    parsed.runner !== 'node' ||
    parsed.wrapped ||
    parsed.conflict ||
    !parsed.nodePositional ||
    hasDanglingValueFlag(parsed.args) ||
    !/^node\s/u.test(last) ||
    !steps.every((step) => !step.includes('#') && isBuildOrCheckScript(step, 'test', scripts)) ||
    steps.every((step) => isPureCheckLink(step, 'test', scripts))
  )
    return null;

  // Keep the original quoting, including quoted globs. Never insert inside an option value.
  const flag = /\s--test(?=\s|$)/u;
  const index = last.search(flag);
  if (index < 0 || !commandWords(last.slice(0, index))) return null;
  const reported = last.replace(
    flag,
    '$& --test-reporter=junit --test-reporter-destination=temrax-report.xml',
  );
  return [...steps, reported].join(' && ');
}

/** Whether a secondary script only runs build/check tools (never skipped silently; reported under `notRun`). */
export function isBuildOrCheckScript(
  value: string,
  selfKey: string,
  scripts: Readonly<Record<string, string>>,
  depth = 0,
): boolean {
  if (depth > 2 || RUNNER_MENTION.test(value)) return false;
  const links = splitAndChain(value);
  if (!links) return false;
  return links.every((raw) => {
    const hop = followScriptHop(raw, selfKey, scripts);
    if (hop) return isBuildOrCheckScript(hop.value, hop.key, scripts, depth + 1);
    const parsed = inspectScriptLink(raw);
    if (parsed.kind === 'check') return true;
    if (parsed.kind === 'run-all') {
      const expanded = expandRunAll(parsed.rest, selfKey, scripts);
      return Boolean(
        expanded &&
        expanded.every((name) =>
          isBuildOrCheckScript(scripts[name] ?? '', name, scripts, depth + 1),
        ),
      );
    }
    return false;
  });
}

export function expandRunAll(
  rest: readonly string[],
  selfKey: string,
  scripts: Readonly<Record<string, string>>,
): string[] | null {
  const tokens = stripExecutor(rest);
  const keys = Object.keys(scripts).sort();
  const expanded: string[] = [];
  for (let index = 1; index < tokens.length && tokens[index] !== '--'; index += 1) {
    const token = tokens[index]!;
    if (/^--(?:max-parallel|npm-path|node-path)$/u.test(token)) {
      index += 1;
      continue;
    }
    if (token.startsWith('-')) continue;
    const pattern = token.includes('*')
      ? new RegExp(`^${token.replace(/[\\^$.+?()[\]{}|]/gu, '\\$&').replace(/\*/gu, '.*')}$`, 'u')
      : null;
    const hits = pattern
      ? keys.filter((key) => key !== selfKey && pattern.test(key))
      : token !== selfKey && Object.hasOwn(scripts, token)
        ? [token]
        : [];
    if (!hits.length) return null;
    for (const hit of hits) if (!expanded.includes(hit)) expanded.push(hit);
  }
  return expanded.length ? expanded : null;
}

function matchMemberName(member: WorkspaceMember, expr: string): boolean {
  if (!member.name) return false;
  if (!expr.includes('*')) return member.name === expr;
  const pattern = new RegExp(
    `^${expr.replace(/[\\^$.+?()[\]{}|]/gu, '\\$&').replace(/\*+/gu, '.*')}$`,
    'u',
  );
  return pattern.test(member.name);
}

function matchMemberFolder(member: WorkspaceMember, expr: string): boolean {
  const clean = expr.replace(/^\.\/|\/+$/gu, '');
  if (!expr.includes('/') && !expr.includes('*')) {
    return member.folder === clean || posix.basename(member.folder) === clean;
  }
  if (clean.endsWith('/**')) {
    const base = clean.slice(0, -3);
    return member.folder === base || member.folder.startsWith(`${base}/`);
  }
  return globToRegExp(clean).test(member.folder);
}

function matchingFolders(members: readonly WorkspaceMember[], expr: string): ReadonlySet<string> {
  if (!expr.startsWith('./')) {
    const byName = members.filter((member) => matchMemberName(member, expr));
    if (byName.length > 0) return new Set(byName.map((member) => member.folder));
  }
  return new Set(
    members.filter((member) => matchMemberFolder(member, expr)).map((member) => member.folder),
  );
}

function filterMembers(
  members: readonly WorkspaceMember[],
  filters: readonly ScriptFilter[],
): string[] | string {
  const positive: ReadonlySet<string>[] = [];
  const negative: ReadonlySet<string>[] = [];
  for (const filter of filters) {
    let matchedSet: ReadonlySet<string>;
    if (filter.expr.includes('...') || /[\^[\]]/u.test(filter.expr)) {
      const graphSet = resolveWorkspaceGraphFilter(members, filter.expr);
      if (!graphSet) return (filter.negated ? '!' : '') + filter.expr;
      matchedSet = graphSet;
    } else {
      matchedSet = matchingFolders(members, filter.expr);
    }
    if (filter.negated) negative.push(matchedSet);
    else positive.push(matchedSet);
  }
  return members
    .filter(
      (member) =>
        (!positive.length || positive.some((set) => set.has(member.folder))) &&
        !negative.some((set) => set.has(member.folder)),
    )
    .map((member) => member.folder);
}

function inspectCheckCommand(
  words: readonly string[],
): { readonly pure: boolean; readonly label: string } | null {
  const inner = stripExecutor(words);
  const head = inner[0] ?? '';
  const args = inner.slice(1);
  const label = words.join(' ');
  if (head === 'tsc' || head === 'vue-tsc') {
    const hasNoEmit = args.some((arg) => arg === '--noEmit' || arg === '--noEmit=true');
    const hasEmitOrBuild = args.some((arg) =>
      /^(?:-b|--build(?:$|=)|--emitDeclarationOnly(?:$|=)|-d|--declaration(?:$|=))$/u.test(arg),
    );
    return { pure: hasNoEmit && !hasEmitOrBuild, label };
  }
  if (LINT_FIX_TOOL.test(head)) {
    const writes = args.some((arg) => /^--fix(?:$|=|-)|^-o$|^--output-file(?:$|=)/u.test(arg));
    return { pure: !writes, label };
  }
  if (head === 'prettier') {
    const writes = args.some((arg) => arg === '--write' || arg === '-w');
    return { pure: !writes, label };
  }
  if (head === 'biome') {
    const checkSub = /^(?:check|lint|ci|format)$/u.test(args[0] ?? '');
    const writes = args.some((arg) =>
      /^--(?:write|apply|apply-unsafe|fix|unsafe)(?:$|=)/u.test(arg),
    );
    return { pure: checkSub && !writes, label };
  }
  if (READONLY_CHECK_TOOL.test(head)) {
    const writes = args.some((arg) => /^--(?:fix|write)(?:$|=)|^-w$/u.test(arg));
    return { pure: !writes, label };
  }
  if (head === 'astro') {
    if (args[0] === 'check') return { pure: true, label };
    if (args[0] === 'build') return { pure: false, label };
  }
  if (BUILD_TOOL.test(head)) return { pure: false, label };
  if (/^(?:vite|next|nuxt)$/u.test(head) && /^(?:build|typegen|prepare)$/u.test(args[0] ?? '')) {
    return { pure: false, label };
  }
  if (head === 'prisma' && args[0] === 'generate') return { pure: false, label };
  return null;
}

// Only skip standalone flags here. A value such as "--project run" or a path after "--" is a selection.
function vitestRun(args: readonly string[]) {
  const first = args.findIndex((arg) => !/^--coverage(?:=true)?$/u.test(arg));
  const run = args[first] === 'run';
  const rest = run ? args.filter((_, index) => index !== first) : args;
  return {
    args: rest,
    addRun: !run && !args.includes('--run') && !args.includes('--watch=false'),
    coverage: rest.some((arg) => arg === '--coverage' || arg === '--coverage=true'),
  };
}

export function inspectScriptLink(link: string) {
  const words = commandWords(link);
  if (words === null) return { kind: 'shell' as const };
  const { rest, wrapped, shell } = unwrapCommand(words);
  if (shell) return { kind: 'shell' as const };
  if (!rest.length) return { kind: 'unknown' as const };
  const inner = stripExecutor(rest);
  if (/^(?:npm-run-all2?|run-[sp])$/u.test(inner[0] ?? '')) {
    return { kind: 'run-all' as const, rest, wrapped };
  }
  if (
    rest[0] === 'pnpm' &&
    rest.some((token) => /^\/.+\/[a-z]*$/u.test(token)) &&
    !rest.some((token) => /^-(?:r|F|C)$|^--(?:recursive|filter|dir)(?:=|$)/u.test(token))
  ) {
    return { kind: 'pnpm-regex' as const, rest, wrapped };
  }
  const taskRunner = parseTaskRunner(rest);
  if (taskRunner) {
    if (
      !taskRunner.unsupportedFlag &&
      taskRunner.tasks.length > 0 &&
      taskRunner.tasks.every((task) => NON_TEST_TASK.test(task.replace(/^\/\/#/u, '')))
    ) {
      return { kind: 'check' as const, label: rest.join(' '), pure: false };
    }
    return { kind: 'task' as const, taskRunner, wrapped };
  }
  const skippedOrchestrator = unsupportedOrchestrator(rest);
  if (skippedOrchestrator) return { kind: 'orchestrator' as const, tool: skippedOrchestrator };

  const matchedRunner = (
    runner: TestRunner,
    args: readonly string[],
    extra?: { addRun?: boolean; nodePositional?: boolean; coverage?: boolean },
  ) => ({
    kind: 'runner' as const,
    runner,
    args,
    conflict: args.find((arg) => CONFLICTS[runner].test(arg)) ?? null,
    wrapped,
    ...extra,
  });

  if (rest[0] === 'node') {
    const args = rest.slice(1);
    const jestBinIndex = args.findIndex((arg) =>
      /(?:^|\/)node_modules\/jest\/bin\/jest\.js$/u.test(arg.replaceAll('\\', '/')),
    );
    if (jestBinIndex >= 0) {
      const nodePrefix = args.slice(0, jestBinIndex);
      const jestArgs = args.slice(jestBinIndex + 1);
      const nodeConflict =
        nodePrefix.find((arg) => /^--(?:inspect(?:-brk)?|debug(?:-brk)?)(?:=.*)?$/u.test(arg)) ??
        null;
      const base = matchedRunner('jest', jestArgs, {
        coverage: jestArgs.includes('--coverage'),
      });
      return {
        ...base,
        conflict: nodeConflict ?? base.conflict,
        wrapped: true,
      };
    }
    if (!runsNodeTests(args)) {
      const check = inspectCheckCommand(rest);
      return check
        ? { kind: 'check' as const, label: check.label, pure: check.pure }
        : { kind: 'unknown' as const };
    }
    const nodePositional = nodePositionalArgs(args).length > 0;
    return matchedRunner('node', args, { nodePositional });
  }
  if (rest[0] === 'bun' && rest[1] === 'test') return matchedRunner('bun', rest.slice(2));

  const tool = inner[0] ?? '';
  if (UNSUPPORTED_RUNNERS.includes(tool)) return { kind: 'unsupported' as const, runner: tool };
  const args = inner.slice(1);
  if (!wrapped) {
    const directRunner = parseDirectNodeModulesRunner(tool);
    if (directRunner) {
      if (directRunner === 'mocha') {
        const conflict = inspectMochaConflict(args);
        return {
          kind: 'runner' as const,
          runner: 'mocha' as const,
          args: conflict ? args : normalizeMochaArgs(args),
          conflict,
          wrapped: false,
          directNodeModules: true,
        };
      }
      if (directRunner === 'jest') {
        return {
          ...matchedRunner('jest', args, { coverage: args.includes('--coverage') }),
          directNodeModules: true,
        };
      }
      const { args: runArgs, ...options } = vitestRun(args);
      return {
        ...matchedRunner('vitest', runArgs, options),
        directNodeModules: true,
      };
    }
  }
  if (tool === 'jest')
    return matchedRunner('jest', args, { coverage: args.includes('--coverage') });
  if (tool === 'mocha') {
    return {
      kind: 'runner' as const,
      runner: 'mocha' as const,
      args,
      conflict: inspectMochaConflict(args),
      wrapped,
    };
  }
  if (tool === 'vitest' || (tool === 'vp' && args[0] === 'test')) {
    const vitestArgs = tool === 'vp' ? args.slice(1) : args;
    if (vitestArgs[0] && /^(?:bench|typecheck|list|init|related|dev)$/u.test(vitestArgs[0])) {
      return { kind: 'unknown' as const };
    }
    if (vitestArgs[0] === 'watch') {
      return {
        kind: 'runner' as const,
        runner: 'vitest' as const,
        args: vitestArgs.slice(1),
        conflict: 'watch',
        wrapped,
      };
    }
    const { args: runArgs, ...options } = vitestRun(vitestArgs);
    return {
      ...matchedRunner('vitest', runArgs, options),
      wrapped: wrapped || tool === 'vp',
    };
  }
  if (tool === 'vitest-preview' || (tool === 'playwright' && args[0] === 'install')) {
    return { kind: 'check' as const, label: rest.join(' '), pure: false };
  }
  if (tool === 'playwright' && args[0] === 'test') {
    return matchedRunner('playwright', args.slice(1));
  }
  const check = inspectCheckCommand(rest);
  return check
    ? { kind: 'check' as const, label: check.label, pure: check.pure }
    : { kind: 'unknown' as const };
}

function pushSkippedChecks(
  ctx: ScriptContext,
  scope: string,
  key: string,
  labels: readonly string[],
): void {
  if (!labels.length || !ctx.notRun) return;
  const unique = [...new Set(labels)];
  const list = unique.map((label) => `"${label}"`).join(', ');
  ctx.notRun.push({
    folder: scope,
    file: manifestPath(scope),
    reason: `skips check ${unique.length === 1 ? 'step' : 'steps'} ${list} in "${key}"`,
  });
}

function turboBuildCommand(ctx: ScriptContext, deps: readonly string[]): string | null {
  const pmCmd = ctx.pm === 'yarn1' || ctx.pm === 'yarn4' ? 'yarn' : (ctx.pm ?? 'npm');
  if (deps.length === 1) {
    const dependency = deps[0]!;
    const root = dependency.startsWith('//#');
    const name = root ? dependency.slice(3) : dependency.replace(/^\^/u, '');
    const script = shellWord(name);
    if (!script) return null;
    // A same-named root script need not run the member task. Only use a known forwarder.
    if (
      Object.hasOwn(ctx.rootScripts, name) &&
      (root || (script === name && ctx.rootScripts[name] === `turbo run ${name}`))
    )
      return `${pmCmd} run ${script}`;
  }
  // Dropping a package or root qualifier changes which scripts run.
  if (deps.some((dep) => dep.includes('#'))) return null;
  const tasks = deps.map((dep) => shellWord(dep.replace(/^\^/u, '')));
  if (tasks.includes(null)) return null;
  const runner = pmCmd === 'npm' ? 'npx' : `${pmCmd} exec`;
  return `${runner} turbo run ${tasks.join(' ')}`;
}

function expandTaskRunner(
  ctx: ScriptContext,
  scope: string,
  key: string,
  spec: TaskRunnerSpec,
  depth: number,
  passthrough: readonly string[],
  visited: ReadonlySet<string>,
  callers: readonly string[] = [],
): PlannedTarget[] | string {
  const file = manifestPath(scope);
  if (spec.tool === 'lerna') {
    const hasAlignedWorkspaces =
      ctx.paths && ctx.read && lernaPackagesMatchWorkspaces(ctx.paths, ctx.read, ctx.members);
    if (!hasAlignedWorkspaces) {
      return (
        scriptClause(scope, key, callers, 'uses "lerna", which Temrax does not expand. ') +
        'Check the packages listed in lerna.json (or "workspaces" in package.json) and each package\'s test script for JUnit or Jest JSON output, then pass --test-command, --test-reports and --test-folder for each package with tests.'
      );
    }
  }
  if (spec.unsupportedFlag) {
    return refuse(
      scriptClause(scope, key, callers, `uses "${spec.tool}" with "${spec.unsupportedFlag}".`),
    );
  }
  const matched = filterMembers(ctx.members, spec.filters);
  if (typeof matched === 'string') {
    return (
      scriptClause(
        scope,
        key,
        callers,
        `uses dynamic filter "${matched}", whose package set depends on the workspace graph or Git history. `,
      ) +
      "Check which workspace packages that filter selects and each package's test script, then pass --test-command, --test-reports and --test-folder for each package with tests."
    );
  }
  const targets: PlannedTarget[] = [];
  const nextPassthrough = [...spec.passthrough, ...passthrough];
  const turboDeps: string[] = [];
  const matchedNames = new Set(
    ctx.members
      .filter((member) => matched.includes(member.folder) && member.name)
      .map((member) => member.name!),
  );
  for (const rawTask of spec.tasks) {
    const rootOnly = rawTask.startsWith('//#');
    const task = rootOnly ? rawTask.slice(3) : rawTask;
    if (spec.tool === 'turbo' && ctx.turboTaskDependsOn) {
      for (const lookup of [rawTask, task]) {
        const deps = ctx.turboTaskDependsOn.get(lookup);
        if (deps) turboDeps.push(...deps);
      }
      for (const [entryKey, deps] of ctx.turboTaskDependsOn) {
        const hash = entryKey.indexOf('#');
        if (hash > 0 && entryKey.slice(hash + 1) === task) {
          const pkg = entryKey.slice(0, hash);
          if (matchedNames.has(pkg)) turboDeps.push(...deps);
        }
      }
    }
    const includeRoot =
      rootOnly ||
      (spec.tool === 'turbo' &&
        (ctx.turboRootTasks.has(task) ||
          (task !== 'test' && Object.hasOwn(ctx.rootScripts, task))));
    if (includeRoot && Object.hasOwn(ctx.rootScripts, task) && task !== key) {
      const rootCallers = scope === '.' ? [...callers, key] : [];
      const sub = resolveScript(
        ctx,
        '.',
        task,
        ctx.rootScripts[task],
        ctx.rootScripts,
        depth + 1,
        nextPassthrough,
        true,
        0,
        visited,
        rootCallers,
      );
      if (typeof sub === 'string') return sub;
      if (!sub) {
        return refuse(
          rootCallers.length > 0
            ? scriptClause('.', task, rootCallers, 'is not a recognized test runner.')
            : `Task "${task}" in package.json is not a recognized test runner.`,
        );
      }
      targets.push(...sub);
      if (rootOnly) continue;
    }
    for (const member of ctx.members) {
      if (!matched.includes(member.folder)) continue;
      const memberScripts = scriptsOf(member.manifest);
      if (!isRealTestScript(memberScripts[task])) continue;
      const memberCallers = member.folder === scope ? [...callers, key] : [];
      const sub = resolveScript(
        ctx,
        member.folder,
        task,
        memberScripts[task],
        memberScripts,
        depth + 1,
        nextPassthrough,
        true,
        0,
        visited,
        memberCallers,
      );
      if (typeof sub === 'string') return sub;
      if (!sub) {
        return refuse(
          scriptClause(member.folder, task, memberCallers, 'is not a recognized test runner.'),
        );
      }
      targets.push(...sub);
    }
  }
  if (!targets.length) {
    return refuse(
      callers.length > 0
        ? scriptClause(
            scope,
            key,
            callers,
            `uses task runner "${spec.tool}" (${spec.tasks.join(', ')}), which matched no member test script.`,
          )
        : `Task runner "${spec.tool}" in ${file} (${spec.tasks.join(', ')}) matched no member test script.`,
    );
  }
  if (spec.tool === 'turbo' && turboDeps.length > 0 && ctx.notRun) {
    const uniqueDeps = [...new Set(turboDeps)];
    const buildCmd = turboBuildCommand(ctx, uniqueDeps);
    ctx.notRun.push({
      folder: '.',
      file: 'turbo.json',
      reason:
        `declares dependsOn (${uniqueDeps.join(', ')}) for "${spec.tasks.join(', ')}"; ` +
        (buildCmd === null
          ? 'run the listed prerequisites before temrax deliver'
          : `run \`${buildCmd}\` before temrax deliver`),
    });
  }
  return targets;
}

export function isOwnLauncherCommand(
  value: string,
  selfKey: string,
  scripts: Readonly<Record<string, string>>,
  depth = 0,
  visited: ReadonlySet<string> = new Set(),
): boolean {
  if (depth > 4 || visited.has(selfKey)) return false;
  const nextVisited = new Set(visited);
  nextVisited.add(selfKey);
  const links = splitAndChain(value);
  if (!links) return false;
  for (const raw of links) {
    const hop =
      followScriptHop(raw, selfKey, scripts) ?? followWrappedScriptHop(raw, selfKey, scripts);
    if (hop) {
      if (isOwnLauncherCommand(hop.value, hop.key, scripts, depth + 1, nextVisited)) return true;
      continue;
    }
    const parsed = inspectScriptLink(raw);
    if (parsed.kind === 'run-all') {
      const expanded = expandRunAll(parsed.rest, selfKey, scripts);
      if (
        expanded?.some(
          (name) =>
            scripts[name] !== undefined &&
            isOwnLauncherCommand(scripts[name]!, name, scripts, depth + 1, nextVisited),
        )
      ) {
        return true;
      }
      continue;
    }
    const words = commandWords(raw);
    if (!words) continue;
    const { rest } = unwrapCommand(words);
    const inner = stripExecutor(rest);
    const head = inner[0] ?? '';
    const arg = inner[1] ?? '';
    if (
      head === 'node' &&
      !runsNodeTests(inner.slice(1)) &&
      !inner.includes('--run') &&
      Boolean(arg) &&
      (arg === '-e' || arg === '--eval' || /\.(?:[cm]?[jt]s)$/u.test(arg) || arg.includes('/'))
    ) {
      return true;
    }
    if (
      (head === 'tsx' || head === 'ts-node') &&
      !inner.includes('--test') &&
      Boolean(arg) &&
      (/\.(?:[cm]?[jt]s)$/u.test(arg) || arg.includes('/'))
    ) {
      return true;
    }
    if (head === 'bun' && arg !== 'test') {
      const target = arg === 'run' ? (inner[2] ?? '') : arg;
      if (/\.(?:[cm]?[jt]s)$/u.test(target) || target.includes('/')) return true;
    }
    if (
      /^(?:\.\/|scripts\/|bin\/|tools\/|test\/|tests\/)/u.test(head) ||
      ((head === 'bash' || head === 'sh' || head === 'python' || head === 'python3') &&
        Boolean(arg))
    ) {
      return true;
    }
  }
  return false;
}

/** Whether a script (through `&&`, hops, or `npm-run-all`) reaches any recognized unit runner. */
export function hasUnitRunnerInScript(
  value: string,
  selfKey: string,
  scripts: Readonly<Record<string, string>>,
  depth = 0,
  visited: ReadonlySet<string> = new Set(),
): boolean {
  if (depth > 3 || visited.has(selfKey)) return false;
  const nextVisited = new Set(visited);
  nextVisited.add(selfKey);
  const links = splitAndChain(value);
  if (!links) return false;
  for (const raw of links) {
    const hop =
      followScriptHop(raw, selfKey, scripts) ?? followWrappedScriptHop(raw, selfKey, scripts);
    if (hop) {
      if (hasUnitRunnerInScript(hop.value, hop.key, scripts, depth + 1, nextVisited)) return true;
      continue;
    }
    const parsed = inspectScriptLink(raw);
    if (parsed.kind === 'runner' && parsed.runner !== 'playwright') return true;
    if (parsed.kind === 'run-all') {
      const expanded = expandRunAll(parsed.rest, selfKey, scripts);
      if (
        expanded?.some(
          (name) =>
            scripts[name] !== undefined &&
            hasUnitRunnerInScript(scripts[name]!, name, scripts, depth + 1, nextVisited),
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

function lifecycleHooksOf(
  key: string,
  scripts: Readonly<Record<string, string>>,
): { readonly hookKey: string; readonly hookValue: string }[] {
  const hooks: { readonly hookKey: string; readonly hookValue: string }[] = [];
  for (const hookKey of [`pre${key}`, `post${key}`]) {
    const hookValue = scripts[hookKey];
    if (isRealTestScript(hookValue)) hooks.push({ hookKey, hookValue });
  }
  return hooks;
}

/** Strips a leading `nyc` or `c8` coverage wrapper and its flags to inspect the inner command. */
export function stripCoverageWrapper(value: string): string | null {
  const words = commandWords(value);
  if (!words || !words.length) return null;
  // Unwrap env/cross-env/dotenv without unwrapping nyc/c8 itself.
  let index = 0;
  while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[index]!)) index += 1;
  const inner = stripExecutor(words.slice(index));
  const remainder = stripCoverageTokens(inner);
  return remainder ? remainder.join(' ') : null;
}

/** Whether Jest or Vitest arguments pass at least one positional file/folder/pattern argument. */
export function hasRunnerPositionals(args: readonly string[]): boolean {
  const flagWithValue =
    /^-(?:c|-config|r|-root|-rootDir|-project|-projects|-selectProjects|-reporter|-reporters|-outputFile|-env|-environment|-mode|t|-testNamePattern|-testPathPattern|-testPathIgnorePatterns|-testRegex|-maxWorkers|w|-timeout|-bail|-dir|-pool|-sequence|-shard|-coverageDirectory|-coverageReporters|-testTimeout|-setupFiles|-setupFilesAfterEnv)$/u;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === '--') return index + 1 < args.length;
    if (arg.startsWith('-')) {
      const [flag, inline] = splitFlag(arg);
      if (inline === undefined && flagWithValue.test(flag)) index += 1;
      continue;
    }
    return true;
  }
  return false;
}

const DANGLING_VALUE_FLAG =
  /^(?:-t|--testNamePattern|-g|--grep|--filter|--testPathPattern|--testPathIgnorePatterns|--testRegex|-f|--file|-c|--config|--project|--projects|--selectProjects|--reporter|--test-name-pattern)$/u;

const HELPER_SCRIPT_NAME =
  /^test[:_-](?:file|block|single|one|only|pattern|grep|filter|match|case|focused|selected|changed|affected|related|debug|inspect)$/iu;

/**
 * Whether any value-taking runner flag in `args` is missing its argument (either at the end of
 * `args` or immediately followed by another flag, e.g. `jest -t` or `jest -t --verbose`).
 */
export function hasDanglingValueFlag(args: readonly string[]): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (!DANGLING_VALUE_FLAG.test(arg)) continue;
    const next = args[index + 1];
    if (next === undefined || next.startsWith('-')) return true;
    index += 1;
  }
  return false;
}

/**
 * Whether a secondary script is a targeted developer helper (e.g. `test-file`: `npx jest -i`)
 * that expects a filename or pattern on the command line rather than defining a standalone suite.
 */
export function isArglessHelperScript(
  key: string,
  runner: TestRunner,
  args: readonly string[],
): boolean {
  if (!HELPER_SCRIPT_NAME.test(key)) return false;
  const hasPos =
    runner === 'node' ? nodePositionalArgs(args).length > 0 : hasRunnerPositionals(args);
  if (hasPos) return false;
  return !args.some((arg) =>
    /^-(?:c|-config|-projects?|-selectProjects|t|-testNamePattern|-testPathPattern|-testRegex|g|-grep|-test-name-pattern)$/u.test(
      splitFlag(arg)[0],
    ),
  );
}

function looksLikeTestLauncher(raw: string, hopKey?: string): boolean {
  if (
    hopKey &&
    /(?:^|[:_-])(?:tests?|specs?|e2e|integration|functional|smoke|acceptance|harness)(?:$|[:_-])/iu.test(
      hopKey,
    ) &&
    !/(?:build|compile|prep|prepare|setup|clean|check|lint|type|dts|fixture|gen|generate|init)/iu.test(
      hopKey,
    )
  ) {
    return true;
  }
  const words = commandWords(raw);
  if (!words) return false;
  const { rest } = unwrapCommand(words);
  const inner = stripExecutor(rest);
  const head = inner[0] ?? '';
  const target = head === 'bun' && inner[1] === 'run' ? (inner[2] ?? '') : (inner[1] ?? '');
  const testFilePattern =
    /(?:^|[\\/._-])(?:tests?|specs?|runtest|run-tests?|e2e|integration|functional|smoke|acceptance|harness)(?:$|[\\/._-])/iu;
  if (/^(?:\.\/|scripts\/|bin\/|tools\/|test\/|tests\/|e2e\/)/u.test(head)) {
    return testFilePattern.test(head);
  }
  if (
    (head === 'node' ||
      head === 'tsx' ||
      head === 'ts-node' ||
      head === 'bun' ||
      head === 'bash' ||
      head === 'sh' ||
      head === 'python' ||
      head === 'python3') &&
    target
  ) {
    return testFilePattern.test(target);
  }
  return false;
}

const WORKSPACE_BUILD_TASK_NAME =
  /^(?:build|compile|dist|bundle|prepare|prebuild|codegen|gen|generate|typecheck|types|lint|check)(?:[:_-]|$)/iu;

function isWorkspaceBuildLink(
  raw: string,
  selfKey: string,
  scripts: Readonly<Record<string, string>>,
  members: readonly ScriptContext['members'][number][],
  depth = 0,
  visited: ReadonlySet<string> = new Set(),
): string | null {
  if (depth > 2 || RUNNER_MENTION.test(raw)) return null;
  const hop = followScriptHop(raw, selfKey, scripts);
  if (hop) {
    if (visited.has(hop.key)) return null;
    const nextVisited = new Set(visited);
    nextVisited.add(hop.key);
    return isWorkspaceBuildLink(hop.value, hop.key, scripts, members, depth + 1, nextVisited)
      ? raw.trim()
      : null;
  }
  const words = commandWords(raw);
  if (!words) return null;
  const { rest, shell } = unwrapCommand(words);
  if (shell || !rest.length) return null;
  const taskRunner = parseTaskRunner(rest);
  if (!taskRunner || taskRunner.unsupportedFlag || taskRunner.tasks.length === 0) return null;
  for (const task of taskRunner.tasks) {
    if (/(?:^|[:_-])(?:tests?|specs?|e2e|integration)(?:$|[:_-])/iu.test(task)) return null;
    let sawMemberScript = false;
    for (const member of members) {
      const memberScripts = scriptsOf(member.manifest);
      const memberTask = memberScripts[task];
      if (!memberTask) continue;
      sawMemberScript = true;
      if (
        scriptMentionsRunner(memberTask, task, memberScripts, new Set([task])) ||
        looksLikeTestLauncher(memberTask, task) ||
        !isBuildOrCheckScript(memberTask, task, memberScripts, 0)
      ) {
        return null;
      }
    }
    if (!sawMemberScript && !WORKSPACE_BUILD_TASK_NAME.test(task)) return null;
  }
  return raw.trim();
}

function isPrepOrCheckLink(
  raw: string,
  selfKey: string,
  scripts: Readonly<Record<string, string>>,
  depth = 0,
  visited: ReadonlySet<string> = new Set(),
): boolean {
  if (depth > 4 || RUNNER_MENTION.test(raw)) return false;
  const hop =
    followScriptHop(raw, selfKey, scripts) ?? followWrappedScriptHop(raw, selfKey, scripts);
  if (hop) {
    if (visited.has(hop.key) || looksLikeTestLauncher('', hop.key)) return false;
    const nextVisited = new Set(visited);
    nextVisited.add(hop.key);
    const hopLinks = splitAndChain(hop.value);
    if (!hopLinks) return false;
    if (
      !lifecycleHooksOf(hop.key, scripts).every(({ hookKey, hookValue }) =>
        isPrepOrCheckLink(hookValue, hookKey, scripts, depth + 1, nextVisited),
      )
    ) {
      return false;
    }
    return hopLinks.every((part) =>
      isPrepOrCheckLink(part, hop.key, scripts, depth + 1, nextVisited),
    );
  }
  const parsed = inspectScriptLink(raw);
  if (parsed.kind === 'check') return true;
  if (parsed.kind === 'run-all') {
    const names = expandRunAll(parsed.rest, selfKey, scripts);
    return Boolean(
      names?.every((name) => {
        if (visited.has(name) || looksLikeTestLauncher('', name)) return false;
        const nextVisited = new Set(visited);
        nextVisited.add(name);
        const sub = scripts[name];
        const parts = sub ? splitAndChain(sub) : null;
        return Boolean(
          parts?.every((part) => isPrepOrCheckLink(part, name, scripts, depth + 1, nextVisited)),
        );
      }),
    );
  }
  return parsed.kind === 'unknown' && !looksLikeTestLauncher(raw);
}

export function isPureCheckLink(
  raw: string,
  selfKey: string,
  scripts: Readonly<Record<string, string>>,
  depth = 0,
  visited: ReadonlySet<string> = new Set(),
): boolean {
  if (depth > 4 || RUNNER_MENTION.test(raw)) return false;
  const hop =
    followScriptHop(raw, selfKey, scripts) ?? followWrappedScriptHop(raw, selfKey, scripts);
  if (hop) {
    if (visited.has(hop.key)) return false;
    const nextVisited = new Set(visited);
    nextVisited.add(hop.key);
    if (
      !lifecycleHooksOf(hop.key, scripts).every(({ hookKey, hookValue }) => {
        if (nextVisited.has(hookKey)) return false;
        const hookLinks = splitAndChain(hookValue);
        const hookVisited = new Set(nextVisited);
        hookVisited.add(hookKey);
        return Boolean(
          hookLinks?.every((part) =>
            isPureCheckLink(part, hookKey, scripts, depth + 1, hookVisited),
          ),
        );
      })
    ) {
      return false;
    }
    const hopLinks = splitAndChain(hop.value);
    return Boolean(
      hopLinks?.every((part) => isPureCheckLink(part, hop.key, scripts, depth + 1, nextVisited)),
    );
  }
  const parsed = inspectScriptLink(raw);
  if (parsed.kind === 'check') return parsed.pure;
  if (parsed.kind === 'run-all') {
    const names = expandRunAll(parsed.rest, selfKey, scripts);
    return Boolean(
      names?.every((name) => {
        if (visited.has(name)) return false;
        const nextVisited = new Set(visited);
        nextVisited.add(name);
        if (
          !lifecycleHooksOf(name, scripts).every(({ hookKey, hookValue }) => {
            if (nextVisited.has(hookKey)) return false;
            const hookLinks = splitAndChain(hookValue);
            const hookVisited = new Set(nextVisited);
            hookVisited.add(hookKey);
            return Boolean(
              hookLinks?.every((part) =>
                isPureCheckLink(part, hookKey, scripts, depth + 1, hookVisited),
              ),
            );
          })
        ) {
          return false;
        }
        const sub = scripts[name];
        const parts = sub ? splitAndChain(sub) : null;
        return Boolean(
          parts?.every((part) => isPureCheckLink(part, name, scripts, depth + 1, nextVisited)),
        );
      }),
    );
  }
  return false;
}

function isPureScriptText(
  key: string,
  value: string,
  scripts: Readonly<Record<string, string>>,
  depth: number,
  visited: ReadonlySet<string>,
): boolean {
  if (depth > 4 || visited.has(key) || RUNNER_MENTION.test(value)) return false;
  const nextVisited = new Set(visited);
  nextVisited.add(key);
  if (
    !lifecycleHooksOf(key, scripts).every(({ hookKey, hookValue }) =>
      isPureScriptText(hookKey, hookValue, scripts, depth + 1, nextVisited),
    )
  ) {
    return false;
  }
  const parts = splitAndChain(value);
  return Boolean(
    parts?.every((part) => isPureCheckLink(part, key, scripts, depth + 1, nextVisited)),
  );
}

function isPrepScriptText(
  key: string,
  value: string,
  scripts: Readonly<Record<string, string>>,
  depth: number,
  visited: ReadonlySet<string>,
): boolean {
  if (depth > 4 || visited.has(key) || RUNNER_MENTION.test(value)) return false;
  const nextVisited = new Set(visited);
  nextVisited.add(key);
  const parts = splitAndChain(value);
  return Boolean(
    parts?.every((part) => isPrepOrCheckLink(part, key, scripts, depth + 1, nextVisited)),
  );
}

function applyLifecycleHooks(
  ctx: ScriptContext,
  scope: string,
  key: string,
  scripts: Readonly<Record<string, string>>,
  targets: readonly PlannedTarget[],
  skippedChecks: readonly string[],
  depth: number,
  localVisited: ReadonlySet<string>,
  callers: readonly string[] = [],
): PlannedTarget[] | string {
  const hooks = lifecycleHooksOf(key, scripts);
  const single = targets.length === 1 ? targets[0]! : null;
  const directFallback =
    single !== null &&
    ((single.runner === 'node' && Boolean(single.nodePositional)) ||
      (ctx.pm === 'yarn1' && scope !== '.' && single.runner === 'playwright'));
  const invokesPmRunKey =
    single !== null && single.scope === scope && single.scriptKey === key && !directFallback;

  if (!hooks.length) {
    pushSkippedChecks(ctx, scope, key, skippedChecks);
    return [...targets];
  }

  if (invokesPmRunKey) {
    for (const { hookKey, hookValue } of hooks) {
      const allowed =
        single.runner === 'playwright'
          ? isPureScriptText(hookKey, hookValue, scripts, 0, localVisited)
          : isPrepScriptText(hookKey, hookValue, scripts, 0, localVisited);
      if (!allowed) {
        return refuse(
          scriptClause(
            scope,
            key,
            callers,
            `has lifecycle hook "${hookKey}" ("${hookValue}"), which cannot run safely alongside the reported test command.`,
          ),
        );
      }
    }
    pushSkippedChecks(ctx, scope, key, skippedChecks);
    return [{ ...single, wrapped: true }];
  }

  const allSkipped = [...skippedChecks];
  for (const { hookKey, hookValue } of hooks) {
    if (isPureScriptText(hookKey, hookValue, scripts, depth + 1, localVisited)) {
      allSkipped.push(hookKey);
    } else {
      return refuse(
        scriptClause(
          scope,
          key,
          callers,
          `has lifecycle hook "${hookKey}" ("${hookValue}"), which would be skipped when Temrax runs the test command directly.`,
        ),
      );
    }
  }
  pushSkippedChecks(ctx, scope, key, allSkipped);
  if (single && single.runner === 'node' && single.nodePositional) {
    return [{ ...single, scriptKey: undefined, wrapped: true }];
  }
  return [...targets];
}

function scriptMentionsRunner(
  value: string,
  selfKey: string,
  scripts: Readonly<Record<string, string>>,
  visited: ReadonlySet<string>,
  depth = 0,
): boolean {
  if (depth > 4) return false;
  if (RUNNER_MENTION.test(value)) return true;
  const links = splitAndChain(value);
  if (!links) return false;
  for (const raw of links) {
    const hop =
      followScriptHop(raw, selfKey, scripts) ?? followWrappedScriptHop(raw, selfKey, scripts);
    if (hop && !visited.has(hop.key)) {
      const next = new Set(visited);
      next.add(hop.key);
      if (scriptMentionsRunner(hop.value, hop.key, scripts, next, depth + 1)) return true;
      continue;
    }
    const parsed = inspectScriptLink(raw);
    if (parsed.kind === 'run-all') {
      const expanded = expandRunAll(parsed.rest, selfKey, scripts);
      if (
        expanded?.some((name) => {
          if (visited.has(name) || !scripts[name]) return false;
          const next = new Set(visited);
          next.add(name);
          return scriptMentionsRunner(scripts[name]!, name, scripts, next, depth + 1);
        })
      ) {
        return true;
      }
    }
  }
  return false;
}

function scriptClause(scope: string, key: string, callers: readonly string[], why: string): string {
  if (callers.length === 0) return `Script "${key}" in ${manifestPath(scope)} ${why}`;
  const chain = [...callers.slice(1), key].map((name) => `"${name}"`).join(' -> ');
  return `Script "${callers[0]}" in ${manifestPath(scope)} calls ${chain}, which ${why}`;
}

function resolveSingleLink(
  ctx: ScriptContext,
  scope: string,
  key: string,
  text: string,
  scripts: Readonly<Record<string, string>>,
  depth: number,
  passthrough: readonly string[],
  linkScriptKey: string | undefined,
  chained: boolean,
  visited: ReadonlySet<string>,
  localVisited: ReadonlySet<string>,
  skippedChecks: string[],
  callers: readonly string[] = [],
  allowChainTail = false,
): PlannedTarget[] | string | null {
  const fail = (why: string) => refuse(scriptClause(scope, key, callers, why));
  const prefixHop = followPrefixHop(text, ctx);
  if (prefixHop) {
    if (depth >= 2) return fail('nests script runners too deeply.');
    const prefixCallers = prefixHop.folder === scope ? [...callers, key] : [];
    const sub = resolveScript(
      ctx,
      prefixHop.folder,
      prefixHop.key,
      prefixHop.value,
      prefixHop.scripts,
      depth + 1,
      [...prefixHop.extra, ...passthrough],
      true,
      0,
      visited,
      prefixCallers,
    );
    if (Array.isArray(sub) && sub.length > 0) ctx.coveredNested?.add(prefixHop.folder);
    return sub;
  }
  const parsed = inspectScriptLink(text);
  if (parsed.kind === 'shell') return fail('uses shell syntax.');
  if (parsed.kind === 'unsupported') {
    return callers.length > 0
      ? fail(`runs ${parsed.runner}; Temrax has no preset for ${parsed.runner} yet.`)
      : refuse(`Temrax has no preset for ${parsed.runner} yet.`);
  }
  if (parsed.kind === 'orchestrator') {
    if (parsed.tool === 'lerna') {
      return (
        scriptClause(scope, key, callers, 'uses "lerna", which Temrax does not expand. ') +
        'Check the packages listed in lerna.json (or "workspaces" in package.json) and each package\'s test script for JUnit or Jest JSON output, then pass --test-command, --test-reports and --test-folder for each package with tests.'
      );
    }
    if (parsed.tool === 'rush') {
      return (
        scriptClause(scope, key, callers, 'uses "rush", which Temrax does not expand. ') +
        'Check the "projects" folders in rush.json and each package\'s test script (often Heft or Jest) for JUnit or Jest JSON output, then pass --test-command, --test-reports and --test-folder for each package with tests.'
      );
    }
    return fail(`uses "${parsed.tool}", which Temrax does not expand.`);
  }
  if (parsed.kind === 'check') return fail(`includes build or check step "${parsed.label}".`);
  if (parsed.kind === 'task') {
    if (parsed.wrapped) {
      return fail(
        `uses environment values or a loader in front of "${parsed.taskRunner.tool}", which would be lost when Temrax expands its member commands. Move those values into each member's test script instead.`,
      );
    }
    return expandTaskRunner(
      ctx,
      scope,
      key,
      parsed.taskRunner,
      depth,
      passthrough,
      visited,
      callers,
    );
  }
  if (parsed.kind === 'run-all') {
    if (parsed.wrapped) {
      return fail(
        'uses environment values or a loader in front of a script runner, which would be lost when Temrax expands its scripts. Move those values into each called test script instead.',
      );
    }
    if (depth >= 2) return fail('nests script runners too deeply.');
    const names = expandRunAll(parsed.rest, key, scripts);
    if (!names) return fail(`references unexpanded pattern "${text}".`);
    const targets: PlannedTarget[] = [];
    const unsupportedNotes: { name: string; runner: string; message: string }[] = [];
    const failures: string[] = [];
    let hasOwnLauncher = false;
    const nextCallers = [...callers, key];
    for (const name of names) {
      const value = scripts[name];
      if (!value) continue;
      if (isPureScriptText(name, value, scripts, 0, localVisited)) {
        skippedChecks.push(name);
        continue;
      }
      const sub = resolveScript(
        ctx,
        scope,
        name,
        value,
        scripts,
        depth + 1,
        passthrough,
        true,
        0,
        visited,
        nextCallers,
      );
      if (Array.isArray(sub) && sub.length > 0) {
        targets.push(...sub);
      } else if (typeof sub === 'string' && /Temrax has no preset for (\S+) yet\./u.test(sub)) {
        const runner = /Temrax has no preset for (\S+) yet\./u.exec(sub)![1]!;
        unsupportedNotes.push({ name, runner, message: sub });
      } else {
        if (isOwnLauncherCommand(value, name, scripts, 0, localVisited)) {
          hasOwnLauncher = true;
        }
        failures.push(
          typeof sub === 'string'
            ? sub
            : refuse(scriptClause(scope, name, nextCallers, 'is not a recognized test runner.')),
        );
      }
    }
    const hasRecognizedRunner =
      targets.length > 0 ||
      names.some((name) => {
        const sub = scripts[name];
        return Boolean(sub && scriptMentionsRunner(sub, name, scripts, localVisited));
      });
    if (failures.length > 0) {
      if (!hasRecognizedRunner && hasOwnLauncher && key === 'test' && scope === '.') {
        return OWN_LAUNCHER_REFUSAL;
      }
      return failures[0]!;
    }
    if (targets.length > 0) {
      for (const note of unsupportedNotes) {
        ctx.notRun?.push({
          folder: scope,
          file: manifestPath(scope),
          reason: `runs ${note.runner} in "${note.name}", which Temrax has no preset for yet`,
        });
      }
      return targets;
    }
    if (unsupportedNotes.length > 0) {
      return unsupportedNotes[0]!.message;
    }
    if (skippedChecks.length > 0) {
      return fail(
        `only runs check ${skippedChecks.length === 1 ? 'step' : 'steps'} ${skippedChecks.map((s) => `"${s}"`).join(', ')}.`,
      );
    }
    return fail(`references unexpanded pattern "${text}".`);
  }
  if (parsed.kind === 'pnpm-regex') {
    if (parsed.wrapped) {
      return fail(
        'uses environment values or a loader in front of a script pattern, which would be lost when Temrax expands its scripts. Move those values into each matched test script instead.',
      );
    }
    if (depth >= 2) return fail('nests script runners too deeply.');
    const expanded = expandPnpmScriptRegex(parsed.rest, key, scripts);
    if (!expanded || expanded.keys.length === 0) {
      return fail(`references unexpanded pattern "${text}".`);
    }
    const targets: PlannedTarget[] = [];
    const nextPassthrough = [...expanded.extra, ...passthrough];
    const nextCallers = [...callers, key];
    for (const name of expanded.keys) {
      const scriptValue = scripts[name];
      if (!scriptValue) continue;
      if (isPureScriptText(name, scriptValue, scripts, 0, localVisited)) {
        skippedChecks.push(name);
        continue;
      }
      const sub = resolveScript(
        ctx,
        scope,
        name,
        scriptValue,
        scripts,
        depth + 1,
        nextPassthrough,
        true,
        0,
        visited,
        nextCallers,
      );
      if (Array.isArray(sub) && sub.length > 0) {
        targets.push(...sub);
        continue;
      }
      return typeof sub === 'string'
        ? sub
        : refuse(scriptClause(scope, name, nextCallers, 'is not a recognized test runner.'));
    }
    return targets.length > 0
      ? targets
      : fail(`references pattern "${expanded.pattern}" matching no recognized test script.`);
  }
  if (parsed.kind === 'runner') {
    const directNodeModules = 'directNodeModules' in parsed && Boolean(parsed.directNodeModules);
    if (directNodeModules) {
      const memberDeps =
        scope === '.' ? undefined : ctx.members.find((m) => m.folder === scope)?.deps;
      const allowedDeps = new Set([...(ctx.rootDeps ?? []), ...(memberDeps ?? [])]);
      if (!allowedDeps.has(parsed.runner)) {
        return chained ? fail(`includes "${text}", which is not a recognized test runner.`) : null;
      }
    }
    const passthroughConflict =
      parsed.runner === 'mocha'
        ? inspectMochaConflict(passthrough)
        : (passthrough.find((arg) => CONFLICTS[parsed.runner].test(arg)) ?? null);
    const conflict = parsed.conflict ?? passthroughConflict;
    if (
      conflict &&
      !chained &&
      parsed.runner === 'node' &&
      !parsed.wrapped &&
      !passthroughConflict
    ) {
      const strippedArgs = stripBuiltinNodeTestReporter(parsed.args);
      if (strippedArgs && !hasDanglingValueFlag(strippedArgs)) {
        const combined = [...strippedArgs, ...passthrough];
        return [
          {
            runner: 'node',
            scope,
            args: combined,
            passthrough,
            nodePositional: nodePositionalArgs(combined).length > 0,
            wrapped: false,
          },
        ];
      }
    }
    if (conflict) return fail(`uses "${conflict}", which contradicts a single run.`);
    const addRun = Boolean(
      parsed.addRun && !passthrough.includes('--run') && !passthrough.includes('--watch=false'),
    );
    return [
      {
        runner: parsed.runner,
        scope,
        ...(linkScriptKey && !directNodeModules ? { scriptKey: linkScriptKey } : {}),
        args: [...parsed.args, ...passthrough],
        passthrough,
        addRun,
        nodePositional: parsed.nodePositional,
        wrapped: parsed.wrapped,
        coverage: parsed.coverage,
      },
    ];
  }
  if (parsed.kind === 'unknown' && ctx.paths && ctx.read && (linkScriptKey || allowChainTail)) {
    const memberDeps =
      scope === '.' ? undefined : ctx.members.find((m) => m.folder === scope)?.deps;
    const allowedDeps = new Set([...(ctx.rootDeps ?? []), ...(memberDeps ?? [])]);
    const forwarded = inspectForwardingLauncherLink(text, scope, ctx.paths, ctx.read, allowedDeps);
    if (forwarded) {
      const passthroughConflict =
        forwarded.runner === 'mocha'
          ? inspectMochaConflict(passthrough)
          : (passthrough.find((arg) => CONFLICTS[forwarded.runner].test(arg)) ?? null);
      if (passthroughConflict) {
        return fail(`uses "${passthroughConflict}", which contradicts a single run.`);
      }
      if (
        forwarded.runner === 'node' &&
        (passthrough.includes('--') || nodePositionalArgs(passthrough).length > 0)
      ) {
        return chained ? fail(`includes "${text}", which is not a recognized test runner.`) : null;
      }
      const addRun = Boolean(
        forwarded.addRun &&
        !passthrough.includes('--run') &&
        !passthrough.includes('--watch=false'),
      );
      return [
        {
          runner: forwarded.runner,
          scope,
          ...(linkScriptKey ? { scriptKey: linkScriptKey } : {}),
          args: [...passthrough],
          passthrough,
          addRun,
          wrapped: true,
        },
      ];
    }
  }
  return chained ? fail(`includes "${text}", which is not a recognized test runner.`) : null;
}

export function resolveScript(
  ctx: ScriptContext,
  scope: string,
  key: string,
  value: string | undefined,
  scripts: Readonly<Record<string, string>>,
  depth = 0,
  passthrough: readonly string[] = [],
  allowPrepLinks = true,
  hopDepth = 0,
  visited: ReadonlySet<string> = new Set(),
  callers: readonly string[] = [],
): PlannedTarget[] | string | null {
  if (!isRealTestScript(value)) return [];
  const fail = (why: string) => refuse(scriptClause(scope, key, callers, why));
  const visitKey = `${scope}\0${key}`;
  if (visited.has(visitKey)) return fail(`cycles back to "${key}".`);
  if (depth > 4) return fail('nests script runners too deeply.');
  const nextVisited = new Set(visited);
  nextVisited.add(visitKey);
  const localVisited = new Set<string>();
  const scopePrefix = `${scope}\0`;
  for (const entry of nextVisited) {
    if (entry.startsWith(scopePrefix)) localVisited.add(entry.slice(scopePrefix.length));
  }

  const finish = (targets: readonly PlannedTarget[], skippedChecks: readonly string[] = []) =>
    applyLifecycleHooks(
      ctx,
      scope,
      key,
      scripts,
      targets.map((target) =>
        target.runner === 'vitest'
          ? {
              ...target,
              vitestCalls: [...(target.vitestCalls ?? []), { scope, key, extra: passthrough }],
              ...(targets.length === 1 &&
                target.scope === scope && {
                  vitestScript: JSON.stringify([
                    scripts['pre' + key],
                    value,
                    scripts['post' + key],
                    passthrough,
                  ]),
                }),
            }
          : target,
      ),
      skippedChecks,
      depth,
      localVisited,
      callers,
    );

  const rootHop = followWorkspaceRootHop(value, scope, ctx);
  if (rootHop) {
    if (hopDepth >= 1 || depth >= 2) return fail('nests script runners too deeply.');
    const resolvedRoot = resolveScript(
      ctx,
      '.',
      rootHop.key,
      rootHop.value,
      ctx.rootScripts,
      depth + 1,
      [...rootHop.extra, ...passthrough],
      allowPrepLinks,
      hopDepth + 1,
      nextVisited,
    );
    if (Array.isArray(resolvedRoot) && resolvedRoot.length === 1) {
      // Vitest root calls are tracked on the planned target, never as a preview side effect.
      if (resolvedRoot[0]!.runner !== 'vitest') ctx.skippedRootScripts?.add(rootHop.key);
      return finish([{ ...resolvedRoot[0]!, scope, scriptKey: key, wrapped: true }]);
    }
    return Array.isArray(resolvedRoot) ? finish(resolvedRoot) : resolvedRoot;
  }
  const hop = followScriptHop(value, key, scripts);
  const rawWrappedHop = hop ? null : followWrappedScriptHop(value, key, scripts);
  const wrappedHop =
    rawWrappedHop &&
    (rawWrappedHop.pm === 'pnpm' || rawWrappedHop.pm === 'yarn' || rawWrappedHop.hasDashDash)
      ? rawWrappedHop
      : null;
  const chosenHop = hop ?? wrappedHop;
  if (chosenHop) {
    if (nextVisited.has(`${scope}\0${chosenHop.key}`))
      return fail(`cycles back to "${chosenHop.key}".`);
    if (hopDepth >= 2 || depth >= 3) return fail('nests script runners too deeply.');
    const resolvedHop = resolveScript(
      ctx,
      scope,
      chosenHop.key,
      chosenHop.value,
      scripts,
      depth + 1,
      [...chosenHop.extra, ...passthrough],
      allowPrepLinks,
      hopDepth + 1,
      nextVisited,
      [...callers, key],
    );
    if (Array.isArray(resolvedHop)) {
      if (wrappedHop) {
        if (resolvedHop.length !== 1) {
          return fail(`wraps script "${wrappedHop.key}" which expands to multiple commands.`);
        }
        const inner = resolvedHop[0]!;
        return finish([
          {
            ...inner,
            scope,
            scriptKey: key,
            wrapped: true,
            ...(inner.vitestCalls && {
              vitestCalls: inner.vitestCalls.map((call) => ({ ...call, wrapped: true })),
            }),
          },
        ]);
      }
      return finish(resolvedHop);
    }
    return resolvedHop;
  }
  const links = splitAndChain(value);
  if (!links) return fail('uses shell syntax.');
  if (links.length === 1) {
    const skippedChecks: string[] = [];
    const single = resolveSingleLink(
      ctx,
      scope,
      key,
      links[0]!,
      scripts,
      depth,
      passthrough,
      key,
      false,
      nextVisited,
      localVisited,
      skippedChecks,
      callers,
    );
    return Array.isArray(single) ? finish(single, skippedChecks) : single;
  }
  const chainSkippedChecks: string[] = [];
  const nextCallers = [...callers, key];
  const resolved = links.map((raw, linkIndex) => {
    const linkHop = followScriptHop(raw, key, scripts);
    const wrappedHop = linkHop ? null : followWrappedScriptHop(raw, key, scripts);
    let result: PlannedTarget[] | string | null;
    if (linkHop) {
      result = resolveScript(
        ctx,
        scope,
        linkHop.key,
        linkHop.value,
        scripts,
        depth + 1,
        [...linkHop.extra, ...passthrough],
        true,
        0,
        nextVisited,
        nextCallers,
      );
    } else if (
      wrappedHop &&
      !isPrepScriptText(wrappedHop.key, wrappedHop.value, scripts, depth + 1, localVisited)
    ) {
      result = fail(
        `runs "${raw}" with environment values or a loader in front of script "${wrappedHop.key}" inside a "&&" chain. Move those values into "${wrappedHop.key}" instead.`,
      );
    } else {
      result = resolveSingleLink(
        ctx,
        scope,
        key,
        raw,
        scripts,
        depth,
        passthrough,
        undefined,
        true,
        nextVisited,
        localVisited,
        chainSkippedChecks,
        callers,
        linkIndex === links.length - 1,
      );
    }
    return { raw, linkHop, result };
  });
  if (resolved.every((entry) => Array.isArray(entry.result) && entry.result.length > 0)) {
    for (const entry of resolved) {
      for (const target of entry.result as PlannedTarget[]) {
        if (target.scriptKey) continue;
        if (target.wrapped || (target.scope !== '.' && target.runner !== 'vitest')) {
          return fail(
            `runs "${entry.raw}" inside a "&&" chain without a script of its own (${
              target.wrapped ? 'its environment values or loader' : `its folder "${target.scope}"`
            } would be lost). Give each part a script of its own, for example "test:unit" and "test:web", and call them with "npm run test:unit && npm run test:web".`,
          );
        }
      }
    }
    return finish(
      resolved.flatMap((entry) => entry.result as PlannedTarget[]),
      chainSkippedChecks,
    );
  }
  const last = resolved.at(-1)!;
  const lastTarget =
    Array.isArray(last.result) && last.result.length === 1 ? last.result[0]! : null;
  if (
    allowPrepLinks &&
    lastTarget &&
    lastTarget.scope === scope &&
    lastTarget.runner !== 'playwright' &&
    !lastTarget.nodePositional &&
    inspectScriptLink(last.linkHop?.value ?? last.raw).kind !== 'task' &&
    resolved
      .slice(0, -1)
      .every((entry) => isPrepOrCheckLink(entry.raw, key, scripts, 0, localVisited))
  ) {
    // An inner package manager can consume the outer script's reporter flags.
    if (last.linkHop && lastTarget.scriptKey) {
      if (lastTarget.args?.includes('--')) {
        return fail(`cannot forward report options after "--" in "${lastTarget.scriptKey}".`);
      }
      const prefix = resolved.slice(0, -1);
      if (prefix.every((entry) => isPureCheckLink(entry.raw, key, scripts, 0, localVisited))) {
        return finish(
          [lastTarget],
          prefix.map((entry) => entry.linkHop?.key ?? entry.raw),
        );
      }
    }
    return finish([{ ...lastTarget, scriptKey: key, wrapped: true }]);
  }
  // Pure check/lint/spelling links before an unwrapped positional `node --test <globs>` command:
  // run `node --test` directly so `--test-reporter=junit` works before positional globs, and name
  // every skipped pure check in one `notRun` line.
  if (
    allowPrepLinks &&
    lastTarget &&
    lastTarget.runner === 'node' &&
    lastTarget.nodePositional &&
    !lastTarget.wrapped &&
    resolved
      .slice(0, -1)
      .every((entry) => isPureCheckLink(entry.raw, key, scripts, 0, localVisited))
  ) {
    const skipped = resolved.slice(0, -1).map((entry) => entry.linkHop?.key ?? entry.raw);
    return finish([{ ...lastTarget, scriptKey: undefined, wrapped: true }], skipped);
  }
  // Workspace build task before a workspace test task (`turbo run build && turbo run test`,
  // `pnpm -r build && pnpm -r test`): expand the test task and name the build command under
  // `notRun` so the user runs the build before `temrax deliver`.
  if (
    allowPrepLinks &&
    Array.isArray(last.result) &&
    last.result.length > 0 &&
    last.result.every((target) => Boolean(target.scriptKey)) &&
    inspectScriptLink(last.linkHop?.value ?? last.raw).kind === 'task'
  ) {
    const prefixSkipped: string[] = [];
    const buildCommands: string[] = [];
    let prefixOk = true;
    for (const entry of resolved.slice(0, -1)) {
      if (isPureCheckLink(entry.raw, key, scripts, 0, localVisited)) {
        prefixSkipped.push(entry.linkHop?.key ?? entry.raw);
        continue;
      }
      const buildCmd = isWorkspaceBuildLink(entry.raw, key, scripts, ctx.members, 0, localVisited);
      if (buildCmd) {
        buildCommands.push(buildCmd);
        continue;
      }
      prefixOk = false;
      break;
    }
    if (prefixOk && buildCommands.length > 0) {
      ctx.notRun?.push({
        folder: scope,
        file: manifestPath(scope),
        reason: `runs ${buildCommands.map((cmd) => JSON.stringify(cmd)).join(', ')} before "${last.raw}" in "${key}"; run the build steps in that order before temrax deliver`,
      });
      return finish(last.result, [...chainSkippedChecks, ...prefixSkipped]);
    }
  }
  // Multi-link chains of named scripts where some links are pure checks alongside real test scripts:
  // run the test scripts and name every skipped pure check in one `notRun` line.
  const runnerLinks = resolved.filter(
    (entry) => Array.isArray(entry.result) && entry.result.length > 0,
  );
  const nonRunnerLinks = resolved.filter(
    (entry) => !Array.isArray(entry.result) || entry.result.length === 0,
  );
  if (
    runnerLinks.length > 0 &&
    runnerLinks.every((entry) =>
      (entry.result as PlannedTarget[]).every((target) => Boolean(target.scriptKey)),
    ) &&
    nonRunnerLinks.every((entry) => isPureCheckLink(entry.raw, key, scripts, 0, localVisited))
  ) {
    const skipped = [
      ...chainSkippedChecks,
      ...nonRunnerLinks.map((entry) => entry.linkHop?.key ?? entry.raw),
    ];
    return finish(
      runnerLinks.flatMap((entry) => entry.result as PlannedTarget[]),
      skipped,
    );
  }
  if (
    resolved.slice(0, -1).some((entry) => Array.isArray(entry.result) && entry.result.length > 0) &&
    !Array.isArray(last.result)
  ) {
    return fail(`runs a test runner followed by "${last.raw}".`);
  }
  if (
    runnerLinks.length === 0 &&
    key === 'test' &&
    scope === '.' &&
    isOwnLauncherCommand(value, key, scripts, 0) &&
    !hasUnitRunnerInScript(value, key, scripts, 0)
  ) {
    return OWN_LAUNCHER_REFUSAL;
  }
  const firstNonCheckError = resolved.find(
    (entry) =>
      typeof entry.result === 'string' &&
      !isPureCheckLink(entry.raw, key, scripts, 0, localVisited),
  );
  if (typeof firstNonCheckError?.result === 'string') return firstNonCheckError.result;
  const nonCheckLink = resolved.find(
    (entry) => entry.result === null && !isPureCheckLink(entry.raw, key, scripts, 0, localVisited),
  );
  if (nonCheckLink) {
    if (nonCheckLink.linkHop) {
      const target = nonCheckLink.linkHop.value.trim().replace(/\s+/gu, ' ').replaceAll('"', "'");
      const shown = target.length > 80 ? `${target.slice(0, 77)}...` : target;
      return fail(
        `includes "${nonCheckLink.raw}" (script "${nonCheckLink.linkHop.key}" runs "${shown}"), which is not a recognized test runner. Check whether that command can write JUnit XML reports.`,
      );
    }
    return fail(`includes "${nonCheckLink.raw}", which is not a recognized test runner.`);
  }
  const firstError = resolved.find((entry) => typeof entry.result === 'string');
  return typeof firstError?.result === 'string'
    ? firstError.result
    : fail(`includes "${links.join(' && ')}".`);
}
