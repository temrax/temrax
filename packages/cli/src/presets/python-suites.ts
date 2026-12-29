// Static suite-split detection for Python pytest projects (`V1.148`): inspects folder layout
// (`integration*`, `e2e*`, `playwright`, etc. beside `unit*` or inside collected tests) and
// project test declarations (`Makefile`, `tox.ini`, `noxfile.py`, `justfile`, and GitHub Actions
// workflows) as text only. Emits a narrow pytest command with the rest named under `notRun` when
// a single plain unit command is declared, keeps bare pytest when nothing signals a split or the
// project's own CI/Makefile runs bare pytest, and refuses with the project's own line otherwise.
import { posix } from 'node:path';
import type { NotRun, PresetProject } from './types.ts';

export interface PytestInvocation {
  readonly source: string;
  readonly rawCommand: string;
  readonly paths: readonly string[];
  readonly ignores: readonly string[];
  readonly confcutdir: string | null;
  readonly marker: string | null;
  readonly keyword: string | null;
  readonly exclusions: readonly string[];
  readonly dynamic: boolean;
  readonly bare: boolean;
  readonly changedDir: boolean;
  /** Where it runs, from the folder the files were listed in. */
  readonly workdir: string | null;
  /** Written in a file of the repository around the project. */
  readonly around?: boolean;
}

export interface CustomRunnerSignal {
  readonly source: string;
  readonly command: string;
  /** The script, and where it is started, from the folder the files were listed in. */
  readonly script: string;
  readonly workdir: string | null;
}

export interface SuiteSplitInput {
  readonly paths: readonly string[];
  readonly ownPaths: readonly string[];
  readonly tracked: ReadonlySet<string>;
  readonly read: PresetProject['read'];
  readonly manager: 'pip' | 'uv' | 'poetry' | 'hatch';
  readonly collectedTests: readonly string[];
  readonly testpaths: readonly string[];
  readonly addoptsPaths?: readonly string[];
  readonly includesPath?: (path: string) => boolean;
  readonly addoptsFilters: readonly string[];
  readonly doctestGlobs: readonly string[];
  readonly configFile: string | null;
  /** For a project in a folder of its own: the repository whose build files and workflows can name it. */
  readonly around?: NonNullable<PresetProject['repository']>;
}

export type SuiteSplitDecision =
  | { readonly kind: 'plain' }
  | {
      readonly kind: 'narrow';
      readonly extraArgs: readonly string[];
      readonly narrowedPaths: readonly string[];
      readonly narrowedIgnores: readonly string[];
      readonly notRun: readonly NotRun[];
    }
  | {
      readonly kind: 'refuse';
      readonly message: string;
    };

const UNIT_SEGMENT = /^(?:unit|units|unit[-_]tests?)$/iu;
const E2E_SEGMENT = /^(?:e2e|e2e[-_]tests?|end[-_]to[-_]end|playwright|compatibility)$/iu;
const INTEGRATION_SEGMENT =
  /^(?:integration|integration[-_]tests?|[a-z0-9_-]+[-_]integration[-_]tests?)$/iu;
const HEAVY_SEGMENT =
  /^(?:benchmarks?|stress|performance|locust|testcases|live|browser|docker|evals)$/iu;
const TEST_ROOT_SEGMENT = /^tests?$/iu;
const NON_UNIT_PATH_SEGMENT =
  /^(?:e2e|e2e[-_]tests?|end[-_]to[-_]end|playwright|compatibility|integration|integration[-_]tests?|[a-z0-9_-]+[-_]integration[-_]tests?|benchmarks?|stress|performance|locust|testcases|live|browser|docker|evals)$/iu;

const MAKEFILE_NAMES = ['Makefile', 'GNUmakefile', 'makefile'] as const;
const JUSTFILE_NAMES = ['justfile', 'Justfile'] as const;

const TIER1_MAKE_TARGETS = new Set(['test', 'tests']);
const TIER2_MAKE_TARGETS = new Set([
  'unit_tests',
  'unit-tests',
  'unit_test',
  'unit-test',
  'test_unit',
  'test-unit',
  'unittest',
  'unittests',
]);

const SKIPPED_WORKFLOW_NAME =
  /(?:release|publish|deploy|lint|format|docs?|doctest|compile|diff|label|issue|stale|security|codeql|dependabot|sync|version|lock\.yml$|benchmark|perf|nightly|schedule|coverage-comment|type-coverage|pyrefly|openapi|migration|workflow|live)/iu;

const PRIMARY_WORKFLOW_NAME =
  /^(?:_?tests?|ci|python[-_]?tests?|unit[-_]?tests?|backend[-_]?unit[-_]?tests?)\.ya?ml$/iu;

const CUSTOM_RUNNER_SCRIPT =
  /(?:^|\/)(?:run[-_]?tests?|test[-_]?runner|pytest[-_]?sharding)\.(?:sh|py)$/u;

const OPTIONAL_EXTRA_VAR_NAME =
  /^(?:PYTEST_EXTRA|PYTEST_ARGS|PYTEST_OPTS|EXTRA_ARGS|OPTS|FLAGS|COVERAGE|POSARGS)$/iu;
const OPTIONAL_TRAILING_ARGS_VAR = /^args$/iu;

const DOCTEST_IGNORED =
  /(?:^|\/)(?:\.git|\.venv|venv|node_modules|vendor|_vendored|third_party)\//u;
const DOT_TOP_FOLDER = /^\.[^/]+\//u;
const DYNAMIC_WORKDIR = '?';

// Pytest flags that consume the immediately following argument token when written without `=`.
export const PYTEST_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-o',
  '-c',
  '-n',
  '-p',
  '-W',
  '-r',
  '--dist',
  '--rootdir',
  '--basetemp',
  '--junitxml',
  '--junit-xml',
  '--junitprefix',
  '--junit-prefix',
  '--doctest-glob',
  '--doctest-report',
  '--verbosity',
  '--show-capture',
  '--durations-min',
  '--log-file',
  '--log-format',
  '--log-date-format',
  '--tb',
  '--durations',
  '--durations-path',
  '--splitting-algorithm',
  '--splits',
  '--group',
  '--max-worker-restart',
  '--reruns',
  '--reruns-delay',
  '--cov',
  '--cov-config',
  '--cov-report',
  '--cov-fail-under',
  '--cov-context',
  '--timeout',
  '--timeout-method',
  '--ci-baseline',
  '--ci-report-dir',
  '--log-level',
  '--log-cli-level',
  '--numprocesses',
  '--random-order-bucket',
  '--level',
  '--make-reports',
  '--confcutdir',
  '--maxfail',
  '--override-ini',
  '--ds',
  '--import-mode',
  '--asyncio-mode',
  '--color',
  '--capture',
  '--verify-base-url',
]);

const UV_VALUE_FLAGS = new Set([
  '--group',
  '--extra',
  '--project',
  '--python',
  '--with',
  '--directory',
  '--config-file',
  '--index',
  '-p',
]);

function normalizePath(raw: string): string {
  const segments: string[] = [];
  for (const segment of raw.replaceAll('\\', '/').split('/')) {
    if (segment === '' || segment === '.') continue;
    segments.push(segment);
  }
  return segments.length === 0 ? '.' : segments.join('/');
}

function isWithin(path: string, folder: string): boolean {
  return folder === '.' || path === folder || path.startsWith(`${folder}/`);
}

function unquoteScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function workdirOf(base: string | null, raw: string): string | null {
  if (base === DYNAMIC_WORKDIR) return DYNAMIC_WORKDIR;
  const cleaned = unquoteScalar(raw)
    .replaceAll('\\', '/')
    .replace(/^\{(?:toxinidir|tox_root)\}\/?/u, './');
  if (cleaned === '' || cleaned === '-' || cleaned.startsWith('~') || cleaned.startsWith('/')) {
    return DYNAMIC_WORKDIR;
  }
  if (/[$*?`{}()]/u.test(cleaned)) return DYNAMIC_WORKDIR;
  const joined = posix.normalize(base === null ? cleaned : posix.join(base, cleaned));
  if (joined === '..' || joined.startsWith('../')) return DYNAMIC_WORKDIR;
  if (joined === '.' || joined === '') return null;
  return joined.replace(/\/+$/u, '');
}

function resolveInWorkdir(workdir: string | null, raw: string): string | null {
  if (workdir === DYNAMIC_WORKDIR) return null;
  const norm = normalizePath(raw);
  if (workdir === null) return norm;
  if (norm === '.') return workdir;
  const joined = posix.normalize(posix.join(workdir, norm));
  if (joined === '..' || joined.startsWith('../')) return null;
  return joined === '.' ? '.' : joined.replace(/\/+$/u, '');
}

function workdirHasOwnPytestConfig(workdir: string, trackedFiles: ReadonlySet<string>): boolean {
  return (
    trackedFiles.has(`${workdir}/pytest.ini`) ||
    trackedFiles.has(`${workdir}/.pytest.ini`) ||
    trackedFiles.has(`${workdir}/pyproject.toml`) ||
    trackedFiles.has(`${workdir}/setup.cfg`) ||
    trackedFiles.has(`${workdir}/tox.ini`)
  );
}

function collectTrackedDirs(paths: readonly string[]): ReadonlySet<string> {
  const dirs = new Set<string>();
  for (const path of paths) {
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      dirs.add(parts.slice(0, i).join('/'));
    }
  }
  return dirs;
}

export function shellTokens(raw: string): readonly string[] {
  const args: string[] = [];
  let current = '';
  let inToken = false;
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (escaped) {
      current += ch;
      inToken = true;
      escaped = false;
      continue;
    }
    if (quote !== null) {
      if (quote === '"' && ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      else current += ch;
      inToken = true;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      inToken = true;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
    } else if (/\s/u.test(ch)) {
      if (inToken) {
        args.push(current);
        current = '';
        inToken = false;
      }
    } else {
      current += ch;
      inToken = true;
    }
  }
  if (inToken) args.push(current);
  return args;
}

export function shellSegments(commandBlock: string): readonly string[] {
  const segments: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < commandBlock.length; i += 1) {
    const ch = commandBlock[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (quote !== null) {
      if (quote === '"' && ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '#') {
      // Skip shell comment until newline.
      while (i < commandBlock.length && commandBlock[i] !== '\n') i += 1;
      if (current.trim().length > 0) segments.push(current.trim());
      current = '';
      continue;
    }
    if (ch === '\n' || ch === ';') {
      if (current.trim().length > 0) segments.push(current.trim());
      current = '';
      continue;
    }
    if (
      (ch === '&' && commandBlock[i + 1] === '&') ||
      (ch === '|' && commandBlock[i + 1] === '|')
    ) {
      if (current.trim().length > 0) segments.push(current.trim());
      current = '';
      i += 1;
      continue;
    }
    if (ch === '|') {
      if (current.trim().length > 0) segments.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim().length > 0) segments.push(current.trim());
  return segments;
}

function expandMakeVars(text: string, vars: ReadonlyMap<string, string>): string {
  return text.replace(
    /\$\(([A-Za-z_][A-Za-z0-9_]*)\)|\$\{([A-Za-z_][A-Za-z0-9_]*)\}/gu,
    (full, a, b) => {
      const name: string = a ?? b;
      return vars.has(name) ? vars.get(name)! : full;
    },
  );
}

function variableNameInToken(token: string): string | null {
  const m =
    /^\$\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$|^\$[({]?([A-Za-z_][A-Za-z0-9_]*)(?:\[@\])?[)}]?$/u.exec(
      token,
    );
  return m ? (m[1] ?? m[2] ?? null) : null;
}

/** Where the arguments of `pytest`, or of another module, begin in one command; -1 when it runs neither. */
export function argStart(tokens: readonly string[], program = 'pytest'): number {
  let i = 0;
  // Strip leading shell control keywords (`then`, `else`, `do`, `!`, `if`).
  while (i < tokens.length && /^(?:then|else|do|!)$/u.test(tokens[i]!)) i += 1;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(tok)) {
      i += 1;
      continue;
    }
    if (
      /^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})$/u.test(tok) &&
      i + 1 < tokens.length &&
      /^(?:uv|poetry|pipenv|pdm|coverage|env|time|pytest|py\.test|py|python(?:\d+(?:\.\d+)?)?)$/iu.test(
        tokens[i + 1]!,
      )
    ) {
      i += 1;
      continue;
    }
    if (tok === 'env' || tok.endsWith('/env')) {
      i += 1;
      while (i < tokens.length) {
        const next = tokens[i]!;
        if (next === '-u' && i + 1 < tokens.length) {
          i += 2;
        } else if (next.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/u.test(next)) {
          i += 1;
        } else {
          break;
        }
      }
      continue;
    }
    if (tok === 'time' || tok === '/usr/bin/time') {
      i += 1;
      while (i < tokens.length && tokens[i]!.startsWith('-')) {
        const flag = tokens[i]!;
        i += flag === '-o' || flag === '-f' ? 2 : 1;
      }
      continue;
    }
    if (tok === 'uv' && tokens[i + 1] === 'run') {
      i += 2;
      while (i < tokens.length && tokens[i]!.startsWith('-')) {
        const flag = tokens[i]!;
        i += UV_VALUE_FLAGS.has(flag) ? 2 : 1;
      }
      continue;
    }
    if ((tok === 'poetry' || tok === 'pipenv' || tok === 'pdm') && tokens[i + 1] === 'run') {
      i += 2;
      continue;
    }
    if (tok === 'coverage' && tokens[i + 1] === 'run') {
      i += 2;
      while (i < tokens.length && tokens[i]!.startsWith('-')) {
        const flag = tokens[i]!;
        if (flag === '-m' || flag === '--module') {
          i += 1;
          break;
        }
        i += flag === '--source' || flag === '--rcfile' || flag === '--data-file' ? 2 : 1;
      }
      continue;
    }
    if (
      /^(?:python(?:\d+(?:\.\d+)?)?|py|\$\(PYTHON\)|\$PYTHON)$/iu.test(tok) ||
      /\/python(?:\d+(?:\.\d+)?)?$/iu.test(tok)
    ) {
      i += 1;
      while (i < tokens.length && tokens[i]!.startsWith('-')) {
        const flag = tokens[i]!;
        if (flag === '-m') {
          i += 1;
          break;
        }
        i += flag === '-X' || flag === '-W' ? 2 : 1;
      }
      continue;
    }
    if (program !== 'pytest') return tok === program && tokens[i - 1] === '-m' ? i + 1 : -1;
    if (tok === 'pytest' || tok === 'py.test' || tok.endsWith('/pytest')) {
      return i + 1;
    }
    return -1;
  }
  return -1;
}

function parsePytestSegment(
  segment: string,
  source: string,
  trackedDirs: ReadonlySet<string>,
  trackedFiles: ReadonlySet<string>,
  makeVars: ReadonlyMap<string, string>,
  workdir: string | null = null,
  project: string | null = null,
): PytestInvocation | null {
  const cleaned = segment.replace(/^[@+-]+/u, '').trim();
  if (!/\bpytest\b|\bpy\.test\b/u.test(cleaned)) return null;
  const expanded = makeVars.size > 0 ? expandMakeVars(cleaned, makeVars) : cleaned;
  const tokens = shellTokens(expanded);
  const start = argStart(tokens);
  if (start === -1) return null;

  const paths: string[] = [];
  const ignores: string[] = [];
  const exclusions: string[] = [];
  let confcutdir: string | null = null;
  let marker: string | null = null;
  let keyword: string | null = null;
  let dynamic =
    workdir === DYNAMIC_WORKDIR ||
    (workdir !== null && workdir !== project && workdirHasOwnPytestConfig(workdir, trackedFiles));
  let sawTrailingArgsVar = false;

  const hasDynamicSyntax = (val: string) => /\$|\$\(|\$\{|`|\*|\?|\[/u.test(val);

  for (let i = start; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === '--') continue;
    if (/^(?:\d?>&?\d?|<|>>)$/u.test(token) || /^\d?>/u.test(token)) {
      if (/^(?:\d?>|>>|<)$/u.test(token)) i += 1;
      continue;
    }
    if (token === '{[]}') continue;

    if (token === '-m' && i + 1 < tokens.length) {
      const val = tokens[i + 1]!;
      if (hasDynamicSyntax(val)) dynamic = true;
      else marker = val;
      i += 1;
      continue;
    }
    if (token.startsWith('-m') && token.length > 2) {
      const val = token[2] === '=' ? token.slice(3) : token.slice(2);
      if (hasDynamicSyntax(val)) dynamic = true;
      else marker = val;
      continue;
    }
    if (token === '-k' && i + 1 < tokens.length) {
      const val = tokens[i + 1]!;
      if (hasDynamicSyntax(val)) dynamic = true;
      else keyword = val;
      i += 1;
      continue;
    }
    if (token.startsWith('-k') && token.length > 2) {
      const val = token[2] === '=' ? token.slice(3) : token.slice(2);
      if (hasDynamicSyntax(val)) dynamic = true;
      else keyword = val;
      continue;
    }
    if (token === '--ignore' && i + 1 < tokens.length) {
      const val = tokens[i + 1]!;
      if (hasDynamicSyntax(val)) dynamic = true;
      else {
        const resolved = resolveInWorkdir(workdir, val);
        if (resolved === null) dynamic = true;
        else ignores.push(resolved);
      }
      i += 1;
      continue;
    }
    if (token.startsWith('--ignore=')) {
      const val = token.slice('--ignore='.length);
      if (hasDynamicSyntax(val)) dynamic = true;
      else {
        const resolved = resolveInWorkdir(workdir, val);
        if (resolved === null) dynamic = true;
        else ignores.push(resolved);
      }
      continue;
    }
    if (token === '--confcutdir' && i + 1 < tokens.length) {
      const val = tokens[i + 1]!;
      if (hasDynamicSyntax(val)) dynamic = true;
      else {
        const resolved = resolveInWorkdir(workdir, val);
        if (resolved === null) dynamic = true;
        else confcutdir = resolved;
      }
      i += 1;
      continue;
    }
    if (token.startsWith('--confcutdir=')) {
      const val = token.slice('--confcutdir='.length);
      if (hasDynamicSyntax(val)) dynamic = true;
      else {
        const resolved = resolveInWorkdir(workdir, val);
        if (resolved === null) dynamic = true;
        else confcutdir = resolved;
      }
      continue;
    }
    if (/^--(?:ignore-glob|deselect)(?:=|$)/u.test(token)) {
      exclusions.push(token.includes('=') ? token : `${token}=${tokens[++i] ?? ''}`);
      continue;
    }
    if (token.startsWith('-')) {
      if (!token.includes('=') && PYTEST_VALUE_FLAGS.has(token) && i + 1 < tokens.length) {
        i += 1;
      }
      continue;
    }

    // Positional argument after pytest.
    if (token.includes('$')) {
      const isArrayExpansion = /\[\s*[@*]\s*\]/u.test(token);
      const varName = variableNameInToken(token);
      if (!isArrayExpansion && varName !== null && OPTIONAL_EXTRA_VAR_NAME.test(varName)) {
        // Known optional extra-flags pass-through (e.g. `$(PYTEST_EXTRA)`, `$$EXTRA_ARGS`).
      } else if (
        !isArrayExpansion &&
        varName !== null &&
        OPTIONAL_TRAILING_ARGS_VAR.test(varName)
      ) {
        sawTrailingArgsVar = true;
      } else {
        dynamic = true;
      }
      continue;
    }
    if (/[*?[{]/u.test(token) || token.includes('::')) {
      dynamic = true;
      continue;
    }
    const resolved = resolveInWorkdir(workdir, token);
    if (resolved === null) {
      dynamic = true;
      continue;
    }
    if (resolved === '.') continue;
    if (
      trackedDirs.has(resolved) ||
      trackedFiles.has(resolved) ||
      token.includes('/') ||
      token.endsWith('.py')
    ) {
      paths.push(resolved);
    }
  }

  // Running bare pytest inside a subdirectory narrows collection to that subdirectory.
  if (workdir !== null && workdir !== DYNAMIC_WORKDIR && paths.length === 0 && !dynamic) {
    paths.push(workdir);
  }

  // A generic `$(args)` variable alone (without a literal path or filter) is treated as dynamic.
  if (
    sawTrailingArgsVar &&
    paths.length === 0 &&
    ignores.length === 0 &&
    marker === null &&
    keyword === null
  ) {
    dynamic = true;
  }

  const bare =
    !dynamic &&
    paths.length === 0 &&
    ignores.length === 0 &&
    confcutdir === null &&
    exclusions.length === 0 &&
    marker === null &&
    keyword === null;

  const baseRaw = expanded
    .replace(/^(?:(?:then|else|do|!)\s+)+/u, '')
    .replace(/\s+\d?>&\d+\s*$/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  const rawCommand = (
    workdir !== null && workdir !== DYNAMIC_WORKDIR ? `cd ${workdir} && ${baseRaw}` : baseRaw
  ).slice(0, 200);
  return {
    source,
    rawCommand,
    paths,
    ignores,
    confcutdir,
    exclusions,
    marker,
    keyword,
    dynamic,
    bare,
    changedDir: workdir !== null,
    workdir,
  };
}

function extractFromShellBlock(
  shellBlock: string,
  source: string,
  trackedDirs: ReadonlySet<string>,
  trackedFiles: ReadonlySet<string>,
  makeVars: ReadonlyMap<string, string>,
  initialWorkdir: string | null = null,
  justRecipes?: ReadonlyMap<string, readonly string[]>,
  project: string | null = null,
): {
  readonly invocations: readonly PytestInvocation[];
  readonly customRunners: readonly CustomRunnerSignal[];
} {
  const invocations: PytestInvocation[] = [];
  const customRunners: CustomRunnerSignal[] = [];
  let currentDir: string | null = initialWorkdir;
  const dirStack: (string | null)[] = [];

  for (const rawSeg of shellSegments(shellBlock)) {
    let seg = rawSeg.replace(/^[@+-]+/u, '').trim();
    while (seg.startsWith('(')) {
      dirStack.push(currentDir);
      seg = seg.slice(1).trim();
    }
    let closes = 0;
    while (dirStack.length > closes && seg.endsWith(')')) {
      closes += 1;
      seg = seg.slice(0, -1).trim();
    }

    const expanded = makeVars.size > 0 ? expandMakeVars(seg, makeVars) : seg;
    const tokens = shellTokens(expanded);
    let idx = 0;
    while (idx < tokens.length && /^(?:then|else|do|!)$/u.test(tokens[idx]!)) idx += 1;
    const head = tokens[idx];
    if (head === 'cd' || head === 'pushd') {
      let argIdx = idx + 1;
      while (argIdx < tokens.length && tokens[argIdx]!.startsWith('-') && tokens[argIdx] !== '-') {
        argIdx += 1;
      }
      const target = tokens[argIdx];
      currentDir = target === undefined ? DYNAMIC_WORKDIR : workdirOf(currentDir, target);
    } else if (head === 'popd') {
      currentDir = DYNAMIC_WORKDIR;
    } else {
      const inv = parsePytestSegment(
        seg,
        source,
        trackedDirs,
        trackedFiles,
        makeVars,
        currentDir,
        project,
      );
      if (inv !== null) {
        invocations.push(inv);
      } else {
        const script = findCustomRunnerInSegment(seg, trackedFiles, currentDir);
        if (script !== null) {
          customRunners.push({ source, ...script, workdir: currentDir });
        } else if (justRecipes) {
          const justMatch = /^just\s+([A-Za-z0-9_-]+)/u.exec(seg);
          if (justMatch) {
            const recipeLines = justRecipes.get(justMatch[1]!);
            if (recipeLines) {
              for (const rLine of recipeLines) {
                const sub = extractFromShellBlock(
                  rLine,
                  source,
                  trackedDirs,
                  trackedFiles,
                  makeVars,
                  currentDir,
                  undefined,
                  project,
                );
                invocations.push(...sub.invocations);
                for (const runner of sub.customRunners) {
                  customRunners.push({
                    ...runner,
                    source,
                    command: `${seg} (${runner.command})`,
                  });
                }
              }
            }
          }
        }
      }
    }

    while (closes > 0) {
      currentDir = dirStack.length > 0 ? dirStack.pop()! : initialWorkdir;
      closes -= 1;
    }
  }
  return { invocations, customRunners };
}

function parseMakefile(
  file: string,
  text: string,
  trackedDirs: ReadonlySet<string>,
  trackedFiles: ReadonlySet<string>,
  project: string | null = null,
): {
  readonly invocations: readonly PytestInvocation[];
  readonly customRunners: readonly CustomRunnerSignal[];
} {
  const lines = text.split(/\r\n|\n|\r/u);
  const vars = new Map<string, string>();
  const tier1Recipes: string[] = [];
  const tier2Recipes: string[] = [];

  let activeTier: 1 | 2 | null = null;
  let pendingRecipe = '';

  const flushRecipe = () => {
    if (pendingRecipe.trim().length > 0 && activeTier !== null) {
      if (activeTier === 1) tier1Recipes.push(pendingRecipe);
      else tier2Recipes.push(pendingRecipe);
    }
    pendingRecipe = '';
  };

  for (const rawLine of lines) {
    if (pendingRecipe.length > 0 || rawLine.startsWith('\t')) {
      if (activeTier === null) {
        pendingRecipe = '';
        continue;
      }
      const piece = rawLine.startsWith('\t') ? rawLine.slice(1) : rawLine.trimStart();
      if (piece.trimEnd().endsWith('\\')) {
        pendingRecipe += piece.trimEnd().slice(0, -1) + ' ';
      } else {
        pendingRecipe += piece;
        flushRecipe();
      }
      continue;
    }
    flushRecipe();
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      if (trimmed.length === 0) activeTier = null;
      continue;
    }
    // Top-level static variable assignment (ignore dynamic `$(shell ...)` or backticks).
    const varMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*(?:\?=|:=|=)\s*(.*)$/u.exec(trimmed);
    if (varMatch && !trimmed.startsWith('.')) {
      activeTier = null;
      const name = varMatch[1]!;
      const value = varMatch[2]!.replace(/\s+#.*$/u, '').trim();
      if (!/\$\(\s*shell\b|`/u.test(value)) {
        if (!vars.has(name)) vars.set(name, value);
      }
      continue;
    }
    const targetMatch = /^([A-Za-z0-9_./ -]+?)\s*:(?!=)(.*)$/u.exec(trimmed);
    if (targetMatch) {
      const rhs = targetMatch[2]!.trim();
      // Skip target-specific variable assignments like `integration_test: TEST_FILE=...`.
      if (/^[A-Za-z_][A-Za-z0-9_]*\s*(?:\?=|:=|=)/u.test(rhs)) {
        activeTier = null;
        continue;
      }
      const names = targetMatch[1]!.trim().split(/\s+/u);
      if (names.some((name) => TIER1_MAKE_TARGETS.has(name))) activeTier = 1;
      else if (names.some((name) => TIER2_MAKE_TARGETS.has(name))) activeTier = 2;
      else activeTier = null;
      continue;
    }
    activeTier = null;
  }
  flushRecipe();

  const extractFromRecipes = (recipes: readonly string[]) => {
    const invocations: PytestInvocation[] = [];
    const customRunners: CustomRunnerSignal[] = [];
    for (const recipe of recipes) {
      const res = extractFromShellBlock(
        recipe,
        file,
        trackedDirs,
        trackedFiles,
        vars,
        null,
        undefined,
        project,
      );
      invocations.push(...res.invocations);
      customRunners.push(...res.customRunners);
    }
    return { invocations, customRunners };
  };

  const t1 = extractFromRecipes(tier1Recipes);
  if (t1.invocations.length > 0) return t1;
  const t2 = extractFromRecipes(tier2Recipes);
  if (t2.invocations.length > 0) return t2;
  return { invocations: [], customRunners: [...t1.customRunners, ...t2.customRunners] };
}

/** A tox command as it runs without arguments of its own: `{posargs:tests}` stands for `tests` then. */
export const withDefaults = (command: string) =>
  command
    .replace(/\{posargs(?::([^{}]*))?\}/gu, (_, own?: string) => own ?? '')
    .replace(/\{(?:toxinidir|tox_root)\}(\/?)/gu, (_, slash: string) => (slash ? '' : '.'))
    .replace(/(^|\s)\[\](?=\s|$)/gu, '$1');

function parseTox(
  text: string,
  trackedDirs: ReadonlySet<string>,
  trackedFiles: ReadonlySet<string>,
  project: string | null = null,
): readonly PytestInvocation[] {
  const lines = text.split(/\r\n|\n|\r/u);
  const emptyVars = new Map<string, string>();
  const isDefaultTestenv = (name: string) =>
    name === 'testenv' || /^testenv:(?:py\d+|unit|units|pytest)$/iu.test(name);

  interface ToxSection {
    readonly name: string;
    readonly commands: string[];
    changedir: string | null;
  }
  const sections: ToxSection[] = [];
  let current: ToxSection | null = null;
  let inCommands = false;

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    const header = /^\[([^\]]+)\]$/u.exec(trimmed);
    if (header) {
      const name = header[1]!.trim();
      current = isDefaultTestenv(name) ? { name, commands: [], changedir: null } : null;
      if (current) sections.push(current);
      inCommands = false;
      continue;
    }
    if (!current) continue;
    if (/^[ \t]/u.test(raw) && inCommands) {
      current.commands.push(trimmed.replace(/^[A-Za-z0-9_!,.{}-]+:\s+/u, ''));
      continue;
    }
    const pair = /^([A-Za-z0-9_.-]+)\s*[:=]\s*(.*)$/u.exec(trimmed);
    if (!pair) {
      inCommands = false;
      continue;
    }
    const key = pair[1]!.toLowerCase();
    const val = pair[2]!.trim();
    inCommands = key === 'commands';
    if (inCommands && val.length > 0) {
      current.commands.push(val.replace(/^[A-Za-z0-9_!,.{}-]+:\s+/u, ''));
    } else if ((key === 'changedir' || key === 'change_dir') && val.length > 0) {
      current.changedir = val;
    }
  }

  const baseChangedir = sections.find((s) => s.name === 'testenv')?.changedir ?? null;
  const invocations: PytestInvocation[] = [];
  for (const section of sections) {
    const rawDir = section.changedir ?? baseChangedir;
    const workdir = rawDir !== null ? workdirOf(null, rawDir) : null;
    for (const written of section.commands) {
      const cmd = withDefaults(written);
      const inv = parsePytestSegment(
        cmd,
        'tox.ini',
        trackedDirs,
        trackedFiles,
        emptyVars,
        workdir,
        project,
      );
      if (inv !== null) invocations.push(inv);
    }
  }
  return invocations;
}

function parseNox(
  text: string,
  trackedDirs: ReadonlySet<string>,
  trackedFiles: ReadonlySet<string>,
  project: string | null = null,
): readonly PytestInvocation[] {
  const invocations: PytestInvocation[] = [];
  const emptyVars = new Map<string, string>();
  const lines = text.split(/\r\n|\n|\r/u);
  let active = false;
  let sessionDir: string | null = null;
  let chdirBlockIndent: number | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const defMatch = /^def\s+([A-Za-z0-9_]+)\s*\(/u.exec(line);
    if (defMatch) {
      active = /^(?:tests?|unit(?:_tests?)?)$/iu.test(defMatch[1]!);
      sessionDir = null;
      chdirBlockIndent = null;
      continue;
    }
    if (!active) continue;
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      active = false;
      sessionDir = null;
      chdirBlockIndent = null;
      continue;
    }
    if (chdirBlockIndent !== null && indent <= chdirBlockIndent) {
      sessionDir = null;
      chdirBlockIndent = null;
    }
    const chdirMatch = /\bsession\.chdir\s*\(([^)]*)\)/u.exec(line);
    if (chdirMatch) {
      const arg = chdirMatch[1]!.trim();
      const lit = /^["']([^"']+)["']$/u.exec(arg);
      sessionDir = lit ? workdirOf(sessionDir, lit[1]!) : DYNAMIC_WORKDIR;
      if (/^\s*with\s+/u.test(line)) chdirBlockIndent = indent;
      continue;
    }
    const runStart = /session\.run\s*\((.*)$/u.exec(line);
    if (!runStart) continue;
    let callText = runStart[1]!;
    let depth = 1 + (callText.match(/\(/gu)?.length ?? 0) - (callText.match(/\)/gu)?.length ?? 0);
    while (depth > 0 && i + 1 < lines.length) {
      i += 1;
      callText += ' ' + lines[i]!.trim();
      depth += (lines[i]!.match(/\(/gu)?.length ?? 0) - (lines[i]!.match(/\)/gu)?.length ?? 0);
    }
    const argStrings: string[] = [];
    for (const m of callText.matchAll(/["']([^"']+)["']/gu)) {
      argStrings.push(m[1]!);
    }
    if (argStrings.length === 0) continue;
    const reconstructed = argStrings
      .map((arg) => (/\s/u.test(arg) ? JSON.stringify(arg) : arg))
      .join(' ');
    const inv = parsePytestSegment(
      reconstructed,
      'noxfile.py',
      trackedDirs,
      trackedFiles,
      emptyVars,
      sessionDir,
      project,
    );
    if (inv !== null) invocations.push(inv);
  }
  return invocations;
}

function parseJustfileRecipes(text: string): ReadonlyMap<string, readonly string[]> {
  const recipes = new Map<string, string[]>();
  const lines = text.split(/\r\n|\n|\r/u);
  let current: string | null = null;
  for (const line of lines) {
    if (/^[ \t]+/u.test(line) && current !== null) {
      recipes.get(current)!.push(line.trim());
      continue;
    }
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#') || trimmed.startsWith('[')) continue;
    const header = /^@?([A-Za-z0-9_-]+)(?:\s+[^:]*)?:\s*(?:#.*)?$/u.exec(trimmed);
    if (header) {
      current = header[1]!;
      recipes.set(current, []);
    } else {
      current = null;
    }
  }
  return recipes;
}

function findCustomRunnerInSegment(
  segment: string,
  trackedFiles: ReadonlySet<string>,
  workdir: string | null = null,
): Pick<CustomRunnerSignal, 'command' | 'script'> | null {
  const cleaned = segment.replace(/^[@+-]+/u, '').trim();
  const tokens = shellTokens(cleaned);
  for (const tok of tokens) {
    const norm = resolveInWorkdir(workdir, tok) ?? normalizePath(tok);
    if (CUSTOM_RUNNER_SCRIPT.test(norm) && trackedFiles.has(norm)) {
      return { command: cleaned.replace(/\s+/gu, ' ').trim().slice(0, 160), script: norm };
    }
  }
  return null;
}

interface YamlRunEntry {
  readonly block: string;
  readonly workdir: string | null;
}

function yamlRunCommand(raw: string): string {
  const quoted = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')(?:\s+#.*)?$/u.exec(raw)?.[1];
  if (!quoted) return raw;
  if (quoted.startsWith("'")) return quoted.slice(1, -1).replaceAll("''", "'");
  try {
    return JSON.parse(quoted) as string;
  } catch {
    return unquoteScalar(quoted);
  }
}

function extractYamlRunEntries(text: string): readonly YamlRunEntry[] {
  const entries: YamlRunEntry[] = [];
  const lines = text.split(/\r\n|\n|\r/u);

  let workflowDefaultDir: string | null = null;
  let jobDefaultDir: string | null = null;
  let inJobs = false;
  let jobKeyIndent: number | null = null;
  let defaultsIndent: number | null = null;
  let defaultsRunIndent: number | null = null;
  let defaultsScope: 'workflow' | 'job' | null = null;

  let stepIndent: number | null = null;
  let stepRuns: string[] = [];
  let stepWorkdir: string | null = null;
  let stepHasWorkdir = false;

  const flushStep = () => {
    if (stepRuns.length > 0) {
      const workdir = stepHasWorkdir ? stepWorkdir : (jobDefaultDir ?? workflowDefaultDir);
      for (const block of stepRuns) entries.push({ block, workdir });
    }
    stepRuns = [];
    stepWorkdir = null;
    stepHasWorkdir = false;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;

    if (stepIndent !== null && indent <= stepIndent) {
      const isSameStepProp = indent === stepIndent && !trimmed.startsWith('-');
      if (!isSameStepProp) {
        flushStep();
        stepIndent = null;
      }
    }
    if (defaultsRunIndent !== null && indent <= defaultsRunIndent) defaultsRunIndent = null;
    if (defaultsIndent !== null && indent <= defaultsIndent) {
      defaultsIndent = null;
      defaultsScope = null;
    }

    if (indent === 0) {
      if (/^jobs\s*:/u.test(trimmed)) {
        inJobs = true;
        jobKeyIndent = null;
      } else {
        inJobs = false;
        jobKeyIndent = null;
        jobDefaultDir = null;
        if (/^defaults\s*:/u.test(trimmed)) {
          defaultsIndent = 0;
          defaultsScope = 'workflow';
        }
      }
      continue;
    }

    if (inJobs && !trimmed.startsWith('-')) {
      if (jobKeyIndent === null || indent <= jobKeyIndent) {
        if (/^[A-Za-z0-9_-]+\s*:/u.test(trimmed)) {
          flushStep();
          stepIndent = null;
          jobKeyIndent = indent;
          jobDefaultDir = null;
          continue;
        }
      } else if (/^defaults\s*:/u.test(trimmed) && stepIndent === null) {
        defaultsIndent = indent;
        defaultsScope = 'job';
        continue;
      }
    }

    if (defaultsIndent !== null && defaultsRunIndent === null && /^run\s*:/u.test(trimmed)) {
      defaultsRunIndent = indent;
      continue;
    }
    if (defaultsRunIndent !== null) {
      const wd = /^working-directory\s*:\s*(.+)$/u.exec(trimmed);
      if (wd) {
        const resolved = workdirOf(null, wd[1]!.replace(/\s+#.*$/u, '').trim());
        if (defaultsScope === 'workflow') workflowDefaultDir = resolved;
        else if (defaultsScope === 'job') jobDefaultDir = resolved;
        continue;
      }
    }

    // Start of a new list item in `steps:`.
    if (/^-\s+/u.test(trimmed)) {
      flushStep();
      stepIndent = indent + 2;
      const afterDash = trimmed.slice(1).trim();
      const wd = /^working-directory\s*:\s*(.+)$/u.exec(afterDash);
      if (wd) {
        stepHasWorkdir = true;
        stepWorkdir = workdirOf(null, wd[1]!.replace(/\s+#.*$/u, '').trim());
        continue;
      }
    }

    if (stepIndent !== null) {
      const wd = /^working-directory\s*:\s*(.+)$/u.exec(trimmed);
      if (wd) {
        stepHasWorkdir = true;
        stepWorkdir = workdirOf(null, wd[1]!.replace(/\s+#.*$/u, '').trim());
        continue;
      }
    }

    const runMatch = /^(\s*)(?:-\s+)?run\s*:\s*(.*)$/u.exec(line);
    if (!runMatch) continue;
    const baseIndent = runMatch[1]!.length + (line.trimStart().startsWith('-') ? 2 : 0);
    if (stepIndent === null) stepIndent = baseIndent;
    const rest = runMatch[2]!.trim();
    if (/^[|>][+-]?(?:\s+#.*)?$/u.test(rest)) {
      const collected: string[] = [];
      let blockIndent: number | null = null;
      while (i + 1 < lines.length) {
        const next = lines[i + 1]!;
        if (next.trim().length === 0) {
          collected.push('');
          i += 1;
          continue;
        }
        const nextIndent = next.length - next.trimStart().length;
        if (blockIndent === null) {
          if (nextIndent <= baseIndent) break;
          blockIndent = nextIndent;
        }
        if (nextIndent < blockIndent) break;
        collected.push(next.slice(blockIndent));
        i += 1;
      }
      // YAML folds adjacent text lines, keeping paragraph and more-indented breaks.
      const block = collected
        .map((part, index) => {
          const next = collected[index + 1];
          const fold = rest.startsWith('>') && /^\S/u.test(part) && next && /^\S/u.test(next);
          return part + (fold ? ' ' : '\n');
        })
        .join('');
      stepRuns.push(block.replace(/\\[ \t]*\n/gu, ' ').trim());
    } else if (rest.length > 0) {
      stepRuns.push(yamlRunCommand(rest));
    }
  }
  flushStep();
  return entries;
}

/** The shell blocks of the workflows that can test, the ones named after tests first. */
export function workflowRuns(paths: readonly string[], read: PresetProject['read']) {
  return paths
    .filter(
      (path) =>
        /^\.github\/workflows\/[^/]+\.ya?ml$/u.test(path) &&
        !SKIPPED_WORKFLOW_NAME.test(posix.basename(path)),
    )
    .sort((a, b) => {
      const aPrimary = PRIMARY_WORKFLOW_NAME.test(posix.basename(a)) ? 0 : 1;
      const bPrimary = PRIMARY_WORKFLOW_NAME.test(posix.basename(b)) ? 0 : 1;
      return aPrimary - bPrimary || a.localeCompare(b);
    })
    .flatMap((source) =>
      extractYamlRunEntries(read(source) ?? '').map((entry) => ({ source, ...entry })),
    );
}

function parseWorkflows(
  ownPaths: readonly string[],
  read: PresetProject['read'],
  trackedDirs: ReadonlySet<string>,
  trackedFiles: ReadonlySet<string>,
  justRecipes: ReadonlyMap<string, readonly string[]>,
  project: string | null = null,
): {
  readonly invocations: readonly PytestInvocation[];
  readonly customRunners: readonly CustomRunnerSignal[];
} {
  const invocations: PytestInvocation[] = [];
  const customRunners: CustomRunnerSignal[] = [];
  const emptyVars = new Map<string, string>();

  for (const { source, block, workdir } of workflowRuns(ownPaths, read)) {
    const res = extractFromShellBlock(
      block,
      source,
      trackedDirs,
      trackedFiles,
      emptyVars,
      workdir,
      justRecipes,
      project,
    );
    invocations.push(...res.invocations);
    customRunners.push(...res.customRunners);
  }
  return { invocations, customRunners };
}

interface Declared {
  readonly invocations: readonly PytestInvocation[];
  readonly customRunners: readonly CustomRunnerSignal[];
}

function hasTests(source: Declared): boolean {
  return source.invocations.length > 0 || source.customRunners.length > 0;
}

function declarations(
  paths: readonly string[],
  read: PresetProject['read'],
  dirs: ReadonlySet<string>,
  tracked: ReadonlySet<string>,
  folder: string | null = null,
  inProject: (source: Declared) => Declared = (source) => source,
) {
  const build: Declared[] = [];
  for (const name of MAKEFILE_NAMES) {
    const text = tracked.has(name) ? read(name) : null;
    if (text === null) continue;
    build.push(parseMakefile(name, text, dirs, tracked, folder));
    break;
  }
  if (tracked.has('tox.ini'))
    build.push({
      invocations: parseTox(read('tox.ini') ?? '', dirs, tracked, folder),
      customRunners: [],
    });
  if (tracked.has('noxfile.py'))
    build.push({
      invocations: parseNox(read('noxfile.py') ?? '', dirs, tracked, folder),
      customRunners: [],
    });

  const localBuild = build.map(inProject);
  const name = JUSTFILE_NAMES.find((file) => tracked.has(file));
  const recipes = name
    ? parseJustfileRecipes(read(name) ?? '')
    : new Map<string, readonly string[]>();
  const workflows = inProject(parseWorkflows(paths, read, dirs, tracked, recipes, folder));
  // An explicit workflow can choose a different recipe from the default test target.
  if (name && !hasTests(workflows) && !localBuild.some(hasTests)) {
    const names = [...recipes.keys()];
    const tests = names.filter((key) => TIER1_MAKE_TARGETS.has(key));
    const targets = tests.length > 0 ? tests : names;
    const calls = targets.map((key) => `just ${key}`).join('\n');
    const just = extractFromShellBlock(
      calls,
      name,
      dirs,
      tracked,
      new Map(),
      null,
      recipes,
      folder,
    );
    localBuild.push(inProject(just));
  }
  return { build: localBuild, workflows };
}

/** A surrounding call counts if it runs in this folder or names only paths inside it. */
function declaredAround({ folder, paths, read }: NonNullable<SuiteSplitInput['around']>) {
  const tracked = new Set(paths);
  const dirs = collectTrackedDirs(paths);
  const inside = (path: string) => (path === folder ? '.' : path.slice(folder.length + 1));
  const runsThere = (workdir: string | null) =>
    workdir !== null && workdir !== DYNAMIC_WORKDIR && isWithin(workdir, folder);
  const ofFolder = ({ invocations, customRunners }: Declared): Declared => ({
    invocations: invocations.flatMap((inv) => {
      const named = [
        ...inv.paths,
        ...inv.ignores,
        ...(inv.confcutdir !== null ? [inv.confcutdir] : []),
      ];
      if (!named.every((path) => isWithin(path, folder))) return [];
      if (inv.paths.length === 0 && !runsThere(inv.workdir)) return [];
      const all = inv.paths.map(inside);
      const paths = all.includes('.') ? [] : all;
      const ignores = inv.ignores.map(inside);
      const confcutdir = inv.confcutdir !== null ? inside(inv.confcutdir) : null;
      const filtered =
        inv.marker !== null ||
        inv.keyword !== null ||
        inv.exclusions.length > 0 ||
        confcutdir !== null;
      const bare = !inv.dynamic && !filtered && paths.length === 0 && ignores.length === 0;
      return [{ ...inv, paths, ignores, confcutdir, bare, around: true }];
    }),
    // A script of another folder can still be started here, and one of this folder from outside.
    customRunners: customRunners
      .filter(({ script, workdir }) => isWithin(script, folder) || runsThere(workdir))
      .map((runner) =>
        runner.workdir === null
          ? runner
          : { ...runner, command: `cd ${runner.workdir} && ${runner.command}` },
      ),
  });
  return declarations(paths, read, dirs, tracked, folder, ofFolder);
}

interface FolderSplitAnalysis {
  readonly unitDirs: readonly string[];
  readonly e2eDirs: readonly string[];
  readonly integrationDirs: readonly string[];
  readonly heavyDirs: readonly string[];
  readonly hasSplit: boolean;
}

function analyzeSuiteFolders(
  collectedTests: readonly string[],
  testpaths: readonly string[],
): FolderSplitAnalysis {
  const explicitTestpaths = new Set(testpaths.map(normalizePath));
  const unitSet = new Set<string>();
  const e2eSet = new Set<string>();
  const integrationSet = new Set<string>();
  const heavySet = new Set<string>();

  for (const path of collectedTests) {
    const parts = path.split('/').slice(0, -1);
    for (let i = 0; i < parts.length; i += 1) {
      const seg = parts[i]!;
      const folder = parts.slice(0, i + 1).join('/');
      if (explicitTestpaths.has(folder)) continue;
      const underTestRoot = parts.slice(0, i).some((parent) => TEST_ROOT_SEGMENT.test(parent));
      if (i > 0 && !underTestRoot) continue;
      if (UNIT_SEGMENT.test(seg)) {
        unitSet.add(folder);
        break;
      }
      if (E2E_SEGMENT.test(seg)) {
        e2eSet.add(folder);
        break;
      }
      if (INTEGRATION_SEGMENT.test(seg)) {
        integrationSet.add(folder);
        break;
      }
      if (HEAVY_SEGMENT.test(seg)) {
        heavySet.add(folder);
        break;
      }
    }
  }

  const shallowFirst = (a: string, b: string) =>
    a.split('/').length - b.split('/').length || a.localeCompare(b);
  const unitDirs = [...unitSet].sort(shallowFirst);
  const e2eDirs = [...e2eSet].sort(shallowFirst);
  const integrationDirs = [...integrationSet].sort(shallowFirst);
  const heavyDirs = [...heavySet].sort(shallowFirst);
  const hasSplit =
    (unitDirs.length > 0 &&
      (integrationDirs.length > 0 || e2eDirs.length > 0 || heavyDirs.length > 0)) ||
    e2eDirs.length > 0 ||
    (integrationDirs.length > 0 && heavyDirs.length > 0);

  return { unitDirs, e2eDirs, integrationDirs, heavyDirs, hasSplit };
}

function invocationKey(inv: PytestInvocation): string {
  return JSON.stringify({
    paths: [...inv.paths].sort(),
    ignores: [...inv.ignores].sort(),
    confcutdir: inv.confcutdir,
    marker: inv.marker,
    keyword: inv.keyword,
    dynamic: inv.dynamic,
  });
}

function isNonUnitPath(path: string): boolean {
  return path.split('/').some((seg) => NON_UNIT_PATH_SEGMENT.test(seg));
}

function matchesDoctestGlobOutside(
  { paths, doctestGlobs, includesPath }: SuiteSplitInput,
  targetPaths: readonly string[],
): boolean {
  if (doctestGlobs.length === 0 || targetPaths.length === 0) return false;
  return paths.some((path) => {
    if (DOCTEST_IGNORED.test(path) || includesPath?.(path) === false) return false;
    if (targetPaths.some((target) => isWithin(path, target))) return false;
    return doctestGlobs.some((glob) =>
      posix.matchesGlob(glob.includes('/') ? path : posix.basename(path), glob),
    );
  });
}

function summarizeExcludedFolder(path: string, narrowedPaths: readonly string[]): string {
  const parts = path.split('/').slice(0, -1);
  if (parts.length === 0) return '.';
  // Group excluded test files under their separated suite folder when inside a test root.
  for (let i = 0; i < parts.length; i += 1) {
    if (
      TEST_ROOT_SEGMENT.test(parts[i]!) &&
      i + 1 < parts.length &&
      !narrowedPaths.some((n) => isWithin(n, parts.slice(0, i + 2).join('/')))
    ) {
      return parts.slice(0, i + 2).join('/');
    }
  }
  for (let i = 0; i < parts.length; i += 1) {
    if (TEST_ROOT_SEGMENT.test(parts[i]!)) {
      const candidate = parts.slice(0, i + 1).join('/');
      if (!narrowedPaths.some((n) => isWithin(n, candidate))) return candidate;
      return candidate;
    }
  }
  return parts.slice(0, Math.min(2, parts.length)).join('/');
}

export const HATCH_PYTEST_ARGS = ['run', 'python', '-B', '-m', 'pytest'] as const;

const PYTEST = {
  uv: 'uv run --offline --no-sync python -B -m pytest',
  poetry: 'poetry run python -B -m pytest',
  hatch: `hatch ${HATCH_PYTEST_ARGS.join(' ')}`,
  pip: 'python -m pytest',
} as const;

const singleQuoted = (word: string) => `'${word.replaceAll("'", `'"'"'`)}'`;
const shellWord = (word: string) => (/["$`]/u.test(word) ? singleQuoted(word) : `"${word}"`);

/** The shell reads the folder and the whole command. Temrax then reads each argument. */
export function pytestExample(
  manager: SuiteSplitInput['manager'],
  args: readonly string[],
  folder?: string | null,
): string {
  const selection = args.map((arg) => (/^[\w@./=-]+$/u.test(arg) ? arg : singleQuoted(arg)));
  const command = [
    PYTEST[manager],
    ...selection,
    '-o cache_dir={reports}/pytest-cache --junitxml={reports}/pytest.xml',
  ].join(' ');
  const place =
    !folder || folder === '.'
      ? ''
      : ` --test-folder ${/^[\w@./-]+$/u.test(folder) ? folder : shellWord(folder)}`;
  return `--test-command ${shellWord(command)} --test-reports "{reports}/pytest.xml"${place}`;
}

function buildRefusalMessage(
  manager: SuiteSplitInput['manager'],
  folders: FolderSplitAnalysis,
  collectedTests: readonly string[],
  primaryInvocations: readonly PytestInvocation[],
  customRunners: readonly CustomRunnerSignal[],
  folder: string | null,
): string {
  const shallowFirst = (a: string, b: string) =>
    a.split('/').length - b.split('/').length || a.localeCompare(b);
  const nonUnitFolders = [...folders.e2eDirs, ...folders.integrationDirs, ...folders.heavyDirs]
    .sort(shallowFirst)
    .slice(0, 4);

  const reasons: string[] = [];
  if (nonUnitFolders.length > 0) {
    const unitNote =
      folders.unitDirs.length > 0 ? ` beside ${folders.unitDirs.slice(0, 2).join(', ')}` : '';
    reasons.push(
      `bare pytest would also collect separate test suites (${nonUnitFolders.join(', ')}${unitNote})`,
    );
  }
  if (customRunners.length > 0) {
    const firstRunner = customRunners[0]!;
    reasons.push(
      `${firstRunner.source} runs tests through its own runner (${firstRunner.command}) rather than bare pytest`,
    );
  }
  if (reasons.length === 0 && primaryInvocations.length > 0) {
    const first = primaryInvocations[0]!;
    reasons.push(`${first.source} configures pytest with custom selection (${first.rawCommand})`);
  }

  const extra: string[] = [];
  if (folders.unitDirs.length > 0) {
    extra.push(folders.unitDirs[0]!);
  } else if (primaryInvocations.length > 0) {
    const first = primaryInvocations[0]!;
    if (first.confcutdir !== null) extra.push(`--confcutdir=${first.confcutdir}`);
    extra.push(...first.paths);
    for (const ig of first.ignores) extra.push(`--ignore=${ig}`);
    if (first.marker !== null && !/['"]/u.test(first.marker)) extra.push('-m', first.marker);
  } else {
    const allInNonUnit = collectedTests.every((testPath) =>
      nonUnitFolders.some((dir) => isWithin(testPath, dir)),
    );
    extra.push(
      ...(allInNonUnit ? [nonUnitFolders[0]!] : nonUnitFolders.map((dir) => `--ignore=${dir}`)),
    );
  }

  const projectLine =
    primaryInvocations.length > 0
      ? ` Project command in ${primaryInvocations[0]!.source}: "${primaryInvocations[0]!.rawCommand}".`
      : customRunners.length > 0
        ? ` Project command in ${customRunners[0]!.source}: "${customRunners[0]!.command}".`
        : '';

  const advice = `Name the suite that counts, for example ${pytestExample(manager, extra, folder)}.`;
  return `Python tests keep suites apart: ${reasons.join('; ')}.${projectLine} ${advice}`;
}

export function inspectPythonSuiteSplit(input: SuiteSplitInput): SuiteSplitDecision {
  const {
    paths,
    ownPaths,
    tracked,
    read,
    manager,
    collectedTests,
    testpaths,
    addoptsPaths = [],
    addoptsFilters,
    doctestGlobs,
    configFile,
    around,
  } = input;
  if (collectedTests.length === 0) return { kind: 'plain' };

  const trackedDirs = collectTrackedDirs(paths);
  const suites = analyzeSuiteFolders(collectedTests, testpaths);

  let { build, workflows } = declarations(ownPaths, read, trackedDirs, tracked);
  if (around && !build.some(hasTests) && !hasTests(workflows)) {
    ({ build, workflows } = declaredAround(around));
  }
  const fileOf = ({ source, around: outside }: PytestInvocation) =>
    around && outside ? posix.relative(around.folder, source) : source;
  const allCustomRunners = [...build, workflows].flatMap((source) => source.customRunners);

  // A bare build command confirms the full suite. Workflows decide only without a build command.
  const builds = build.map((source) => source.invocations).filter((calls) => calls.length > 0);
  const primarySource = builds.length > 0 ? 'build' : 'workflow';
  const primaryRaw = builds[0] ?? workflows.invocations;
  const candidates = builds.length > 0 ? builds.flat() : workflows.invocations;
  if (candidates.some((inv) => inv.bare)) return { kind: 'plain' };

  for (const inv of primaryRaw) {
    const exclusion = inv.exclusions.find((flag) => !addoptsFilters.includes(flag));
    if (exclusion)
      return {
        kind: 'refuse',
        message: `${inv.source} filters pytest with ${exclusion.split('=')[0]}, so supply the selected suite with --test-command and --test-reports.`,
      };
  }

  const uniqueByKey = new Map<string, PytestInvocation>();
  for (const inv of primaryRaw) {
    const key = invocationKey(inv);
    if (!uniqueByKey.has(key)) uniqueByKey.set(key, inv);
  }
  const primaryInvocations = [...uniqueByKey.values()];

  // Suites that the project itself runs in one call with its unit tests are not kept apart.
  const selects = (inv: PytestInvocation, dir: string) =>
    inv.paths.some((p) => isWithin(dir, p)) || addoptsPaths.some((p) => isWithin(dir, p));
  const runsWithUnitTests = (dir: string) =>
    primaryInvocations.some(
      (inv) =>
        !inv.dynamic &&
        inv.marker === null &&
        inv.keyword === null &&
        selects(inv, dir) &&
        !inv.ignores.some((ig) => isWithin(dir, ig) || isWithin(ig, dir)) &&
        suites.unitDirs.some((unit) => selects(inv, unit)),
    );
  const others = [...suites.e2eDirs, ...suites.integrationDirs, ...suites.heavyDirs];
  const runsTogether = suites.hasSplit && others.every(runsWithUnitTests);
  const folders: FolderSplitAnalysis = {
    ...suites,
    hasSplit: suites.hasSplit && !runsTogether,
  };

  // Try to narrow cleanly when exactly one non-dynamic, non-bare command stands in plain words.
  if (primaryInvocations.length === 1) {
    const inv = primaryInvocations[0]!;
    // Pytest appends command paths to positional addopts, which already select the collected files.
    const narrowedPaths = addoptsPaths.length > 0 ? [] : inv.paths;
    const pathsAreCleanDirs =
      inv.paths.every((p) => trackedDirs.has(p) && (runsTogether || !isNonUnitPath(p))) &&
      (inv.paths.length === 0 ||
        inv.paths.some((p) => collectedTests.some((testPath) => isWithin(testPath, p))));
    const effectiveIgnores = inv.ignores.filter(
      (ig) =>
        (narrowedPaths.length === 0 || narrowedPaths.some((p) => isWithin(ig, p))) &&
        collectedTests.some((testPath) => isWithin(testPath, ig)),
    );
    const hasCustomRunnerBlockingWorkflow =
      primarySource === 'workflow' && allCustomRunners.length > 0;

    if (!inv.dynamic && pathsAreCleanDirs && !hasCustomRunnerBlockingWorkflow) {
      const excludedByPath =
        narrowedPaths.length > 0
          ? collectedTests.filter(
              (testPath) =>
                !DOT_TOP_FOLDER.test(testPath) && !narrowedPaths.some((p) => isWithin(testPath, p)),
            )
          : [];
      const excludesDoctests = matchesDoctestGlobOutside(input, narrowedPaths);
      const markerIsNew =
        inv.marker !== null && !addoptsFilters.includes(`-m ${JSON.stringify(inv.marker)}`);
      const keywordIsNew =
        inv.keyword !== null && !addoptsFilters.includes(`-k ${JSON.stringify(inv.keyword)}`);

      const confcutIsNew = inv.confcutdir !== null;

      const actuallyNarrows =
        excludedByPath.length > 0 ||
        effectiveIgnores.length > 0 ||
        excludesDoctests ||
        markerIsNew ||
        keywordIsNew ||
        confcutIsNew;

      if (!actuallyNarrows && !folders.hasSplit && allCustomRunners.length === 0) {
        return { kind: 'plain' };
      }

      if (actuallyNarrows) {
        const extraArgs: string[] = [
          ...(inv.confcutdir !== null ? [`--confcutdir=${inv.confcutdir}`] : []),
          ...inv.paths,
          ...effectiveIgnores.map((ig) => `--ignore=${ig}`),
          ...(markerIsNew && inv.marker !== null ? ['-m', inv.marker] : []),
          ...(keywordIsNew && inv.keyword !== null ? ['-k', inv.keyword] : []),
        ];
        const notRun: NotRun[] = [];
        const seen = new Set<string>();
        const pushNotRun = (entry: NotRun) => {
          const key = `${entry.folder}\0${entry.file}\0${entry.reason}`;
          if (seen.has(key)) return;
          seen.add(key);
          notRun.push(entry);
        };

        for (const excluded of excludedByPath) {
          const folder = summarizeExcludedFolder(excluded, inv.paths);
          pushNotRun({
            folder,
            file: fileOf(inv),
            reason: `is left out because ${inv.source} narrows pytest to ${inv.paths.join(', ')}`,
          });
        }
        for (const ig of effectiveIgnores) {
          pushNotRun({
            folder: ig,
            file: fileOf(inv),
            reason: `excludes this folder through --ignore in ${inv.source}`,
          });
        }
        if (markerIsNew && inv.marker !== null) {
          pushNotRun({
            folder: '.',
            file: fileOf(inv),
            reason: `filters tests through -m ${JSON.stringify(inv.marker)} in ${inv.source}`,
          });
        }
        if (keywordIsNew && inv.keyword !== null) {
          pushNotRun({
            folder: '.',
            file: fileOf(inv),
            reason: `filters tests through -k ${JSON.stringify(inv.keyword)} in ${inv.source}`,
          });
        }
        if (excludesDoctests) {
          pushNotRun({
            folder: '.',
            file: configFile ?? fileOf(inv),
            reason: `leaves out doctest files (${doctestGlobs.join(', ')}) outside ${inv.paths.join(', ')} per ${inv.source}`,
          });
        }
        return {
          kind: 'narrow',
          extraArgs,
          narrowedPaths,
          narrowedIgnores: effectiveIgnores,
          notRun,
        };
      }
    }
  }

  // If we reach here, no single plain narrow command applied. Refuse whenever suite separation,
  // a custom test runner, or a complex/non-unit build pytest command was found.
  const hasBuildSplitSignal =
    (primarySource === 'build' &&
      primaryInvocations.some(
        (inv) =>
          inv.dynamic ||
          inv.paths.length > 0 ||
          inv.ignores.length > 0 ||
          inv.marker !== null ||
          inv.keyword !== null,
      )) ||
    primaryInvocations.some((inv) => inv.changedDir && inv.dynamic);

  const hasWorkflowSuiteIsolation =
    primaryInvocations.length > 1 &&
    primaryInvocations.some(
      (inv) =>
        inv.confcutdir !== null ||
        inv.ignores.some((ig) =>
          primaryInvocations.some(
            (other) => other !== inv && other.paths.some((p) => isWithin(p, ig)),
          ),
        ),
    );

  if (
    folders.hasSplit ||
    allCustomRunners.length > 0 ||
    hasBuildSplitSignal ||
    hasWorkflowSuiteIsolation
  ) {
    if (
      primaryInvocations.length === 0 &&
      allCustomRunners.length === 0 &&
      folders.unitDirs.some((dir) => !dir.includes('/'))
    )
      return {
        kind: 'refuse',
        message: `Found ${others.join(', ')} beside ${folders.unitDirs.join(', ')}, so choose the suite with --test-command and --test-reports.`,
      };
    return {
      kind: 'refuse',
      message: buildRefusalMessage(
        manager,
        folders,
        collectedTests,
        primaryInvocations,
        allCustomRunners,
        around?.folder ?? null,
      ),
    };
  }

  return { kind: 'plain' };
}
