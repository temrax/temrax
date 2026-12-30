// Deterministic JavaScript workspace-dispatcher, thin-forwarding-launcher, direct node_modules
// runner, and built-in node --test reporter helpers. Reads tracked files only and never guesses.
import { posix } from 'node:path';
import { commandWords } from '../commands/command-line.ts';
import {
  globToRegExp,
  splitFlag,
  stripJsComments,
  type TestRunner,
  type WorkspaceMember,
} from './javascript-project.ts';
import type { PresetProject } from './types.ts';

const MAX_WRAPPER_BYTES = 32_768;

const NODE_VALUE_FLAG =
  /^-(?:r|C)$|^--(?:import|require|(?:experimental-)?loader|conditions|env-file(?:-if-exists)?|experimental-test-isolation|test-(?:global-setup|name-pattern|skip-pattern|concurrency|timeout|shard|isolation|reporter(?:-destination)?|coverage-(?:branches|functions|lines|include|exclude)))$/u;

const BUILTIN_NODE_TEST_REPORTERS = new Set(['spec', 'dot', 'tap', 'lcov', 'junit', 'default']);

const NON_REPORTER_NODE_CONFLICT = /^--(?:watch|inspect(?:-brk)?(?:=.*)?|debug(?:-brk)?(?:=.*)?)$/u;

const DIRECT_NODE_MODULES_RUNNER =
  /^(?:\.\/)?node_modules\/(?:(mocha)\/bin\/mocha(?:\.[cm]?js)?|(jest)\/bin\/jest(?:\.[cm]?js)?|(vitest)\/(?:bin\/vitest(?:\.[cm]?js)?|vitest\.mjs|dist\/cli\.js)|\.bin\/(mocha|jest|vitest))$/u;

const WRAPPER_RUNNER_CONFLICTS: Record<TestRunner, RegExp> = {
  node: /^--(?:watch|inspect(?:-brk)?(?:=.*)?|debug(?:-brk)?(?:=.*)?|test-reporter(?:-destination)?(?:=.*)?)$/u,
  bun: /^(?:--watch|--inspect(?:-brk)?(?:=.*)?|--debug(?:-brk)?(?:=.*)?|-u|--update-snapshots|--reporter(?:-outfile)?(?:=.*)?)$/u,
  jest: /^(?:--watch|--watchAll|--inspect(?:-brk)?(?:=.*)?|--debug(?:-brk)?(?:=.*)?|-u|--updateSnapshot|--outputFile(?:=.*)?|--testResultsProcessor(?:=.*)?|--reporters?(?:=.*)?|-b|--bail(?:=(?!false$|0$).*)?)$/u,
  vitest:
    /^(?:--watch(?:=true)?|--watchAll|--ui|--open|--inspect(?:-brk)?(?:=.*)?|--debug(?:-brk)?(?:=.*)?|-u|--update(?:=.*)?|--updateSnapshot|--outputFile(?:=.*)?|--reporters?(?:=.*)?)$/u,
  playwright:
    /^(?:--ui|--headed|--debug(?:=.*)?|--watch|--inspect(?:-brk)?(?:=.*)?|-u|--last-failed|--output(?:=.*)?|--reporter(?:=.*)?|--update-snapshots(?:=(?!none$).*)?)$/u,
  mocha:
    /^(?:--|-w|--watch(?:=true)?|--watch-files(?:=.*)?|--watch-ignore(?:=.*)?|--inspect(?:-brk)?(?:=.*)?|--debug(?:-brk)?(?:=.*)?|--dry-run|--list-interfaces|--list-reporters|--pass-on-failing-test-suite|-O|--reporter-options?(?:=.*)?|-R|--reporter(?:=.*)?)$/u,
};

function hasWrapperConflict(runner: TestRunner, args: readonly string[]): boolean {
  const pattern = WRAPPER_RUNNER_CONFLICTS[runner];
  return args.some((arg) => arg === '--' || pattern.test(arg));
}

export interface ForwardedLauncher {
  readonly runner: TestRunner;
  readonly addRun: boolean;
}

// Node stops reading options at the script path. Later flags belong to the script.
export function runsNodeTests(args: readonly string[]): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === '--test') return true;
    if (arg === '--' || arg === '-' || !arg.startsWith('-')) return false;
    if (NODE_VALUE_FLAG.test(arg)) index += 1;
  }
  return false;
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

/** Recognizes direct `./node_modules/<runner>/...` CLI entrypoints tied strictly to their package. */
export function parseDirectNodeModulesRunner(word: string): 'mocha' | 'jest' | 'vitest' | null {
  const match = DIRECT_NODE_MODULES_RUNNER.exec(word.replaceAll('\\', '/'));
  if (!match) return null;
  return (match[1] ?? match[2] ?? match[3] ?? match[4]) as 'mocha' | 'jest' | 'vitest';
}

/**
 * Strips built-in `node --test` display reporter flags (`--test-reporter=spec|dot|tap|...` and
 * `--test-reporter-destination=stdout|stderr`) when no custom reporter file, file destination, or
 * non-reporter conflict (`--watch`, `--inspect`, `--debug`) is present.
 */
export function stripBuiltinNodeTestReporter(args: readonly string[]): readonly string[] | null {
  const cleaned: string[] = [];
  let stripped = false;
  let afterDoubleDash = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (afterDoubleDash) {
      cleaned.push(arg);
      continue;
    }
    if (arg === '--') {
      afterDoubleDash = true;
      cleaned.push(arg);
      continue;
    }
    if (NON_REPORTER_NODE_CONFLICT.test(arg)) return null;
    const [flag, inline] = splitFlag(arg);
    if (flag === '--test-reporter') {
      const value = inline ?? args[index + 1];
      if (!value || !BUILTIN_NODE_TEST_REPORTERS.has(value)) return null;
      if (inline === undefined) index += 1;
      stripped = true;
      continue;
    }
    if (flag === '--test-reporter-destination') {
      const value = inline ?? args[index + 1];
      if (value !== 'stdout' && value !== 'stderr') return null;
      if (inline === undefined) index += 1;
      stripped = true;
      continue;
    }
    cleaned.push(arg);
  }
  return stripped ? cleaned : null;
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
  const normalizedBody = body.replace(/\$\(\s*dirname\s+["']?\$0["']?\s*\)/gu, '.');
  const bodyWords = commandWords(normalizedBody);
  if (!bodyWords || bodyWords.length === 0) return null;

  const head = bodyWords[0]!.replaceAll('\\', '/');
  const binMatch =
    /^(?:(?:\S*\/)?node_modules\/\.bin\/(jest|vitest|mocha)|(jest|vitest|mocha))$/u.exec(head);
  if (binMatch) {
    const runner = (binMatch[1] ?? binMatch[2]) as 'jest' | 'vitest' | 'mocha';
    if (!allowedDeps.has(runner)) return null;
    const runnerArgs = bodyWords.slice(1);
    if (hasWrapperConflict(runner, runnerArgs)) return null;
    return {
      runner,
      addRun: runner === 'vitest' && !runnerArgs.some((arg) => arg === 'run' || arg === '--run'),
    };
  }
  if (head === 'bun' && bodyWords[1] === 'test') {
    const runnerArgs = bodyWords.slice(2);
    if (hasWrapperConflict('bun', runnerArgs)) return null;
    return { runner: 'bun', addRun: false };
  }
  if (head === 'node') {
    const bodyArgs = bodyWords.slice(1);
    if (!bodyArgs.includes('--test')) return null;
    if (hasWrapperConflict('node', bodyArgs) || nodePositionalArgs(bodyArgs).length > 0) {
      return null;
    }
    return { runner: 'node', addRun: false };
  }
  return null;
}

function splitTopLevelCallArgs(callWithParens: string): string[] {
  const inner = callWithParens.slice(1, -1);
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let quote: '"' | "'" | '`' | null = null;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (quote) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
    } else if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
    } else if (ch === ',' && depth === 0) {
      parts.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(inner.slice(start));
  return parts;
}

function extractSingleSpawnArgsExpr(stripped: string): string | null {
  const spawnPattern = /\b(Bun\.spawn(?:Sync)?|spawnSync|spawn|execFileSync|execFile)\s*\(/gu;
  const spawns = [...stripped.matchAll(spawnPattern)];
  if (spawns.length !== 1) return null;
  const callName = spawns[0]![1]!;
  const openParen = spawns[0]!.index! + spawns[0]![0].length - 1;
  let depth = 0;
  let quote: '"' | "'" | '`' | null = null;
  for (let i = openParen; i < stripped.length; i += 1) {
    const ch = stripped[i]!;
    if (quote) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
    } else if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        const callArgs = splitTopLevelCallArgs(stripped.slice(openParen, i + 1));
        return callName.startsWith('Bun.spawn') ? (callArgs[0] ?? null) : (callArgs[1] ?? null);
      }
    }
  }
  return null;
}

function arrayLiteralElements(expr: string): string[] | null {
  const trimmed = expr.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null;
  return splitTopLevelCallArgs(trimmed).map((item) => item.trim());
}

function isUnmodifiedSpreadElement(
  element: string,
  yargsForward: boolean,
  allowedAliases: ReadonlySet<string>,
): boolean {
  if (/^\.\.\.\s*process\.argv\.slice\(\s*2\s*\)$/u.test(element)) return true;
  if (yargsForward && /^\.\.\.\s*argv\._$/u.test(element)) return true;
  const spreadAlias = /^\.\.\.\s*([A-Za-z_$][A-Za-z0-9_$]*)$/u.exec(element);
  return Boolean(spreadAlias && allowedAliases.has(spreadAlias[1]!));
}

const JS_HARDCODED_CONFLICT =
  /['"](?:--(?:reporters?|outputFile|test-reporter(?:-destination)?|watch(?:All)?|update(?:Snapshot|-snapshots)?|ui|open|testResultsProcessor)(?:=|['"])|-[uRwOb]['"]|--['"]|--bail(?:=(?!0['"]|false['"])|['"]))/u;

function isSingleUseBinding(stripped: string, name: string): boolean {
  // Count identifier occurrences outside string literals and property accesses (`obj.name`):
  // exactly 2 (`const name = ...` and its sole read-only forwarding site, including `...name`).
  // Any mutation (`args.length = 0`, `args.push(...)`, `args.splice(...)`, reassignment, helper
  // call, etc.) introduces a 3rd occurrence and is rejected.
  const withoutStrings = stripped.replace(
    /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/gu,
    "''",
  );
  const withoutProps = withoutStrings.replace(/(?<=[$\w)\]])\.[A-Za-z_$][A-Za-z0-9_$]*/gu, '');
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return [...withoutProps.matchAll(new RegExp(`\\b${escaped}\\b`, 'gu'))].length === 2;
}

function forwardedSpawnArgSources(
  stripped: string,
  spawnArgsExpr: string,
  yargsForward: boolean,
): readonly string[] | null {
  if (yargsForward && [...stripped.matchAll(/\bargv\._\b/gu)].length !== 1) return null;

  // 1. Exact unmodified single-use alias: `const extra = process.argv.slice(2);`
  const directAliases = new Set<string>();
  const directDeclPattern =
    /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*process\.argv\.slice\(\s*2\s*\)\s*(?=;|\r?\n|$)/gu;
  for (const match of stripped.matchAll(directDeclPattern)) {
    const name = match[1]!;
    if (isSingleUseBinding(stripped, name)) directAliases.add(name);
  }

  // 2. Exact unmodified single-use array wrapper: `const args = [..., ...process.argv.slice(2)]`
  //    (or `...argv._` / `...extra`).
  const arrayAliases = new Map<string, string>();
  const arrayDeclPattern = /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(\[)/gu;
  for (const match of stripped.matchAll(arrayDeclPattern)) {
    const name = match[1]!;
    if (!isSingleUseBinding(stripped, name)) continue;
    const openBracket = match.index! + match[0].length - 1;
    let depth = 0;
    let quote: '"' | "'" | '`' | null = null;
    let closeBracket = -1;
    for (let i = openBracket; i < stripped.length; i += 1) {
      const ch = stripped[i]!;
      if (quote) {
        if (ch === '\\') i += 1;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') quote = ch;
      else if (ch === '[') depth += 1;
      else if (ch === ']') {
        depth -= 1;
        if (depth === 0) {
          closeBracket = i;
          break;
        }
      }
    }
    if (closeBracket === -1) continue;
    const after = stripped.slice(closeBracket + 1);
    if (/^\s*(?:\.|\[)/u.test(after)) continue;
    const literal = stripped.slice(openBracket, closeBracket + 1);
    const elems = arrayLiteralElements(literal);
    if (elems?.some((el) => isUnmodifiedSpreadElement(el, yargsForward, directAliases))) {
      arrayAliases.set(name, literal);
    }
  }

  const allAliases = new Set([...directAliases, ...arrayAliases.keys()]);
  const trimmedSpawn = spawnArgsExpr.trim();
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(trimmedSpawn)) {
    if (!allAliases.has(trimmedSpawn)) return null;
    const rhs = arrayAliases.get(trimmedSpawn);
    return rhs ? [trimmedSpawn, rhs] : [trimmedSpawn];
  }
  const spawnElems = arrayLiteralElements(trimmedSpawn);
  if (!spawnElems) return null;
  const matched = spawnElems.filter((el) =>
    isUnmodifiedSpreadElement(el, yargsForward, allAliases),
  );
  if (matched.length === 0) return null;
  const sources = [trimmedSpawn];
  for (const el of matched) {
    const spreadAlias = /^\.\.\.\s*([A-Za-z_$][A-Za-z0-9_$]*)$/u.exec(el);
    const rhs = spreadAlias ? arrayAliases.get(spreadAlias[1]!) : undefined;
    if (rhs) sources.push(rhs);
  }
  return sources;
}

function hasLoopAroundSpawn(stripped: string): boolean {
  const spawnPattern = /\b(?:Bun\.spawn(?:Sync)?|spawnSync|spawn|execFileSync|execFile)\s*\(/gu;
  const spawns = [...stripped.matchAll(spawnPattern)];
  if (spawns.length !== 1) return true;
  const spawnIdx = spawns[0]!.index!;
  const loopPattern = /\b(?:for|while)\s*\(/gu;
  for (const match of stripped.matchAll(loopPattern)) {
    const start = match.index!;
    if (start > spawnIdx) break;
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
  const spawnArgsExpr = extractSingleSpawnArgsExpr(stripped);
  if (!spawnArgsExpr) return null;
  const yargsForward =
    /['"]unknown-options-as-args['"]\s*:\s*true/u.test(stripped) &&
    /\.\.\.\s*argv\._\b/u.test(stripped);
  const argSources = forwardedSpawnArgSources(stripped, spawnArgsExpr, yargsForward);
  if (!argSources) return null;

  // Reject hardcoded conflicting flags in the forwarded spawn args unconditionally (including yargs
  // wrappers), and across the whole script for non-yargs wrappers.
  if (argSources.some((src) => JS_HARDCODED_CONFLICT.test(src))) return null;
  if (!yargsForward && JS_HARDCODED_CONFLICT.test(stripped)) return null;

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
  const isShellWrapper = resolved.endsWith('.sh') || /^#!.*\b(?:ba|da|z|a|k)?sh\b/u.test(text);
  let forwarded: ForwardedLauncher | null = null;
  if (isShellWrapper) {
    if (trailingArgs.includes('--')) return null;
    forwarded = inspectShellWrapper(text, allowedDeps);
  } else if (/\.[cm]?[jt]sx?$/iu.test(resolved)) {
    forwarded = inspectJsWrapper(text, resolved, paths, read, allowedDeps);
  }
  if (!forwarded) return null;
  if (hasWrapperConflict(forwarded.runner, trailingArgs)) return null;
  if (
    forwarded.runner === 'node' &&
    (trailingArgs.includes('--') || nodePositionalArgs(trailingArgs).length > 0)
  ) {
    return null;
  }
  return forwarded;
}

function parseSemver(version: string): readonly [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)$/u.exec(version.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/**
 * Classifies whether a manifest dependency spec pointing at a local workspace package name is a
 * certain local workspace edge (`'local'`), definitely not a workspace edge (never guessed — treated
 * conservatively as `'uncertain'` so non-matching version ranges like `^3.0.0` vs local `1.0.0`
 * refuse rather than silently picking or dropping a package).
 */
function classifyWorkspaceDepEdge(spec: unknown, localVersion: unknown): 'local' | 'uncertain' {
  if (typeof spec !== 'string') return 'uncertain';
  const trimmed = spec.trim();
  if (!trimmed) return 'uncertain';
  if (
    trimmed === '*' ||
    trimmed === 'workspace:*' ||
    trimmed === 'workspace:^' ||
    trimmed === 'workspace:~'
  ) {
    return 'local';
  }
  const effective = trimmed.startsWith('workspace:') ? trimmed.slice('workspace:'.length) : trimmed;
  if (typeof localVersion !== 'string') return 'uncertain';
  const local = parseSemver(localVersion);
  if (!local) return trimmed === localVersion ? 'local' : 'uncertain';
  const [lMaj, lMin, lPat] = local;

  const exact = parseSemver(effective.startsWith('=') ? effective.slice(1) : effective);
  if (exact) {
    return exact[0] === lMaj && exact[1] === lMin && exact[2] === lPat ? 'local' : 'uncertain';
  }
  if (effective.startsWith('^')) {
    const req = parseSemver(effective.slice(1));
    if (!req) return 'uncertain';
    const [rMaj, rMin, rPat] = req;
    const ok =
      rMaj > 0
        ? lMaj === rMaj && (lMin > rMin || (lMin === rMin && lPat >= rPat))
        : rMin > 0
          ? lMaj === 0 && lMin === rMin && lPat >= rPat
          : lMaj === 0 && lMin === 0 && lPat === rPat;
    return ok ? 'local' : 'uncertain';
  }
  if (effective.startsWith('~')) {
    const req = parseSemver(effective.slice(1));
    if (!req) return 'uncertain';
    const [rMaj, rMin, rPat] = req;
    return lMaj === rMaj && lMin === rMin && lPat >= rPat ? 'local' : 'uncertain';
  }
  return 'uncertain';
}

/**
 * Resolves a deterministic pnpm/Turborepo workspace dependency-graph filter (`<pkg>...`,
 * `<pkg>^...`, `...<pkg>`, `...^<pkg>`, `...<pkg>...`) against exact tracked workspace manifests.
 * Returns `null` for Git ranges (`[...]`), globs, directories, unknown/ambiguous package names,
 * or any uncertain/non-matching dependency version range against a local workspace package.
 */
export function resolveWorkspaceGraphFilter(
  members: readonly WorkspaceMember[],
  expr: string,
): ReadonlySet<string> | null {
  if (!expr || /[[\]{}*?\s!]/u.test(expr)) return null;
  const match = /^(\.\.\.(\^)?)?([^.^]+)((\^)?\.\.\.)?$/u.exec(expr);
  if (!match) return null;
  const [, depPrefix, prefixExcl, baseName, depSuffix, suffixExcl] = match;
  if (!depPrefix && !depSuffix) return null;
  if (depPrefix && depSuffix && (prefixExcl || suffixExcl)) return null;

  const matchedSeeds = members.filter((member) => member.name === baseName);
  if (matchedSeeds.length !== 1) return null;
  const seed = matchedSeeds[0]!;

  const nameToMember = new Map<string, WorkspaceMember>();
  for (const member of members) {
    if (member.name) nameToMember.set(member.name, member);
  }

  const depsOf = new Map<string, string[]>();
  const dependentsOf = new Map<string, string[]>();
  for (const member of members) {
    const directDeps = new Set<string>();
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies'] as const) {
      const record = member.manifest[section];
      if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
      for (const [depName, spec] of Object.entries(record as Record<string, unknown>)) {
        const isLocalProtocol =
          typeof spec === 'string' && /^(?:workspace|link|portal):/u.test(spec.trim());
        const target = nameToMember.get(depName);
        if (!target) {
          if (isLocalProtocol) return null;
          continue;
        }
        if (target.folder === member.folder) continue;
        if (classifyWorkspaceDepEdge(spec, target.manifest['version']) === 'uncertain') {
          return null;
        }
        directDeps.add(target.folder);
      }
    }
    const peerRecord = member.manifest['peerDependencies'];
    if (peerRecord && typeof peerRecord === 'object' && !Array.isArray(peerRecord)) {
      for (const [depName, spec] of Object.entries(peerRecord as Record<string, unknown>)) {
        if (typeof spec !== 'string' || !/^(?:workspace|link|portal):/u.test(spec.trim())) continue;
        const target = nameToMember.get(depName);
        if (!target) return null;
        if (target.folder === member.folder) continue;
        if (classifyWorkspaceDepEdge(spec, target.manifest['version']) === 'uncertain') {
          return null;
        }
        directDeps.add(target.folder);
      }
    }
    depsOf.set(member.folder, [...directDeps]);
    for (const targetFolder of directDeps) {
      const list = dependentsOf.get(targetFolder) ?? [];
      list.push(member.folder);
      dependentsOf.set(targetFolder, list);
    }
  }

  const walk = (start: string, edges: ReadonlyMap<string, readonly string[]>) => {
    const visited = new Set<string>();
    const queue = [start];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const next of edges.get(current) ?? []) {
        if (visited.has(next)) continue;
        visited.add(next);
        queue.push(next);
      }
    }
    return visited;
  };

  const selected = new Set<string>();
  const excludeSeed = Boolean(prefixExcl || suffixExcl);
  if (!excludeSeed) selected.add(seed.folder);
  if (depSuffix) {
    for (const folder of walk(seed.folder, depsOf)) selected.add(folder);
  }
  if (depPrefix) {
    for (const folder of walk(seed.folder, dependentsOf)) selected.add(folder);
  }
  return selected.size > 0 ? selected : null;
}

/**
 * Verifies that `lerna.json` (when present) does not declare workspace packages outside the
 * already-resolved workspace `members`, so expanding `lerna run` cannot silently drop packages.
 */
export function lernaPackagesMatchWorkspaces(
  paths: readonly string[],
  read: PresetProject['read'],
  members: readonly WorkspaceMember[],
): boolean {
  if (members.length === 0) return false;
  if (!paths.includes('lerna.json')) return true;
  const raw = read('lerna.json');
  if (!raw) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const record = parsed as Record<string, unknown>;
  if (record['useWorkspaces'] === true) return true;
  const patterns = record['packages'];
  const rawGlobs = Array.isArray(patterns) ? patterns : ['packages/*'];
  if (!rawGlobs.every((item): item is string => typeof item === 'string' && item.length > 0)) {
    return false;
  }
  if (rawGlobs.some((glob) => glob.startsWith('!'))) return false;

  const memberSet = new Set(members.map((member) => member.folder));
  const regexes = rawGlobs.map((glob) =>
    globToRegExp(glob.replace(/^\.\//u, '').replace(/\/+$/u, '')),
  );
  const lernaSet = new Set<string>();
  for (const entry of paths) {
    if (posix.basename(entry) !== 'package.json' || entry === 'package.json') continue;
    if (/(?:^|\/)node_modules\//u.test(entry)) continue;
    const folder = posix.dirname(entry);
    if (regexes.some((re) => re.test(folder))) {
      lernaSet.add(folder);
    }
  }
  if (lernaSet.size !== memberSet.size) return false;
  for (const folder of lernaSet) {
    if (!memberSet.has(folder)) return false;
  }
  return true;
}

/**
 * Whether a workspace root's `"test"` script is strictly an informational `echo`/`printf` notice
 * (optionally followed by `&& exit <n>`), with no shell expansion, pipes, or runner invocation.
 */
export function isWorkspaceRootEchoPlaceholder(rawTest: string | undefined): boolean {
  if (!rawTest) return false;
  const trimmed = rawTest.trim();
  if (!trimmed || /[\r\n|;<>`$]/u.test(trimmed)) return false;
  // Split strictly on unquoted `&&` (no `||`, no `&`).
  const parts: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (quote) {
      if (quote === '"' && (ch === '$' || ch === '`')) return false;
      current += ch;
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
    } else if (ch === '&' && trimmed[i + 1] === '&') {
      if (!current.trim()) return false;
      parts.push(current.trim());
      current = '';
      i += 1;
    } else if (ch === '&') {
      return false;
    } else {
      current += ch;
    }
  }
  if (quote !== null || !current.trim()) return false;
  parts.push(current.trim());
  if (parts.length < 1 || parts.length > 2) return false;

  const firstWords = commandWords(parts[0]!);
  if (!firstWords || (firstWords[0] !== 'echo' && firstWords[0] !== 'printf')) return false;
  if (parts.length === 2) {
    const secondWords = commandWords(parts[1]!);
    if (!secondWords || secondWords[0] !== 'exit' || secondWords.length > 2) return false;
    if (secondWords.length === 2 && !/^\d+$/u.test(secondWords[1]!)) return false;
  }
  return true;
}
