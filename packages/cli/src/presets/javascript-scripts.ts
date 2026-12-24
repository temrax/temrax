// Script, chain, wrapper, and task-runner analysis for the JavaScript preset
// (`docs/technologies/javascript.md`). Determines which known runner a script ends with, expands
// deterministic `&&` chains, `npm-run-all`, `turbo`, `lage`, and `pnpm -r`/`--filter`, and refuses
// contradicting flags, build/check links, dynamic filters, and unhandled orchestrators by name.
import { posix } from 'node:path';
import { commandWords } from '../commands/command-line.ts';
import {
  MOCHA_BUILTIN_REPORTERS,
  NON_TEST_SCRIPT,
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

const CHECK_TOOL =
  /^(?:tsc|vue-tsc|svelte-check|eslint|prettier|biome|oxlint|stylelint|cspell|knip|sherif|publint|attw|depcheck|markdownlint|tsup|tsdown|esbuild|rollup|webpack|parcel|swc|babel|rimraf|graphql-codegen|size-limit)$/u;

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
  node: /^--(?:watch|test-reporter(?:-destination)?(?:=.*)?)$/u,
  bun: /^(?:--watch|-u|--update-snapshots|--reporter(?:-outfile)?(?:=.*)?)$/u,
  jest: /^(?:--watch|--watchAll|-u|--updateSnapshot|--outputFile(?:=.*)?|--testResultsProcessor(?:=.*)?)$/u,
  vitest:
    /^(?:--watch(?:=true)?|--watchAll|--ui|--open|-u|--update(?:=.*)?|--updateSnapshot|--outputFile(?:=.*)?)$/u,
  playwright:
    /^(?:--ui|--headed|--debug|--watch|-u|--last-failed|--output(?:=.*)?|--reporter(?:=.*)?|--update-snapshots(?:=(?!none$).*)?)$/u,
  mocha:
    /^(?:--|-w|--watch(?:=true)?|--watch-files(?:=.*)?|--watch-ignore(?:=.*)?|--dry-run|--list-interfaces|--list-reporters|--pass-on-failing-test-suite|-O|--reporter-options?(?:=.*)?)$/u,
};

export const DEV_FLAG =
  /^(?:watch|-w|--watch|--watchAll|--ui|--open|--headed|--debug|-u|--update(?:=.*)?|--updateSnapshot|--update-snapshots(?:=.*)?)$/u;

const TASK_BOOL_FLAG =
  /^-(?:s|p|i|v|W)$|^--(?:continue|parallel|no-cache|force|no-daemon|if-present|silent|recursive|no-bail|stream|worktree)$/u;
const TASK_VALUE_FLAG = /^-j$|^--(?:concurrency|output-logs|log-order|ui|env-mode)$/u;
const FILTER_FLAG = /^-F$|^--(?:filter|scope|to|ignore)$/u;
const NODE_VALUE_FLAG =
  /^-(?:r|C)$|^--(?:import|require|loader|conditions|test-(?:global-setup|name-pattern|skip-pattern|concurrency|timeout|shard|isolation))$/u;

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

function unwrapCommand(words: readonly string[]) {
  let index = 0;
  while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[index]!)) index += 1;
  let wrapped = index > 0;
  let rest = words.slice(index);
  for (let step = 0; step < 3; step += 1) {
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
    } else {
      break;
    }
  }
  return { rest, wrapped, shell: false };
}

export function followScriptHop(
  link: string,
  selfKey: string,
  scripts: Readonly<Record<string, string>>,
) {
  const words = commandWords(link);
  if (!words || words.length < 2) return null;
  const [first, second, third] = words;
  const isRun =
    (first === 'node' && second === '--run') ||
    (/^(?:npm|pnpm|yarn|bun)$/u.test(first!) && second === 'run');
  const key = isRun
    ? third
    : second === 'test' && /^(?:npm|pnpm|yarn)$/u.test(first!)
      ? 'test'
      : /^(?:pnpm|yarn|bun)$/u.test(first!)
        ? second
        : undefined;
  if (
    !key ||
    key.startsWith('-') ||
    key === selfKey ||
    (!isRun && key !== 'test' && BUILTIN_COMMANDS.has(key)) ||
    !Object.hasOwn(scripts, key)
  ) {
    return null;
  }
  const rest = words.slice(isRun ? 3 : 2);
  if (
    rest.some((token) =>
      /^-(?:ws|w|r|F|C)$|^--(?:workspaces|workspace|recursive|filter|prefix|dir)(?:=|$)/u.test(
        token,
      ),
    )
  ) {
    return null;
  }
  return { key, value: scripts[key]!, extra: rest[0] === '--' ? rest.slice(1) : rest };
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
  if (!words || words[0] !== 'pnpm') return null;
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
  if (!words || (words[0] !== 'npm' && words[0] !== 'pnpm' && words[0] !== 'bun')) return null;
  const pm = words[0];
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
  if (tool !== 'turbo' && tool !== 'lage' && tool !== 'pnpm' && tool !== 'npm' && tool !== 'bun') {
    return null;
  }

  let index =
    (tool === 'turbo' || tool === 'lage' || tool === 'bun') && tokens[1] === 'run' ? 2 : 1;
  const tasks: string[] = [];
  const filters: ScriptFilter[] = [];
  const positional: string[] = [];
  let recursive = false;
  let unsupportedFlag: string | undefined;

  for (; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const [flag, inlineValue] = splitFlag(token);
    if (flag === '--affected' || flag === '--since') {
      unsupportedFlag = token;
      break;
    }
    if (tool === 'pnpm' && (flag === '-r' || flag === '--recursive')) {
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
      (tool === 'pnpm' || tool === 'npm' || tool === 'bun' ? positional : tasks).push(token);
    }
  }

  if (tool === 'turbo' || tool === 'lage') {
    return tasks.length || unsupportedFlag
      ? { tool, tasks, filters, passthrough, unsupportedFlag }
      : null;
  }
  if (tool === 'bun' && !filters.length) return null;
  if (!recursive && !filters.length) return null;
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
  const match = /^\/(.+)\/([a-z]*)$/u.exec(token);
  if (!match) return null;
  const [, body, flags] = match;
  if (
    !body ||
    body.length > 128 ||
    /[^iuv]/u.test(flags!) ||
    /(?:[+*]|\{\d+,?\d*\})\s*\)\s*[+*{]/u.test(body)
  ) {
    return null;
  }
  const restArgs = rest.slice(index + 1);
  if (restArgs.some((arg) => /^-(?:r|F|C)$|^--(?:recursive|filter|dir)(?:=|$)/u.test(arg))) {
    return null;
  }
  let regex: RegExp;
  try {
    regex = new RegExp(body, flags);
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

/** Whether a script (including `&&` chains, `run-s`/`run-p`, and hops) only runs build/check tools. */
export function isPureCheckScript(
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
    if (hop) return isPureCheckScript(hop.value, hop.key, scripts, depth + 1);
    const parsed = inspectScriptLink(raw);
    if (parsed.kind === 'check') return true;
    if (parsed.kind === 'run-all') {
      const expanded = expandRunAll(parsed.rest, selfKey, scripts);
      return Boolean(
        expanded &&
        expanded.every((name) => isPureCheckScript(scripts[name] ?? '', name, scripts, depth + 1)),
      );
    }
    return false;
  });
}

function expandRunAll(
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
  for (const filter of filters) {
    if (filter.expr.includes('...') || /[\^[\]]/u.test(filter.expr)) {
      return (filter.negated ? '!' : '') + filter.expr;
    }
  }
  const positive = filters
    .filter((filter) => !filter.negated)
    .map((filter) => matchingFolders(members, filter.expr));
  const negative = filters
    .filter((filter) => filter.negated)
    .map((filter) => matchingFolders(members, filter.expr));
  return members
    .filter(
      (member) =>
        (!positive.length || positive.some((set) => set.has(member.folder))) &&
        !negative.some((set) => set.has(member.folder)),
    )
    .map((member) => member.folder);
}

function isCheckCommand(words: readonly string[]): boolean {
  const inner = stripExecutor(words);
  const head = inner[0] ?? '';
  return (
    CHECK_TOOL.test(head) ||
    (/^(?:vite|next|nuxt|astro)$/u.test(head) &&
      /^(?:build|typegen|check)$/u.test(inner[1] ?? '')) ||
    (head === 'prisma' && inner[1] === 'generate') ||
    (/^(?:npm|pnpm|yarn|bun)$/u.test(words[0]!) &&
      NON_TEST_SCRIPT.test((words[1] === 'run' ? words[2] : words[1]) ?? '')) ||
    (words[0] === 'node' && words[1] === '--run' && NON_TEST_SCRIPT.test(words[2] ?? ''))
  );
}

export function nodePositionalArgs(args: readonly string[]): string[] {
  const positional: string[] = [];
  let afterDoubleDash = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (afterDoubleDash) {
      positional.push(arg);
      continue;
    }
    if (arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (arg.startsWith('-')) {
      if (NODE_VALUE_FLAG.test(arg) && !arg.includes('=')) index += 1;
      continue;
    }
    positional.push(arg);
  }
  return positional;
}

export function inspectScriptLink(link: string) {
  const words = commandWords(link);
  if (words === null) return { kind: 'shell' as const };
  const { rest, wrapped, shell } = unwrapCommand(words);
  if (shell) return { kind: 'shell' as const };
  if (!rest.length) return { kind: 'unknown' as const };
  const inner = stripExecutor(rest);
  if (/^(?:npm-run-all2?|run-[sp])$/u.test(inner[0] ?? '')) {
    return { kind: 'run-all' as const, rest };
  }
  if (
    rest[0] === 'pnpm' &&
    rest.some((token) => /^\/.+\/[a-z]*$/u.test(token)) &&
    !rest.some((token) => /^-(?:r|F|C)$|^--(?:recursive|filter|dir)(?:=|$)/u.test(token))
  ) {
    return { kind: 'pnpm-regex' as const, rest };
  }
  const skippedOrchestrator = unsupportedOrchestrator(rest);
  if (skippedOrchestrator) return { kind: 'orchestrator' as const, tool: skippedOrchestrator };

  const taskRunner = parseTaskRunner(rest);
  if (taskRunner) {
    if (
      !taskRunner.unsupportedFlag &&
      taskRunner.tasks.length > 0 &&
      taskRunner.tasks.every((task) => NON_TEST_SCRIPT.test(task.replace(/^\/\/#/u, '')))
    ) {
      return { kind: 'check' as const, label: rest.join(' ') };
    }
    return { kind: 'task' as const, taskRunner };
  }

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
      const jestArgs = args.slice(jestBinIndex + 1);
      return {
        ...matchedRunner('jest', jestArgs, {
          coverage: jestArgs.includes('--coverage'),
        }),
        wrapped: true,
      };
    }
    if (!args.includes('--test')) {
      return isCheckCommand(rest)
        ? { kind: 'check' as const, label: rest.join(' ') }
        : { kind: 'unknown' as const };
    }
    const nodePositional = nodePositionalArgs(args).length > 0;
    return matchedRunner('node', args, { nodePositional });
  }
  if (rest[0] === 'bun' && rest[1] === 'test') return matchedRunner('bun', rest.slice(2));

  const tool = inner[0] ?? '';
  if (UNSUPPORTED_RUNNERS.includes(tool)) return { kind: 'unsupported' as const, runner: tool };
  const args = inner.slice(1);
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
    const runArgs = vitestArgs[0] === 'run' ? vitestArgs.slice(1) : vitestArgs;
    const singleRun =
      vitestArgs[0] === 'run' ||
      vitestArgs.includes('--run') ||
      vitestArgs.includes('--watch=false');
    return {
      ...matchedRunner('vitest', runArgs, {
        addRun: !singleRun,
        coverage: runArgs.some((arg) => arg === '--coverage' || arg === '--coverage=true'),
      }),
      wrapped: wrapped || tool === 'vp',
    };
  }
  if (tool === 'vitest-preview' || (tool === 'playwright' && args[0] === 'install')) {
    return { kind: 'check' as const, label: rest.join(' ') };
  }
  if (tool === 'playwright' && args[0] === 'test') {
    return matchedRunner('playwright', args.slice(1));
  }
  return isCheckCommand(rest)
    ? { kind: 'check' as const, label: rest.join(' ') }
    : { kind: 'unknown' as const };
}

function expandTaskRunner(
  ctx: ScriptContext,
  scope: string,
  key: string,
  spec: TaskRunnerSpec,
  depth: number,
  passthrough: readonly string[],
): PlannedTarget[] | string {
  const file = manifestPath(scope);
  if (spec.unsupportedFlag) {
    return refuse(`Script "${key}" in ${file} uses "${spec.tool}" with "${spec.unsupportedFlag}".`);
  }
  const matched = filterMembers(ctx.members, spec.filters);
  if (typeof matched === 'string') {
    return refuse(`Script "${key}" in ${file} uses dynamic filter "${matched}".`);
  }
  const targets: PlannedTarget[] = [];
  const nextPassthrough = [...spec.passthrough, ...passthrough];
  for (const rawTask of spec.tasks) {
    const rootOnly = rawTask.startsWith('//#');
    const task = rootOnly ? rawTask.slice(3) : rawTask;
    const includeRoot =
      rootOnly ||
      (spec.tool === 'turbo' &&
        (ctx.turboRootTasks.has(task) ||
          (task !== 'test' && Object.hasOwn(ctx.rootScripts, task))));
    if (includeRoot && Object.hasOwn(ctx.rootScripts, task) && task !== key) {
      const sub = resolveScript(
        ctx,
        '.',
        task,
        ctx.rootScripts[task],
        ctx.rootScripts,
        depth + 1,
        nextPassthrough,
      );
      if (typeof sub === 'string') return sub;
      if (!sub) return refuse(`Task "${task}" in package.json is not a recognized test runner.`);
      targets.push(...sub);
      if (rootOnly) continue;
    }
    for (const member of ctx.members) {
      if (!matched.includes(member.folder)) continue;
      const memberScripts = scriptsOf(member.manifest);
      if (!isRealTestScript(memberScripts[task])) continue;
      const sub = resolveScript(
        ctx,
        member.folder,
        task,
        memberScripts[task],
        memberScripts,
        depth + 1,
        nextPassthrough,
      );
      if (typeof sub === 'string') return sub;
      if (!sub) {
        return refuse(
          `Script "${task}" in ${manifestPath(member.folder)} is not a recognized test runner.`,
        );
      }
      targets.push(...sub);
    }
  }
  return targets.length
    ? targets
    : refuse(
        `Task runner "${spec.tool}" in ${file} (${spec.tasks.join(', ')}) matched no member test script.`,
      );
}

export function isOwnLauncherCommand(
  value: string,
  selfKey: string,
  scripts: Readonly<Record<string, string>>,
  depth = 0,
): boolean {
  if (depth > 2) return false;
  const links = splitAndChain(value);
  if (!links) return false;
  for (const raw of links) {
    const hop = followScriptHop(raw, selfKey, scripts);
    if (hop) {
      if (isOwnLauncherCommand(hop.value, hop.key, scripts, depth + 1)) return true;
      continue;
    }
    const words = commandWords(raw);
    if (!words) continue;
    const { rest } = unwrapCommand(words);
    const inner = stripExecutor(rest);
    const head = inner[0] ?? '';
    const arg = inner[1] ?? '';
    if (head === 'node' && !inner.includes('--test') && !inner.includes('--run') && Boolean(arg)) {
      if (/\.(?:[cm]?[jt]s)$/u.test(arg) || arg.includes('/')) return true;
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

function isPrepOrCheckLink(
  raw: string,
  selfKey: string,
  scripts: Readonly<Record<string, string>>,
  depth = 0,
): boolean {
  if (depth > 2 || RUNNER_MENTION.test(raw)) return false;
  const hop = followScriptHop(raw, selfKey, scripts);
  if (hop) {
    const hopLinks = splitAndChain(hop.value);
    return Boolean(hopLinks?.every((part) => isPrepOrCheckLink(part, hop.key, scripts, depth + 1)));
  }
  const parsed = inspectScriptLink(raw);
  if (parsed.kind === 'check') return true;
  if (parsed.kind === 'run-all') {
    const names = expandRunAll(parsed.rest, selfKey, scripts);
    return Boolean(
      names?.every((name) => {
        const sub = scripts[name];
        const parts = sub ? splitAndChain(sub) : null;
        return Boolean(parts?.every((part) => isPrepOrCheckLink(part, name, scripts, depth + 1)));
      }),
    );
  }
  return parsed.kind === 'unknown';
}

function isPureCheckLink(
  raw: string,
  selfKey: string,
  scripts: Readonly<Record<string, string>>,
  depth = 0,
): boolean {
  if (depth > 2 || RUNNER_MENTION.test(raw)) return false;
  const hop = followScriptHop(raw, selfKey, scripts);
  if (hop) {
    if (
      NON_TEST_SCRIPT.test(hop.key) ||
      /^(?:docs|ts-check|type-?check|lint|format)/u.test(hop.key)
    ) {
      return true;
    }
    const hopLinks = splitAndChain(hop.value);
    return Boolean(hopLinks?.every((part) => isPureCheckLink(part, hop.key, scripts, depth + 1)));
  }
  const parsed = inspectScriptLink(raw);
  return parsed.kind === 'check';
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
): PlannedTarget[] | string | null {
  const fail = (why: string) => refuse(`Script "${key}" in ${manifestPath(scope)} ${why}`);
  const prefixHop = followPrefixHop(text, ctx);
  if (prefixHop) {
    if (depth >= 2) return fail('nests script runners too deeply.');
    const sub = resolveScript(
      ctx,
      prefixHop.folder,
      prefixHop.key,
      prefixHop.value,
      prefixHop.scripts,
      depth + 1,
      [...prefixHop.extra, ...passthrough],
    );
    if (Array.isArray(sub) && sub.length > 0) ctx.coveredNested?.add(prefixHop.folder);
    return sub;
  }
  const parsed = inspectScriptLink(text);
  if (parsed.kind === 'shell') return fail('uses shell syntax.');
  if (parsed.kind === 'unsupported')
    return refuse(`Temrax has no preset for ${parsed.runner} yet.`);
  if (parsed.kind === 'orchestrator')
    return fail(`uses "${parsed.tool}", which Temrax does not expand.`);
  if (parsed.kind === 'check') return fail(`includes build or check step "${parsed.label}".`);
  if (parsed.kind === 'task')
    return expandTaskRunner(ctx, scope, key, parsed.taskRunner, depth, passthrough);
  if (parsed.kind === 'run-all') {
    if (depth >= 2) return fail('nests script runners too deeply.');
    const names = expandRunAll(parsed.rest, key, scripts);
    if (!names) return fail(`references unexpanded pattern "${text}".`);
    const targets: PlannedTarget[] = [];
    const unsupportedNotes: { name: string; runner: string }[] = [];
    const failures: string[] = [];
    let hasOwnLauncher = false;
    for (const name of names) {
      const value = scripts[name];
      if (!value) continue;
      if (NON_TEST_SCRIPT.test(name) || isPureCheckLink(value, name, scripts, 0)) continue;
      const sub = resolveScript(ctx, scope, name, value, scripts, depth + 1, passthrough);
      if (Array.isArray(sub) && sub.length > 0) {
        targets.push(...sub);
      } else if (typeof sub === 'string' && /Temrax has no preset for (\S+) yet\./u.test(sub)) {
        const runner = /Temrax has no preset for (\S+) yet\./u.exec(sub)![1]!;
        unsupportedNotes.push({ name, runner });
      } else {
        if (!NON_TEST_SCRIPT.test(name) && isOwnLauncherCommand(value, name, scripts, 0)) {
          hasOwnLauncher = true;
        }
        failures.push(
          typeof sub === 'string'
            ? sub
            : refuse(`Script "${name}" in ${manifestPath(scope)} is not a recognized test runner.`),
        );
      }
    }
    if (targets.length > 0) {
      for (const note of unsupportedNotes) {
        ctx.notRun?.push({
          folder: scope,
          file: manifestPath(scope),
          reason: `runs ${note.runner} in "${note.name}", which Temrax has no preset for yet`,
        });
      }
      if (failures.length === 0) return targets;
      // When unit tests are already covered by run-all alongside non-unit integration/docs steps,
      // name the skipped steps under notRun if none is an own launcher of the main tests.
      if (!hasOwnLauncher) {
        for (const name of names) {
          const value = scripts[name];
          if (!value || NON_TEST_SCRIPT.test(name) || isPureCheckLink(value, name, scripts, 0)) {
            continue;
          }
          if (!targets.some((t) => t.scriptKey === name)) {
            ctx.notRun?.push({
              folder: scope,
              file: manifestPath(scope),
              reason: `runs "${name}" in "${key}", which Temrax does not run automatically`,
            });
          }
        }
        return targets;
      }
    }
    if (hasOwnLauncher && key === 'test' && scope === '.') return OWN_LAUNCHER_REFUSAL;
    if (unsupportedNotes.length > 0) {
      return refuse(`Temrax has no preset for ${unsupportedNotes[0]!.runner} yet.`);
    }
    return failures[0] ?? fail(`references unexpanded pattern "${text}".`);
  }
  if (parsed.kind === 'pnpm-regex') {
    if (depth >= 2) return fail('nests script runners too deeply.');
    const expanded = expandPnpmScriptRegex(parsed.rest, key, scripts);
    if (!expanded || expanded.keys.length === 0) {
      return fail(`references unexpanded pattern "${text}".`);
    }
    const targets: PlannedTarget[] = [];
    const nextPassthrough = [...expanded.extra, ...passthrough];
    for (const name of expanded.keys) {
      const sub = resolveScript(
        ctx,
        scope,
        name,
        scripts[name],
        scripts,
        depth + 1,
        nextPassthrough,
      );
      if (Array.isArray(sub) && sub.length > 0) {
        targets.push(...sub);
        continue;
      }
      if (NON_TEST_SCRIPT.test(name) || isPureCheckScript(scripts[name] ?? '', name, scripts, 0)) {
        continue;
      }
      return typeof sub === 'string'
        ? sub
        : refuse(`Script "${name}" in ${manifestPath(scope)} is not a recognized test runner.`);
    }
    return targets.length > 0
      ? targets
      : fail(`references pattern "${expanded.pattern}" matching no recognized test script.`);
  }
  if (parsed.kind === 'runner') {
    if (parsed.conflict) return fail(`uses "${parsed.conflict}", which contradicts a single run.`);
    const addRun = Boolean(
      parsed.addRun && !passthrough.includes('--run') && !passthrough.includes('--watch=false'),
    );
    return [
      {
        runner: parsed.runner,
        scope,
        ...(linkScriptKey ? { scriptKey: linkScriptKey } : {}),
        args: [...parsed.args, ...passthrough],
        passthrough,
        addRun,
        nodePositional: parsed.nodePositional,
        wrapped: parsed.wrapped,
        coverage: parsed.coverage,
      },
    ];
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
): PlannedTarget[] | string | null {
  if (!isRealTestScript(value)) return [];
  const fail = (why: string) => refuse(`Script "${key}" in ${manifestPath(scope)} ${why}`);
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
    );
    if (Array.isArray(resolvedRoot) && resolvedRoot.length === 1) {
      ctx.skippedRootScripts?.add(rootHop.key);
      return [{ ...resolvedRoot[0]!, scope, scriptKey: key, wrapped: true }];
    }
    return resolvedRoot;
  }
  const hop = followScriptHop(value, key, scripts);
  if (hop) {
    if (hopDepth >= 1 || depth >= 2) return fail('nests script runners too deeply.');
    return resolveScript(
      ctx,
      scope,
      hop.key,
      hop.value,
      scripts,
      depth + 1,
      [...hop.extra, ...passthrough],
      allowPrepLinks,
      hopDepth + 1,
    );
  }
  const links = splitAndChain(value);
  if (!links) return fail('uses shell syntax.');
  if (links.length === 1) {
    return resolveSingleLink(ctx, scope, key, links[0]!, scripts, depth, passthrough, key, false);
  }
  const resolved = links.map((raw) => {
    const linkHop = followScriptHop(raw, key, scripts);
    const result = linkHop
      ? resolveScript(ctx, scope, linkHop.key, linkHop.value, scripts, depth + 1, [
          ...linkHop.extra,
          ...passthrough,
        ])
      : resolveSingleLink(ctx, scope, key, raw, scripts, depth, passthrough, undefined, true);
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
    return resolved.flatMap((entry) => entry.result as PlannedTarget[]);
  }
  const last = resolved.at(-1)!;
  const lastTarget =
    Array.isArray(last.result) && last.result.length === 1 ? last.result[0]! : null;
  if (
    allowPrepLinks &&
    lastTarget &&
    lastTarget.runner !== 'playwright' &&
    !lastTarget.nodePositional &&
    resolved.slice(0, -1).every((entry) => isPrepOrCheckLink(entry.raw, key, scripts, 0))
  ) {
    return [{ ...lastTarget, scriptKey: key, wrapped: true }];
  }
  // Pure check/lint/spelling links before an unwrapped positional `node --test <globs>` command:
  // run `node --test` directly so `--test-reporter=junit` works before positional globs.
  if (
    allowPrepLinks &&
    lastTarget &&
    lastTarget.runner === 'node' &&
    lastTarget.nodePositional &&
    !lastTarget.wrapped &&
    resolved.slice(0, -1).every((entry) => isPureCheckLink(entry.raw, key, scripts, 0))
  ) {
    return [{ ...lastTarget, scriptKey: undefined, wrapped: true }];
  }
  // Multi-link chains of named scripts where some links are pure checks/builds alongside real test scripts
  // (e.g. vuejs/vue: `npm run ts-check && npm run test:types && npm run test:unit && ...`).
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
    nonRunnerLinks.every((entry) => isPureCheckLink(entry.raw, key, scripts, 0))
  ) {
    return runnerLinks.flatMap((entry) => entry.result as PlannedTarget[]);
  }
  if (
    resolved.slice(0, -1).some((entry) => Array.isArray(entry.result) && entry.result.length > 0) &&
    !Array.isArray(last.result)
  ) {
    return fail(`runs a test runner followed by "${last.raw}".`);
  }
  if (key === 'test' && scope === '.' && isOwnLauncherCommand(value, key, scripts, 0)) {
    return OWN_LAUNCHER_REFUSAL;
  }
  const firstNonCheckError = resolved.find(
    (entry) => typeof entry.result === 'string' && !isPureCheckLink(entry.raw, key, scripts, 0),
  );
  if (typeof firstNonCheckError?.result === 'string') return firstNonCheckError.result;
  const nonCheckLink = resolved.find(
    (entry) => entry.result === null && !isPureCheckLink(entry.raw, key, scripts, 0),
  );
  if (nonCheckLink) {
    return fail(`includes "${nonCheckLink.raw}", which is not a recognized test runner.`);
  }
  const firstError = resolved.find((entry) => typeof entry.result === 'string');
  return typeof firstError?.result === 'string'
    ? firstError.result
    : fail(`includes "${links.join(' && ')}".`);
}
