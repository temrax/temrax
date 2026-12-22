// Pure script, environment-prefix, `&&`-chain and task-runner parsing for the JavaScript and
// TypeScript preset (`docs/technologies/javascript.md`). Nothing here touches the filesystem or
// starts a process.
import { posix } from 'node:path';
import { commandWords } from '../commands/command-line.ts';

export type Runner = 'jest' | 'vitest' | 'playwright' | 'bun' | 'node';

export const unsupportedRunners = [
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

export const runnerMention =
  /\b(?:jest|vitest|playwright|mocha|ava|cypress|karma|jasmine|tap|uvu|tape|qunit|nightwatch|testcafe|codeceptjs|bun\s+test|node\s+[^\n]*--test)\b/u;

export interface EnvAssignment {
  readonly name: string;
  readonly value: string;
}

export interface TaskFilter {
  readonly negated: boolean;
  readonly expression: string;
}

export type TaskRunnerTool = 'turbo' | 'lage' | 'nx' | 'pnpm' | 'yarn' | 'npm';

export interface ParsedTaskRunner {
  readonly tool: TaskRunnerTool;
  readonly tasks: readonly string[];
  readonly filters: readonly TaskFilter[];
  readonly passthrough: readonly string[];
  readonly unsupportedFlag: string | null;
}

export type ParsedLink =
  | {
      readonly kind: 'runner';
      readonly runner: Runner;
      readonly args: readonly string[];
      readonly stripped: boolean;
      readonly hadCoverage: boolean;
      readonly conflict: string | null;
      readonly env: readonly EnvAssignment[];
    }
  | {
      readonly kind: 'task-runner';
      readonly taskRunner: ParsedTaskRunner;
      readonly env: readonly EnvAssignment[];
    }
  | {
      readonly kind: 'run-all';
      readonly patterns: readonly string[];
      readonly env: readonly EnvAssignment[];
    }
  | { readonly kind: 'dotenv'; readonly detail: string; readonly raw: string }
  | { readonly kind: 'build-or-check'; readonly label: string; readonly raw: string }
  | { readonly kind: 'unsupported'; readonly runner: string }
  | { readonly kind: 'shell'; readonly raw: string }
  | { readonly kind: 'unknown'; readonly raw: string; readonly env: readonly EnvAssignment[] };

export interface ResolvedChainLink {
  readonly raw: string;
  readonly label: string;
  readonly parsed: ParsedLink;
}

export type ParsedChain =
  | { readonly kind: 'empty' }
  | { readonly kind: 'shell' }
  | {
      readonly kind: 'links';
      readonly links: readonly ResolvedChainLink[];
      readonly followed: boolean;
      readonly isChain: boolean;
    };

const vitestNonTestSubcommands = new Set(['bench', 'typecheck', 'list', 'init', 'related', 'dev']);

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
  'turbo',
  'lage',
  'nx',
  'cross-env',
  'dotenv',
  'npm-run-all',
  'npm-run-all2',
  'run-s',
  'run-p',
  ...unsupportedRunners,
]);

const nonTestCheckTools = new Set([
  'tsc',
  'vue-tsc',
  'svelte-check',
  'eslint',
  'prettier',
  'biome',
  'oxlint',
  'stylelint',
  'knip',
  'sherif',
  'publint',
  'attw',
  'depcheck',
  'markdownlint',
  'tsc-files',
  'tsup',
  'tsdown',
  'esbuild',
  'rollup',
  'webpack',
  'parcel',
  'swc',
  'babel',
  'rimraf',
  'graphql-codegen',
  'size-limit',
]);

const nonTestScriptName =
  /^(?:build|compile|bundle|typecheck|type-check|check-types|types|lint|format|fmt|prettier|eslint|biome|oxlint|clean|codegen|generate|prisma:generate|db:generate)(?:[:_-].*)?$|^test:(?:typecheck|types|lint|code|other|format|check|style)$/u;

const envAssignmentPattern = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/su;
const credentialWord = /TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|APIKEY/u;
const credentialParts = new Set(['KEY', 'KEYS', 'PAT', 'PWD', 'AUTH', 'COOKIE']);

export function isRealTestScript(script: string | undefined): script is string {
  return script !== undefined && script.length > 0 && !/no test specified/u.test(script);
}

/** Matches `isWithheldName` in `@temrax/schema/config` so withheld names are refused at discovery. */
export function isWithheldEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    /^(?:TEMRAX_|LD_|DYLD_|NODE_OPTIONS$)/u.test(upper) ||
    credentialWord.test(upper) ||
    upper.split('_').some((part) => credentialParts.has(part))
  );
}

/**
 * Splits a script strictly on unquoted `&&` chains. Rejects every other shell operator (`||`, `;`,
 * `|`, single `&`, redirects, subshells, `$` / backtick expansion) and open quotes.
 */
export function splitAndChain(script: string): readonly string[] | null {
  const links: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < script.length; index += 1) {
    const ch = script[index]!;
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '$' || ch === '`') return null;
      current += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '&' && script[index + 1] === '&') {
      const trimmed = current.trim();
      if (trimmed.length === 0) return null;
      links.push(trimmed);
      current = '';
      index += 1;
      continue;
    }
    if (/[|&;<>$`()\r\n]/u.test(ch)) return null;
    current += ch;
  }
  if (quote !== null) return null;
  const trimmed = current.trim();
  if (trimmed.length === 0) return null;
  links.push(trimmed);
  return links;
}

function stripExecPrefix(words: readonly string[]): readonly string[] {
  if (words.length === 0) return words;
  const first = words[0]!;
  if (first === 'npx' || first === 'yarn' || first === 'pnpm' || first === 'bunx') {
    let offset = 1;
    while (
      offset < words.length &&
      (words[offset] === '--no-install' ||
        words[offset] === 'exec' ||
        words[offset] === '-s' ||
        words[offset] === '--silent')
    )
      offset += 1;
    return words.slice(offset);
  }
  if (first === 'bun' && words[1] === 'x') return words.slice(2);
  return words;
}

function extractEnvPrefix(words: readonly string[]):
  | {
      readonly kind: 'ok';
      readonly env: readonly EnvAssignment[];
      readonly rest: readonly string[];
    }
  | { readonly kind: 'dotenv'; readonly detail: string }
  | { readonly kind: 'shell' } {
  const env: EnvAssignment[] = [];
  let index = 0;
  while (index < words.length) {
    const match = envAssignmentPattern.exec(words[index]!);
    if (!match) break;
    env.push({ name: match[1]!, value: match[2]! });
    index += 1;
  }
  const afterInline = words.slice(index);
  const unwrapped = stripExecPrefix(afterInline);
  if (unwrapped[0] === 'cross-env-shell') return { kind: 'shell' };
  if (unwrapped[0] === 'cross-env') {
    let offset = 1;
    while (offset < unwrapped.length) {
      const match = envAssignmentPattern.exec(unwrapped[offset]!);
      if (!match) break;
      env.push({ name: match[1]!, value: match[2]! });
      offset += 1;
    }
    if (unwrapped[offset] === '--') offset += 1;
    const rest = unwrapped.slice(offset);
    if (rest.length === 0) return { kind: 'ok', env, rest: [] };
    if (stripExecPrefix(rest)[0] === 'dotenv' || stripExecPrefix(rest)[0] === 'dotenv-cli')
      return { kind: 'dotenv', detail: rest.slice(0, 3).join(' ') };
    return { kind: 'ok', env, rest };
  }
  if (unwrapped[0] === 'dotenv' || unwrapped[0] === 'dotenv-cli') {
    const separator = unwrapped.indexOf('--');
    const detail = (separator === -1 ? unwrapped.slice(0, 3) : unwrapped.slice(0, separator)).join(
      ' ',
    );
    return { kind: 'dotenv', detail };
  }
  return { kind: 'ok', env, rest: afterInline };
}

/**
 * Checks whether every fixed environment variable in front of a runner is already set to that exact
 * value by the runner itself when started in Temrax's clean environment.
 */
export function unhandledEnvAssignments(
  env: readonly EnvAssignment[],
  runner: Runner | null,
): { readonly withheld: readonly EnvAssignment[]; readonly fixed: readonly EnvAssignment[] } {
  const withheld: EnvAssignment[] = [];
  const fixed: EnvAssignment[] = [];
  for (const entry of env) {
    if (isWithheldEnvName(entry.name)) {
      withheld.push(entry);
      continue;
    }
    const carried =
      (runner === 'jest' || runner === 'vitest') &&
      entry.name === 'NODE_ENV' &&
      entry.value === 'test';
    if (!carried) fixed.push(entry);
  }
  return { withheld, fixed };
}

function quoteWord(word: string): string {
  if (!/[\s"']/u.test(word)) return word;
  return word.includes('"') ? `'${word}'` : `"${word}"`;
}

/**
 * Follows a single script indirection within the same `package.json` (for example
 * `"test": "pnpm test:app"`, `"node --run test-backend"`, or `"pnpm test:app --watch=false"`),
 * strictly one hop and never recursively.
 */
export function followOneScriptStep(
  script: string | undefined,
  selfKey: string,
  scripts: Readonly<Record<string, string>>,
): { readonly value: string | undefined; readonly followed: boolean; readonly target?: string } {
  if (!isRealTestScript(script)) return { value: script, followed: false };
  const words = commandWords(script);
  if (words === null || words.length === 0) return { value: script, followed: false };

  let target: string | undefined;
  let extraStart = words.length;
  if (words[0] === 'node' && words[1] === '--run' && words[2] !== undefined) {
    target = words[2];
    extraStart = 3;
  } else if (
    (words[0] === 'npm' || words[0] === 'pnpm' || words[0] === 'yarn' || words[0] === 'bun') &&
    words[1] === 'run' &&
    words[2] !== undefined
  ) {
    target = words[2];
    extraStart = 3;
  } else if (
    (words[0] === 'npm' || words[0] === 'pnpm' || words[0] === 'yarn') &&
    words[1] === 'test'
  ) {
    target = 'test';
    extraStart = 2;
  } else if (
    (words[0] === 'pnpm' || words[0] === 'yarn' || words[0] === 'bun') &&
    words[1] !== undefined
  ) {
    target = words[1];
    extraStart = 2;
  }

  if (
    target === undefined ||
    target.startsWith('-') ||
    target === selfKey ||
    (target !== 'test' && directRunnersAndBuiltins.has(target)) ||
    !Object.hasOwn(scripts, target)
  )
    return { value: script, followed: false };

  const extra = words.slice(extraStart);
  if (
    extra.some(
      (arg) =>
        arg === '--workspaces' ||
        arg === '-ws' ||
        arg === '-w' ||
        arg === '--workspace' ||
        arg.startsWith('--workspace=') ||
        arg === '-r' ||
        arg === '--recursive' ||
        arg === '--filter' ||
        arg.startsWith('--filter=') ||
        arg === '-F' ||
        arg === '--prefix' ||
        arg === '--dir' ||
        arg === '-C',
    )
  )
    return { value: script, followed: false };

  const trailing = extra[0] === '--' ? extra.slice(1) : extra;
  const resolved = scripts[target]!;
  if (trailing.length === 0) return { value: resolved, followed: true, target };
  const suffix = trailing.map(quoteWord).join(' ');
  return { value: `${resolved} ${suffix}`, followed: true, target };
}

function parseFilterArg(raw: string): TaskFilter {
  if (raw.startsWith('!')) return { negated: true, expression: raw.slice(1) };
  return { negated: false, expression: raw };
}

function splitPassthrough(words: readonly string[]): {
  readonly main: readonly string[];
  readonly passthrough: readonly string[];
} {
  const index = words.indexOf('--');
  if (index === -1) return { main: words, passthrough: [] };
  return { main: words.slice(0, index), passthrough: words.slice(index + 1) };
}

function parseTurbo(words: readonly string[]): ParsedTaskRunner | null {
  const { main, passthrough } = splitPassthrough(words);
  let start = 1;
  if (main[1] === 'run') start = 2;
  const boolFlags = new Set([
    '--continue',
    '--parallel',
    '--no-cache',
    '--force',
    '--no-daemon',
    '--summarize',
    '--color',
    '--no-color',
    '--only',
    '--dry',
    '--dry-run',
  ]);
  const valueFlags = new Set([
    '--concurrency',
    '--output-logs',
    '--log-order',
    '--log-prefix',
    '--verbosity',
    '--ui',
    '--cache-dir',
    '--framework-inference',
    '--env-mode',
  ]);
  const tasks: string[] = [];
  const filters: TaskFilter[] = [];
  let unsupportedFlag: string | null = null;
  for (let index = start; index < main.length; index += 1) {
    const arg = main[index]!;
    if (arg === '--affected' || arg === '--since' || arg.startsWith('--since=')) {
      unsupportedFlag = arg;
      break;
    }
    if (arg === '--filter' || arg === '-F') {
      const value = main[index + 1];
      if (value === undefined) return null;
      filters.push(parseFilterArg(value));
      index += 1;
      continue;
    }
    if (arg.startsWith('--filter=')) {
      filters.push(parseFilterArg(arg.slice('--filter='.length)));
      continue;
    }
    if (arg.startsWith('-F=')) {
      filters.push(parseFilterArg(arg.slice('-F='.length)));
      continue;
    }
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (boolFlags.has(arg) || (eq !== -1 && boolFlags.has(flag))) continue;
    if (valueFlags.has(flag)) {
      if (eq === -1) index += 1;
      continue;
    }
    if (arg.startsWith('-')) {
      unsupportedFlag = arg;
      break;
    }
    tasks.push(arg);
  }
  if (tasks.length === 0 && unsupportedFlag === null) return null;
  return { tool: 'turbo', tasks, filters, passthrough, unsupportedFlag };
}

function parseLage(words: readonly string[]): ParsedTaskRunner | null {
  const { main, passthrough } = splitPassthrough(words);
  let start = 1;
  if (main[1] === 'run') start = 2;
  const boolFlags = new Set([
    '--continue',
    '--no-cache',
    '--grouped',
    '--verbose',
    '--reset-cache',
    '--profile',
    '--skip-local-cache',
  ]);
  const valueFlags = new Set(['--concurrency', '--reporter', '--npm-client', '--log-level']);
  const tasks: string[] = [];
  const filters: TaskFilter[] = [];
  let unsupportedFlag: string | null = null;
  for (let index = start; index < main.length; index += 1) {
    const arg = main[index]!;
    if (arg === '--since' || arg.startsWith('--since=')) {
      unsupportedFlag = arg;
      break;
    }
    if (arg === '--scope' || arg === '--to') {
      const value = main[index + 1];
      if (value === undefined) return null;
      filters.push({ negated: false, expression: value });
      index += 1;
      continue;
    }
    if (arg.startsWith('--scope=') || arg.startsWith('--to=')) {
      filters.push({ negated: false, expression: arg.slice(arg.indexOf('=') + 1) });
      continue;
    }
    if (arg === '--ignore') {
      const value = main[index + 1];
      if (value === undefined) return null;
      filters.push({ negated: true, expression: value });
      index += 1;
      continue;
    }
    if (arg.startsWith('--ignore=')) {
      filters.push({ negated: true, expression: arg.slice('--ignore='.length) });
      continue;
    }
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (boolFlags.has(arg) || (eq !== -1 && boolFlags.has(flag))) continue;
    if (valueFlags.has(flag)) {
      if (eq === -1) index += 1;
      continue;
    }
    if (arg.startsWith('-')) {
      unsupportedFlag = arg;
      break;
    }
    tasks.push(arg);
  }
  if (tasks.length === 0 && unsupportedFlag === null) return null;
  return { tool: 'lage', tasks, filters, passthrough, unsupportedFlag };
}

function parseNx(words: readonly string[]): ParsedTaskRunner | null {
  const { main, passthrough } = splitPassthrough(words);
  if (main[1] === 'affected') {
    return {
      tool: 'nx',
      tasks: [],
      filters: [],
      passthrough,
      unsupportedFlag: 'affected',
    };
  }
  if (main[1] !== 'run-many') return null;
  const boolFlags = new Set(['--all', '--nx-ignore-cycles', '--skip-nx-cache', '--verbose']);
  const valueFlags = new Set(['--maxParallel', '--output-style', '--configuration']);
  const tasks: string[] = [];
  const filters: TaskFilter[] = [];
  let unsupportedFlag: string | null = null;
  for (let index = 2; index < main.length; index += 1) {
    const arg = main[index]!;
    if (arg === '-t' || arg === '--target' || arg === '--targets') {
      let consumed = false;
      while (index + 1 < main.length && !main[index + 1]!.startsWith('-')) {
        for (const item of main[index + 1]!.split(',')) {
          if (item.length > 0) tasks.push(item);
        }
        index += 1;
        consumed = true;
      }
      if (!consumed) return null;
      continue;
    }
    if (arg.startsWith('--target=') || arg.startsWith('--targets=') || arg.startsWith('-t=')) {
      for (const item of arg.slice(arg.indexOf('=') + 1).split(',')) {
        if (item.length > 0) tasks.push(item);
      }
      continue;
    }
    if (arg === '-p' || arg === '--projects') {
      while (index + 1 < main.length && !main[index + 1]!.startsWith('-')) {
        for (const item of main[index + 1]!.split(',')) {
          if (item.length > 0) filters.push(parseFilterArg(item));
        }
        index += 1;
      }
      continue;
    }
    if (arg.startsWith('--projects=') || arg.startsWith('-p=')) {
      for (const item of arg.slice(arg.indexOf('=') + 1).split(',')) {
        if (item.length > 0) filters.push(parseFilterArg(item));
      }
      continue;
    }
    if (arg === '--exclude') {
      const value = main[index + 1];
      if (value === undefined) return null;
      for (const item of value.split(',')) {
        if (item.length > 0) filters.push({ negated: true, expression: item });
      }
      index += 1;
      continue;
    }
    if (arg.startsWith('--exclude=')) {
      for (const item of arg.slice('--exclude='.length).split(',')) {
        if (item.length > 0) filters.push({ negated: true, expression: item });
      }
      continue;
    }
    if (arg === '--parallel' || arg.startsWith('--parallel=')) {
      if (arg === '--parallel' && main[index + 1] !== undefined && /^\d+$/u.test(main[index + 1]!))
        index += 1;
      continue;
    }
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (boolFlags.has(arg) || (eq !== -1 && boolFlags.has(flag))) continue;
    if (valueFlags.has(flag)) {
      if (eq === -1) index += 1;
      continue;
    }
    if (arg.startsWith('-')) {
      unsupportedFlag = arg;
      break;
    }
    unsupportedFlag = arg;
    break;
  }
  if (tasks.length === 0 && unsupportedFlag === null) return null;
  return { tool: 'nx', tasks, filters, passthrough, unsupportedFlag };
}

function parsePnpmWorkspaceTask(words: readonly string[]): ParsedTaskRunner | null {
  if (words[0] !== 'pnpm') return null;
  const { main, passthrough } = splitPassthrough(words);
  const boolFlags = new Set([
    '--if-present',
    '--parallel',
    '--stream',
    '--no-bail',
    '--aggregate-output',
    '-s',
    '--silent',
    '--color',
    '--no-color',
  ]);
  const valueFlags = new Set(['--workspace-concurrency', '--reporter']);
  let recursive = false;
  const filters: TaskFilter[] = [];
  const positionals: string[] = [];
  let unsupportedFlag: string | null = null;
  for (let index = 1; index < main.length; index += 1) {
    const arg = main[index]!;
    if (arg === '-r' || arg === '--recursive') {
      recursive = true;
      continue;
    }
    if (arg === '--filter' || arg === '-F') {
      const value = main[index + 1];
      if (value === undefined) return null;
      filters.push(parseFilterArg(value));
      index += 1;
      continue;
    }
    if (arg.startsWith('--filter=')) {
      filters.push(parseFilterArg(arg.slice('--filter='.length)));
      continue;
    }
    if (arg.startsWith('-F=')) {
      filters.push(parseFilterArg(arg.slice('-F='.length)));
      continue;
    }
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (boolFlags.has(arg) || (eq !== -1 && boolFlags.has(flag))) continue;
    if (valueFlags.has(flag)) {
      if (eq === -1) index += 1;
      continue;
    }
    if (arg.startsWith('-')) {
      unsupportedFlag = arg;
      break;
    }
    positionals.push(arg);
  }
  if (!recursive && filters.length === 0) return null;
  let taskIndex = 0;
  if (positionals[0] === 'run') taskIndex = 1;
  const task = positionals[taskIndex];
  if (task === undefined || task === 'exec' || task === 'dlx') return null;
  const extraPassthrough = [...positionals.slice(taskIndex + 1), ...passthrough];
  return {
    tool: 'pnpm',
    tasks: [task],
    filters,
    passthrough: extraPassthrough,
    unsupportedFlag,
  };
}

function parseYarnWorkspaceTask(words: readonly string[]): ParsedTaskRunner | null {
  if (words[0] !== 'yarn') return null;
  const { main, passthrough } = splitPassthrough(words);
  if (main[1] === 'workspace' && main[2] !== undefined) {
    const filter = parseFilterArg(main[2]);
    let taskIndex = 3;
    if (main[3] === 'run') taskIndex = 4;
    const task = main[taskIndex];
    if (task === undefined || task.startsWith('-')) return null;
    return {
      tool: 'yarn',
      tasks: [task],
      filters: [filter],
      passthrough: [...main.slice(taskIndex + 1), ...passthrough],
      unsupportedFlag: null,
    };
  }
  if (main[1] !== 'workspaces') return null;
  if (main[2] === 'run' && main[3] !== undefined) {
    return {
      tool: 'yarn',
      tasks: [main[3]],
      filters: [],
      passthrough: [...main.slice(4), ...passthrough],
      unsupportedFlag: null,
    };
  }
  if (main[2] !== 'foreach') return null;
  const boolFlags = new Set([
    '-A',
    '--all',
    '-R',
    '--recursive',
    '-p',
    '--parallel',
    '-i',
    '--interlaced',
    '-t',
    '--topological',
    '--topological-dev',
    '-v',
    '--verbose',
    '--no-private',
    '-W',
    '--worktree',
  ]);
  const filters: TaskFilter[] = [];
  let index = 3;
  let unsupportedFlag: string | null = null;
  for (; index < main.length; index += 1) {
    const arg = main[index]!;
    if (arg === 'run') {
      index += 1;
      break;
    }
    if (arg === '--since' || arg.startsWith('--since=')) {
      unsupportedFlag = arg;
      break;
    }
    if (arg === '--include' || arg === '--from') {
      const value = main[index + 1];
      if (value === undefined) return null;
      filters.push({ negated: false, expression: value });
      index += 1;
      continue;
    }
    if (arg === '--exclude') {
      const value = main[index + 1];
      if (value === undefined) return null;
      filters.push({ negated: true, expression: value });
      index += 1;
      continue;
    }
    if (boolFlags.has(arg)) continue;
    if (arg === '-j' || arg === '--jobs') {
      index += 1;
      continue;
    }
    if (arg.startsWith('-')) {
      unsupportedFlag = arg;
      break;
    }
    break;
  }
  const task = main[index];
  if (task === undefined && unsupportedFlag === null) return null;
  return {
    tool: 'yarn',
    tasks: task === undefined ? [] : [task],
    filters,
    passthrough: task === undefined ? passthrough : [...main.slice(index + 1), ...passthrough],
    unsupportedFlag,
  };
}

function parseNpmWorkspaceTask(words: readonly string[]): ParsedTaskRunner | null {
  if (words[0] !== 'npm') return null;
  const { main, passthrough } = splitPassthrough(words);
  let allWorkspaces = false;
  const filters: TaskFilter[] = [];
  const positionals: string[] = [];
  let unsupportedFlag: string | null = null;
  for (let index = 1; index < main.length; index += 1) {
    const arg = main[index]!;
    if (arg === '--workspaces' || arg === '-ws') {
      allWorkspaces = true;
      continue;
    }
    if (arg === '-w' || arg === '--workspace') {
      const value = main[index + 1];
      if (value === undefined) return null;
      filters.push({ negated: false, expression: value });
      index += 1;
      continue;
    }
    if (arg.startsWith('--workspace=')) {
      filters.push({ negated: false, expression: arg.slice('--workspace='.length) });
      continue;
    }
    if (arg === '--if-present' || arg === '--silent' || arg === '-s') continue;
    if (arg.startsWith('-')) {
      unsupportedFlag = arg;
      break;
    }
    positionals.push(arg);
  }
  if (!allWorkspaces && filters.length === 0) return null;
  let task: string | undefined;
  if (positionals[0] === 'test') task = 'test';
  else if (positionals[0] === 'run') task = positionals[1];
  if (task === undefined) return null;
  return { tool: 'npm', tasks: [task], filters, passthrough, unsupportedFlag };
}

function parseRunAll(words: readonly string[]): readonly string[] | null {
  const unwrapped = stripExecPrefix(words);
  const head = unwrapped[0];
  if (head !== 'npm-run-all' && head !== 'npm-run-all2' && head !== 'run-s' && head !== 'run-p')
    return null;
  const valueFlags = new Set(['--max-parallel', '--npm-path', '--node-path']);
  const patterns: string[] = [];
  for (let index = 1; index < unwrapped.length; index += 1) {
    const arg = unwrapped[index]!;
    if (arg === '--') break;
    if (valueFlags.has(arg)) {
      index += 1;
      continue;
    }
    if (arg.startsWith('-')) continue;
    patterns.push(arg);
  }
  return patterns.length > 0 ? patterns : null;
}

export function expandRunAllPatterns(
  patterns: readonly string[],
  selfKey: string,
  scripts: Readonly<Record<string, string>>,
): readonly string[] | null {
  const keys = Object.keys(scripts).sort();
  const matched: string[] = [];
  for (const pattern of patterns) {
    if (pattern.includes('*')) {
      const escaped = pattern
        .split('*')
        .map((part) => part.replace(/[\\^$.+?()[\]{}|]/gu, '\\$&'))
        .join('.*');
      const regex = new RegExp(`^${escaped}$`, 'u');
      const hits = keys.filter((key) => key !== selfKey && regex.test(key));
      if (hits.length === 0) return null;
      for (const hit of hits) if (!matched.includes(hit)) matched.push(hit);
    } else {
      if (pattern === selfKey || !Object.hasOwn(scripts, pattern)) return null;
      if (!matched.includes(pattern)) matched.push(pattern);
    }
  }
  return matched;
}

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

function isNonTestBuildOrCheck(words: readonly string[]): boolean {
  const unwrapped = stripExecPrefix(words);
  const head = unwrapped[0];
  if (head === undefined) return false;
  if (nonTestCheckTools.has(head)) return true;
  if (
    (head === 'vite' || head === 'next' || head === 'nuxt' || head === 'astro') &&
    (unwrapped[1] === 'build' || unwrapped[1] === 'typegen' || unwrapped[1] === 'check')
  )
    return true;
  if (head === 'prisma' && unwrapped[1] === 'generate') return true;
  if (
    (words[0] === 'npm' || words[0] === 'pnpm' || words[0] === 'yarn' || words[0] === 'bun') &&
    ((words[1] === 'run' && words[2] !== undefined && nonTestScriptName.test(words[2])) ||
      (words[1] !== undefined && nonTestScriptName.test(words[1])))
  )
    return true;
  if (words[0] === 'node' && words[1] === '--run' && words[2] !== undefined)
    return nonTestScriptName.test(words[2]);
  return false;
}

export function parseScriptLink(link: string): ParsedLink {
  const words = commandWords(link);
  if (words === null) return { kind: 'shell', raw: link };
  if (words.length === 0) return { kind: 'unknown', raw: link, env: [] };

  const envResult = extractEnvPrefix(words);
  if (envResult.kind === 'shell') return { kind: 'shell', raw: link };
  if (envResult.kind === 'dotenv') return { kind: 'dotenv', detail: envResult.detail, raw: link };
  const { env, rest } = envResult;
  if (rest.length === 0) return { kind: 'unknown', raw: link, env };

  const runAll = parseRunAll(rest);
  if (runAll !== null) return { kind: 'run-all', patterns: runAll, env };

  const unwrapped = stripExecPrefix(rest);
  const taskRunner =
    (unwrapped[0] === 'turbo' ? parseTurbo(unwrapped) : null) ??
    (unwrapped[0] === 'lage' ? parseLage(unwrapped) : null) ??
    (unwrapped[0] === 'nx' ? parseNx(unwrapped) : null) ??
    parsePnpmWorkspaceTask(rest) ??
    parseYarnWorkspaceTask(rest) ??
    parseNpmWorkspaceTask(rest);
  if (taskRunner !== null) {
    if (
      taskRunner.unsupportedFlag === null &&
      taskRunner.tasks.length > 0 &&
      taskRunner.tasks.every((task) => nonTestScriptName.test(task.replace(/^\/\/#/u, '')))
    )
      return { kind: 'build-or-check', label: rest.join(' '), raw: link };
    return { kind: 'task-runner', taskRunner, env };
  }

  if (rest[0] === 'node') {
    const rawArgs = rest.slice(1);
    if (rawArgs.includes('--test')) {
      const filtered = filterRunnerArgs(rawArgs, new Set(['--watch']), new Set<string>(), (arg) =>
        arg === '--test-reporter' ||
        arg.startsWith('--test-reporter=') ||
        arg === '--test-reporter-destination' ||
        arg.startsWith('--test-reporter-destination=')
          ? arg
          : null,
      );
      return { kind: 'runner', runner: 'node', ...filtered, hadCoverage: false, env };
    }
    if (isNonTestBuildOrCheck(rest))
      return { kind: 'build-or-check', label: rest.join(' '), raw: link };
    return { kind: 'unknown', raw: link, env };
  }

  if (rest[0] === 'bun' && rest[1] === 'test') {
    const filtered = filterRunnerArgs(
      rest.slice(2),
      new Set(['--watch']),
      new Set(['--reporter', '--reporter-outfile']),
      (arg) =>
        arg === '-u' || arg === '--update-snapshots' || arg.startsWith('--coverage-threshold')
          ? arg
          : null,
    );
    return { kind: 'runner', runner: 'bun', ...filtered, hadCoverage: false, env };
  }

  const tool = unwrapped[0];
  if (tool === undefined) return { kind: 'unknown', raw: link, env };

  if (unsupportedRunners.includes(tool as (typeof unsupportedRunners)[number]))
    return { kind: 'unsupported', runner: tool };

  const toolArgs = unwrapped.slice(1);

  if (tool === 'jest') {
    const hadCoverage = toolArgs.includes('--coverage');
    const filtered = filterRunnerArgs(
      toolArgs,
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
    return { kind: 'runner', runner: 'jest', ...filtered, hadCoverage, env };
  }

  if (tool === 'vitest') {
    let offset = 0;
    let stripped = false;
    if (toolArgs[0] === 'run') offset = 1;
    else if (toolArgs[0] === 'watch') {
      offset = 1;
      stripped = true;
    } else if (toolArgs[0] !== undefined && vitestNonTestSubcommands.has(toolArgs[0])) {
      return { kind: 'unknown', raw: link, env };
    }
    const rawVitestArgs = toolArgs.slice(offset);
    const hadCoverage = rawVitestArgs.some(
      (arg) => arg === '--coverage' || arg === '--coverage=true',
    );
    const filtered = filterRunnerArgs(
      rawVitestArgs,
      new Set(['--run', '--watch', '--watchAll', '--ui', '--open']),
      new Set(['--reporter', '--outputFile']),
      (arg) =>
        arg === '-u' ||
        arg === '--update' ||
        arg.startsWith('--update=') ||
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
      hadCoverage,
      conflict: filtered.conflict,
      env,
    };
  }

  if (tool === 'playwright') {
    if (toolArgs[0] !== 'test') return { kind: 'unknown', raw: link, env };
    const filtered = filterRunnerArgs(
      toolArgs.slice(1),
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
      hadCoverage: false,
      conflict: filtered.conflict,
      env,
    };
  }

  if (isNonTestBuildOrCheck(rest))
    return { kind: 'build-or-check', label: rest.join(' '), raw: link };

  return { kind: 'unknown', raw: link, env };
}

/**
 * Resolves a manifest script into one or more `&&`-separated links, following at most one
 * same-manifest script indirection (`npm/pnpm/yarn/bun [run]` or `node --run`) either at the
 * whole-script level or on each individual `&&` link.
 */
export function parseScriptChain(
  script: string | undefined,
  selfKey: string,
  scripts: Readonly<Record<string, string>>,
): ParsedChain {
  if (!isRealTestScript(script)) return { kind: 'empty' };
  const topStep = followOneScriptStep(script, selfKey, scripts);
  const effective = topStep.value;
  if (!isRealTestScript(effective)) return { kind: 'empty' };

  const rawLinks = splitAndChain(effective);
  if (rawLinks === null) return { kind: 'shell' };

  const links: ResolvedChainLink[] = [];
  let followed = topStep.followed;
  const isChain = rawLinks.length > 1;
  for (const rawLink of rawLinks) {
    if (topStep.followed) {
      links.push({ raw: rawLink, label: rawLink, parsed: parseScriptLink(rawLink) });
      continue;
    }
    const linkStep = followOneScriptStep(rawLink, selfKey, scripts);
    if (linkStep.followed && isRealTestScript(linkStep.value)) {
      followed = true;
      const expanded = splitAndChain(linkStep.value);
      if (expanded === null) {
        links.push({
          raw: linkStep.value,
          label: linkStep.target ?? rawLink,
          parsed: { kind: 'shell', raw: linkStep.value },
        });
        continue;
      }
      for (const subLink of expanded) {
        const parsed = parseScriptLink(subLink);
        const label =
          parsed.kind === 'build-or-check' && linkStep.target !== undefined
            ? linkStep.target
            : subLink;
        links.push({ raw: subLink, label, parsed });
      }
      continue;
    }
    links.push({ raw: rawLink, label: rawLink, parsed: parseScriptLink(rawLink) });
  }
  return { kind: 'links', links, followed, isChain: isChain || links.length > 1 };
}

export function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replace(/^\.\/|\/+$/gu, '');
  const segments = normalized.split('/');
  let source = '^';
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    const isLast = index === segments.length - 1;
    if (segment === '**') {
      source += isLast ? '.*' : '(?:.+/)?';
    } else {
      const part = segment
        .split('*')
        .map((literal) => literal.replace(/[\\^$.+?()[\]{}|]/gu, '\\$&'))
        .join('[^/]*');
      source += part + (isLast ? '' : '/');
    }
  }
  return new RegExp(`${source}$`, 'u');
}

export function filterWorkspaceMembers(
  members: readonly { readonly folder: string; readonly name: string | null }[],
  filters: readonly TaskFilter[],
):
  | { readonly outcome: 'ok'; readonly members: readonly string[] }
  | { readonly outcome: 'unsupported'; readonly filter: string } {
  for (const filter of filters) {
    if (
      filter.expression.includes('...') ||
      filter.expression.includes('^') ||
      filter.expression.includes('[') ||
      filter.expression.includes(']')
    )
      return { outcome: 'unsupported', filter: (filter.negated ? '!' : '') + filter.expression };
  }
  const matches = (
    member: { readonly folder: string; readonly name: string | null },
    expression: string,
  ): boolean => {
    if (expression.startsWith('./') || expression.includes('/') || expression.includes('*')) {
      const normalized = expression.replace(/^\.\/|\/+$/gu, '');
      if (normalized.endsWith('/**')) {
        const prefix = normalized.slice(0, -3);
        return member.folder === prefix || member.folder.startsWith(`${prefix}/`);
      }
      return globToRegExp(expression).test(member.folder);
    }
    return (
      member.name === expression ||
      member.folder === expression ||
      posix.basename(member.folder) === expression
    );
  };
  const positive = filters.filter((filter) => !filter.negated);
  const negative = filters.filter((filter) => filter.negated);
  const selected = members
    .filter(
      (member) =>
        (positive.length === 0 || positive.some((filter) => matches(member, filter.expression))) &&
        !negative.some((filter) => matches(member, filter.expression)),
    )
    .map((member) => member.folder);
  return { outcome: 'ok', members: selected };
}

/**
 * Whether `args` only narrows or formats an already-unfiltered full run of the same runner and
 * default config (for example `--project app`, `--changed origin/main`, or a test file path).
 */
export function isSubsetOnlyArgs(runner: Runner, args: readonly string[]): boolean {
  const disallowed = new Set(['--config', '-c', '--root', '-r', '--projects', '--env']);
  for (const arg of args) {
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (disallowed.has(flag)) return false;
    if (runner === 'vitest' && (flag === '--environment' || flag === '--mode')) return false;
    if (runner === 'jest' && flag === '--rootDir') return false;
  }
  const subsetValueFlags = new Set([
    '--project',
    '--selectProjects',
    '--changed',
    '--grep',
    '-g',
    '--testNamePattern',
    '-t',
    '--testPathPattern',
    '--testPathIgnorePatterns',
    '--exclude',
    '--maxWorkers',
    '-w',
    '--shard',
    '--pool',
    '--bail',
    '--browser',
    '--workers',
    '--timeout',
    '--testTimeout',
    '--test-name-pattern',
    '--test-concurrency',
  ]);
  const subsetBoolFlags = new Set([
    '--changed',
    '--silent',
    '--verbose',
    '--runInBand',
    '--passWithNoTests',
    '--bail',
    '--no-file-parallelism',
    '--typecheck',
  ]);
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (!arg.startsWith('-')) continue;
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (subsetValueFlags.has(flag)) {
      if (eq === -1 && index + 1 < args.length && !args[index + 1]!.startsWith('-')) index += 1;
      continue;
    }
    if (subsetBoolFlags.has(flag)) continue;
    return false;
  }
  return true;
}

function prefixMemberPath(member: string, rawPath: string): string | null {
  if (rawPath.startsWith('/') || /^[A-Za-z]:/u.test(rawPath)) return null;
  const joined = posix.normalize(`${member}/${rawPath}`);
  if (joined === '..' || joined.startsWith('../')) return null;
  return joined;
}

/**
 * Rewrites member-relative file/config arguments so a workspace member's own test script can be
 * executed from the repository root (`cwd: '.'`) without losing its member scope.
 */
export function scopeArgsForMember(
  runner: Runner,
  member: string,
  args: readonly string[],
): { readonly args: readonly string[]; readonly unsupported: string | null } {
  if (runner === 'vitest') {
    const rewritten: string[] = [];
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index]!;
      if ((arg === '--root' || arg === '-r') && index + 1 < args.length) {
        const scoped = prefixMemberPath(member, args[index + 1]!);
        if (scoped === null) return { args: [], unsupported: arg };
        rewritten.push(arg, scoped);
        index += 1;
        continue;
      }
      if (arg.startsWith('--root=') || arg.startsWith('-r=')) {
        const eq = arg.indexOf('=');
        const scoped = prefixMemberPath(member, arg.slice(eq + 1));
        if (scoped === null) return { args: [], unsupported: arg };
        rewritten.push(`${arg.slice(0, eq + 1)}${scoped}`);
        continue;
      }
      rewritten.push(arg);
    }
    return { args: rewritten, unsupported: null };
  }

  if (runner === 'jest' || runner === 'playwright') {
    const rewritten: string[] = [];
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index]!;
      if ((arg === '--config' || arg === '-c') && index + 1 < args.length) {
        const scoped = prefixMemberPath(member, args[index + 1]!);
        if (scoped === null) return { args: [], unsupported: arg };
        rewritten.push(arg, scoped);
        index += 1;
        continue;
      }
      if (arg.startsWith('--config=') || arg.startsWith('-c=')) {
        const eq = arg.indexOf('=');
        const scoped = prefixMemberPath(member, arg.slice(eq + 1));
        if (scoped === null) return { args: [], unsupported: arg };
        rewritten.push(`${arg.slice(0, eq + 1)}${scoped}`);
        continue;
      }
      rewritten.push(arg);
    }
    return { args: rewritten, unsupported: null };
  }

  if (runner === 'node') {
    const pathFlags = new Set(['--import', '--require', '-r', '--loader', '--test-global-setup']);
    const valueFlags = new Set([
      ...pathFlags,
      '--conditions',
      '-C',
      '--test-name-pattern',
      '--test-skip-pattern',
      '--test-concurrency',
      '--test-timeout',
      '--test-shard',
      '--test-isolation',
      '--test-coverage-exclude',
      '--test-coverage-include',
      '--test-coverage-lines',
      '--test-coverage-branches',
      '--test-coverage-functions',
    ]);
    const rewritten: string[] = [];
    let hasPositional = false;
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index]!;
      if (arg.startsWith('-')) {
        const eq = arg.indexOf('=');
        const flag = eq === -1 ? arg : arg.slice(0, eq);
        if (pathFlags.has(flag)) {
          const rawValue = eq === -1 ? args[index + 1] : arg.slice(eq + 1);
          if (rawValue === undefined) return { args: [], unsupported: arg };
          if (rawValue.startsWith('./') || rawValue.startsWith('../')) {
            const scoped = prefixMemberPath(member, rawValue);
            if (scoped === null) return { args: [], unsupported: arg };
            if (eq === -1) {
              rewritten.push(flag, `./${scoped}`);
              index += 1;
            } else {
              rewritten.push(`${flag}=./${scoped}`);
            }
          } else if (eq === -1) {
            rewritten.push(flag, rawValue);
            index += 1;
          } else {
            rewritten.push(arg);
          }
          continue;
        }
        if (valueFlags.has(flag) && eq === -1 && index + 1 < args.length) {
          rewritten.push(arg, args[index + 1]!);
          index += 1;
          continue;
        }
        rewritten.push(arg);
        continue;
      }
      const scoped = prefixMemberPath(member, arg);
      if (scoped === null) return { args: [], unsupported: arg };
      rewritten.push(scoped);
      hasPositional = true;
    }
    if (!hasPositional) {
      rewritten.push(
        `${member}/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts}`,
        `${member}/test/**/*.{js,mjs,cjs,ts,mts,cts}`,
      );
    }
    return { args: rewritten, unsupported: null };
  }

  // Bun test
  const bunValueFlags = new Set([
    '--timeout',
    '--preload',
    '-r',
    '--config',
    '-c',
    '--test-name-pattern',
    '-t',
    '--bail',
    '--concurrency',
    '--max-concurrency',
    '--rerun-each',
    '--seed',
  ]);
  const rewritten: string[] = [];
  let hasPositional = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.startsWith('-')) {
      const eq = arg.indexOf('=');
      const flag = eq === -1 ? arg : arg.slice(0, eq);
      if (flag === '--preload' || flag === '-r' || flag === '--config' || flag === '-c') {
        const rawValue = eq === -1 ? args[index + 1] : arg.slice(eq + 1);
        if (rawValue === undefined) return { args: [], unsupported: arg };
        if (
          rawValue.startsWith('./') ||
          rawValue.startsWith('../') ||
          flag === '--config' ||
          flag === '-c'
        ) {
          const scoped = prefixMemberPath(member, rawValue);
          if (scoped === null) return { args: [], unsupported: arg };
          if (eq === -1) {
            rewritten.push(flag, rawValue.startsWith('./') ? `./${scoped}` : scoped);
            index += 1;
          } else {
            rewritten.push(`${flag}=${rawValue.startsWith('./') ? `./${scoped}` : scoped}`);
          }
          continue;
        }
      }
      if (bunValueFlags.has(flag) && eq === -1 && index + 1 < args.length) {
        rewritten.push(arg, args[index + 1]!);
        index += 1;
        continue;
      }
      rewritten.push(arg);
      continue;
    }
    const scoped = prefixMemberPath(member, arg);
    if (scoped === null) return { args: [], unsupported: arg };
    rewritten.push(scoped);
    hasPositional = true;
  }
  if (!hasPositional) rewritten.push(member);
  return { args: rewritten, unsupported: null };
}
