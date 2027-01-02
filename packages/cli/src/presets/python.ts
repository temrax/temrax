// Python (`docs/technologies/python.md`): uv and Poetry projects via project test commands, and
// plain pip/venv pytest projects via the standard Python stack adapter (`keepAdapter: true`).
// Standard-library `unittest` writes no report by itself; `unittest.TestCase` suites run through
// pytest with a setup note. Tests that pytest would not collect are named under `notRun`, and
// setup stops only when competing managers block selection or nothing at all would run.
import { posix } from 'node:path';
import { shellWord } from '../shell-word.ts';
import {
  argStart,
  HATCH_PYTEST_ARGS,
  inspectPythonSuiteSplit,
  pytestExample,
  PYTEST_VALUE_FLAGS,
  shellSegments,
  shellTokens,
} from './python-suites.ts';
import { chosenCall, notLoaded, unittestCalls, UNITTEST_SCRIPT } from './python-unittest.ts';
import type { NotRun, PresetAnswer, PresetCommand, PresetProject } from './types.ts';

export const title = 'Python';
export const markers = [
  'setup.cfg',
  'pyproject.toml',
  'pytest.ini',
  'requirements.txt',
  'setup.py',
  'uv.lock',
  'poetry.lock',
  'Pipfile',
  'Pipfile.lock',
  'pdm.lock',
  'pixi.lock',
  'manage.py',
  'environment.yml',
  'environment.yaml',
];

type PythonManager = 'pip' | 'uv' | 'poetry' | 'hatch';

const ignoredPath =
  /(?:^|\/)(?:\.?venv|vendor|_vendored|third_party|fixtures|examples?|samples?|docs|testdata)\//u;
const nonExampleIgnoredPath =
  /(?:^|\/)(?:\.?venv|vendor|_vendored|third_party|fixtures|samples?|docs|testdata)\//u;
const examplePyFile = /(?:^|\/)examples?\/.*\.py$/u;
const exampleSubpackageManifest = /^(examples?)\/(.+)\/(?:pyproject\.toml|setup\.py)$/u;
export const pythonPackageSection =
  /^\s*\[(?:project|build-system|tool\.(?:poetry|flit|hatch\.build|setuptools|maturin|pdm))(?:\.|\])/mu;

const DEFAULT_PYTHON_FILES: readonly string[] = ['test_*.py', '*_test.py'];
export const isDefaultPythonFile = compilePythonFileMatcher(DEFAULT_PYTHON_FILES);
const inTestFolder = /(?:^|\/)tests?\//u;
const djangoTestsFile = /(?:^|\/)tests\.py$/u;
const testNamedPyFile = /(?:^|\/)test[^/]*\.py$/u;
const pythonHelperStem =
  /^test_(?:utils?|helpers?|support|data|settings|config|base|common|fixtures?|mocks?|fakes?|stubs?)\.py$/iu;
const pythonTestDef = /^[ \t]*(?:(?:async[ \t]+)?def[ \t]+test_|class[ \t]+Test\w*)/mu;
const nestedLockFile = /^.+\/(?:uv|poetry)\.lock$/u;
const nestedPytestIni = /^.+\/\.?pytest\.ini$/u;
const nestedPyproject = /^.+\/pyproject\.toml$/u;
const pytestIniOptionsPattern = /^\s*\[tool\.pytest(?:\.|\])/mu;

const mainPythonMarkers = ['pyproject.toml', 'pytest.ini', 'requirements.txt', 'setup.py'] as const;
const unsupportedManagerFiles = [
  ['Pipfile.lock', 'Pipenv'],
  ['Pipfile', 'Pipenv'],
  ['pdm.lock', 'PDM'],
  ['pixi.lock', 'Pixi'],
  ['pixi.toml', 'Pixi'],
] as const;

const requirementsFile =
  /(?:^|\/)(?:requirements(?:[-_.][^/]*)?|(?:dev|test)[-_.]requirements(?:[-_.][^/]*)?)\.txt$/iu;
const devOrTestRequirementsFile =
  /^(?:requirements[-_.](?:dev|test)[^/]*|(?:dev|test)[-_.]requirements[^/]*)\.txt$/iu;
const pytestConfigFiles = new Set([
  'pytest.toml',
  '.pytest.toml',
  'pytest.ini',
  '.pytest.ini',
  'conftest.py',
]);
const manifestFiles = new Set([
  'pyproject.toml',
  'setup.cfg',
  'setup.py',
  'tox.ini',
  'uv.lock',
  'poetry.lock',
  'environment.yml',
  'environment.yaml',
]);

const uvSectionPattern = /^\s*\[tool\.uv(?:\.|\])/mu;
const poetrySectionPattern = /^\s*\[tool\.poetry(?:\.|\])/mu;
const hatchEnvSectionPattern = /^\s*\[tool\.hatch\.envs(?:\.|\])/mu;
const condaPythonDepPattern = /^(?:[A-Za-z0-9_.-]+::)?python(?:$|\s|[=<>!~])/iu;
const pytestMentionPattern = /(?:^|[^a-z0-9_-])pytest(?:[^a-z0-9_-]|$)/iu;
const mainGuardPattern = /^[ \t]*if[ \t]+__name__[ \t]*==[ \t]*["']__main__["'][ \t]*:/mu;
const mainCliArgPattern =
  /\b(?:argparse|ArgumentParser|optparse|getopt|parse_args|parse_known_args|sys\.argv)\b/u;

function condaPythonItem(item: string): boolean {
  const value = item.trim();
  return !/:(?:\s|$)/u.test(value) && condaPythonDepPattern.test(unquoteTomlString(value).trim());
}

// A flow list can contain a nested installer list, for example [pip, {pip: [a, b]}].
function inlineCondaPython(items: string): boolean {
  let depth = 0;
  let start = 0;
  let found = false;
  for (const token of items.matchAll(/"[^"]*"|'[^']*'|[\[\]{},]/gu)) {
    const mark = token[0];
    if (mark === ']' && depth === 0)
      return found || condaPythonItem(items.slice(start, token.index));
    if (mark === '[' || mark === '{') depth += 1;
    if (mark === ']' || mark === '}') depth -= 1;
    if (mark === ',' && depth === 0) {
      found ||= condaPythonItem(items.slice(start, token.index));
      start = token.index + 1;
    }
  }
  return false;
}

/** Only a direct entry under top-level dependencies declares the Conda interpreter. */
export function isCondaPythonEnv(text: string): boolean {
  const clean = text.replace(/#.*$/gmu, '');
  const inline = /^dependencies[ \t]*:\s*\[/mu.exec(clean);
  if (inline) return inlineCondaPython(clean.slice(inline.index + inline[0].length));

  let inDependencies = false;
  let itemIndent: number | undefined;
  for (const rawLine of clean.split(/\r?\n/u)) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    if (!inDependencies) {
      inDependencies = /^dependencies\s*:$/u.test(line);
      continue;
    }
    const trimmed = line.trimStart();
    const indent = line.length - trimmed.length;
    itemIndent ??= indent;
    if (indent > itemIndent) continue;
    if (indent < itemIndent || !/^-(?:\s|$)/u.test(trimmed)) break;
    if (condaPythonItem(trimmed.slice(1))) return true;
  }
  return false;
}

// A file outside pytest's configured patterns counts as a test only when it defines one, never
// merely because it imports pytest or unittest (e.g. test helpers or mock utilities).
const definesTestFunction = /^\s*(?:async\s+)?def\s+test[A-Za-z0-9_]*\s*\(/mu;
const definesTestClass = /^\s*class\s+Test[A-Za-z0-9_]*(?:\s*\(|\s*:)/mu;
const definesTestCaseSubclass =
  /^\s*class\s+\w+\s*\([^)]*\b(?:[A-Za-z_]\w*\.)*TestCase\b[^)]*\)\s*:/mu;
const unittestImportPattern = /^\s*(?:import\s+unittest\b|from\s+unittest\b)/mu;
const pytestImportPattern = /^\s*(?:import\s+pytest\b|from\s+pytest\b)/mu;

const UNITTEST_NOTE =
  'The tests run with pytest, which has to be installed in the environment (standard library unittest writes no test report by itself).';

const UV_WORKTREE_NOTE =
  'In a new checkout or git worktree, run "uv sync" (or set UV_PROJECT_ENVIRONMENT to a synced environment) before running Temrax.';

const POETRY_WORKTREE_NOTE =
  'In a new checkout or git worktree, run "poetry install" (or activate an existing environment via VIRTUAL_ENV) before running Temrax.';

const HATCH_WORKTREE_NOTE =
  'In a new checkout or git worktree, include pytest in the default Hatch environment and run "hatch run python -B -m pytest --version" before running Temrax.';

const CONDA_ENV_NOTE =
  'Run Temrax with this Conda environment activated (outside the checkout) so "python" resolves to it on PATH.';

export const PYTHON_FILES_NOTE =
  'Pytest selects tests using the configured python_files patterns. Run Temrax with an external Python virtual environment activated (outside the checkout) so "python" resolves to it on PATH.';

const unittestNote = (line: string, source: string, folder = '.') =>
  `The tests run as "${line}" in ${source} does. ${posix.join(folder, UNITTEST_SCRIPT)} starts them and writes the report. Commit it with the configuration.`;

function pytestInitLine(manager: PythonManager, folder?: string): string | null {
  if (folder && folder !== '.' && shellWord(folder) === null) return null;
  return `temrax init ${pytestExample(manager, [], folder)}`;
}

function wrapperInitLine(folder?: string): string | null {
  let place = '';
  if (folder && folder !== '.') {
    const word = shellWord(folder);
    if (word === null) return null;
    place = ` --test-folder ${word}`;
  }
  return `temrax init --test-command "./test.sh {reports}" --test-reports "{reports}/junit.xml"${place}`;
}

/** What each manager needs to find its environment. */
const ENVIRONMENT = {
  uv: ['UV_PROJECT_ENVIRONMENT', 'UV_PYTHON_INSTALL_DIR', 'APPDATA'],
  poetry: ['POETRY_VIRTUALENVS_PATH', 'POETRY_VIRTUALENVS_IN_PROJECT', 'VIRTUAL_ENV', 'APPDATA'],
  hatch: [
    'HATCH_DATA_DIR',
    'HATCH_CACHE_DIR',
    'HATCH_ENV_TYPE_VIRTUAL_PATH',
    'XDG_DATA_HOME',
    'XDG_CACHE_HOME',
    'APPDATA',
  ],
  pip: ['VIRTUAL_ENV', 'CONDA_PREFIX', 'CONDA_DEFAULT_ENV', 'APPDATA'],
} as const;

const HOW_MANUAL =
  'Keep one package manager, or name the test command with --test-command and --test-reports.';

interface PytestConfig {
  readonly file: string | null;
  readonly pythonFiles: readonly string[];
  readonly testpaths: readonly string[];
  readonly noRecurse: readonly string[];
  readonly addoptsPaths: readonly string[];
  readonly ignorePaths: readonly string[];
  readonly addoptsFilters: readonly string[];
  readonly doctestGlobs: readonly string[];
  readonly needsPytestReport: boolean;
  readonly hasDjangoSettings: boolean;
  readonly importlibMode: boolean;
}

interface ToxPytestRun {
  readonly factor: string | null;
  readonly ds: string | null;
  readonly ignores: readonly string[];
}

function definesPythonTest(text: string): boolean {
  return (
    definesTestFunction.test(text) ||
    definesTestClass.test(text) ||
    definesTestCaseSubclass.test(text)
  );
}

function isUncollectedTestFile(path: string, text: string): boolean {
  if (definesTestCaseSubclass.test(text)) return true;
  if (isDefaultPythonFile(path) || inTestFolder.test(path) || djangoTestsFile.test(path))
    return definesPythonTest(text);
  if (testNamedPyFile.test(path)) return definesTestFunction.test(text);
  return false;
}

function classifyManager(
  tracked: ReadonlySet<string>,
  pyproject: string | null,
):
  | { readonly outcome: 'found'; readonly manager: PythonManager }
  | { readonly outcome: 'refused'; readonly message: string } {
  const hasUvLock = tracked.has('uv.lock');
  const hasPoetryLock = tracked.has('poetry.lock');
  if (hasUvLock && hasPoetryLock)
    return {
      outcome: 'refused',
      message: `Competing lockfiles found (uv.lock, poetry.lock). ${HOW_MANUAL}`,
    };

  const hasUvConfig = pyproject !== null && uvSectionPattern.test(pyproject);
  const hasPoetryConfig = pyproject !== null && poetrySectionPattern.test(pyproject);

  const isUv = hasUvLock || hasUvConfig;
  if (isUv && (hasPoetryLock || hasPoetryConfig))
    return {
      outcome: 'refused',
      message: `Competing Python package managers found (uv and Poetry). ${HOW_MANUAL}`,
    };

  if (isUv) return { outcome: 'found', manager: 'uv' };
  // Poetry is selected only when poetry.lock is tracked — never from poetry-core build-backend
  // or [tool.poetry] metadata without a lockfile.
  if (hasPoetryLock) return { outcome: 'found', manager: 'poetry' };
  // Hatch CLI is selected only when `[tool.hatch.envs.default]` declares pytest (directly, via
  // enabled optional-dependency features, or in default scripts), never merely from hatchling or
  // non-default Hatch environments such as `[tool.hatch.envs.types]` or `[tool.hatch.envs.hatch-test]`.
  if (pyproject !== null && hatchDefaultHasPytest(pyproject))
    return { outcome: 'found', manager: 'hatch' };
  return { outcome: 'found', manager: 'pip' };
}

function hatchScriptInvokesPytest(raw: string): boolean {
  const trimmed = raw.trim();
  const commands = trimmed.startsWith('[')
    ? parseTomlStringArray(trimmed)
    : [unquoteTomlString(trimmed)];
  for (const cmd of commands) {
    for (const seg of shellSegments(cmd)) {
      const cleaned = seg.replace(/^[-]+/u, '').trim();
      if (argStart(shellTokens(cleaned)) !== -1) return true;
    }
  }
  return false;
}

function hatchDefaultHasPytest(pyproject: string): boolean {
  if (!hatchEnvSectionPattern.test(pyproject)) return false;
  const defaultScripts = extractTomlSection(pyproject, ['tool.hatch.envs.default.scripts']);
  if (defaultScripts !== null) {
    for (const value of defaultScripts.values()) {
      if (hatchScriptInvokesPytest(value)) return true;
    }
  }
  const defaultEnv = extractTomlSection(pyproject, ['tool.hatch.envs.default']);
  if (defaultEnv === null) return false;
  for (const key of ['dependencies', 'extra-dependencies'] as const) {
    const val = defaultEnv.get(key);
    if (val !== undefined && pytestMentionPattern.test(val)) return true;
  }
  const rawFeatures = defaultEnv.get('features');
  if (rawFeatures !== undefined) {
    const features = parseListOption(rawFeatures, true);
    if (features.length > 0) {
      const optDeps = extractTomlSection(pyproject, ['project.optional-dependencies']);
      if (optDeps !== null) {
        for (const feature of features) {
          const val = optDeps.get(feature.toLowerCase());
          if (val !== undefined && pytestMentionPattern.test(val)) return true;
        }
      }
    }
  }
  return false;
}

function stripTomlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote !== null) {
      if (quote === '"' && escaped) {
        escaped = false;
      } else if (quote === '"' && ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function extractIniSection(
  text: string,
  sectionNames: readonly string[],
): Map<string, string> | null {
  const wanted = new Set(sectionNames);
  const lines = text.split(/\r\n|\n|\r/u);
  let active = false;
  let found = false;
  let currentKey: string | null = null;
  const values = new Map<string, string>();
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    const header = /^\[([^\]]+)\]$/u.exec(trimmed);
    if (header) {
      active = wanted.has(header[1]!.trim());
      if (active) found = true;
      currentKey = null;
      continue;
    }
    if (!active) continue;
    if (/^[ \t]/u.test(raw) && currentKey !== null) {
      const prev = values.get(currentKey) ?? '';
      values.set(currentKey, prev.length > 0 ? `${prev}\n${trimmed}` : trimmed);
      continue;
    }
    const pair = /^([A-Za-z0-9_.-]+)\s*[:=]\s*(.*)$/u.exec(trimmed);
    if (!pair) {
      currentKey = null;
      continue;
    }
    currentKey = pair[1]!.toLowerCase();
    values.set(currentKey, pair[2]!.trim());
  }
  return found ? values : null;
}

function unquoteTomlString(raw: string): string {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    try {
      return String(JSON.parse(raw));
    } catch {
      return raw.slice(1, -1);
    }
  }
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1);
  return raw;
}

function parseTomlStringArray(raw: string): readonly string[] {
  const inner = raw.trim().slice(1, -1);
  const items: string[] = [];
  let i = 0;
  while (i < inner.length) {
    const ch = inner[i]!;
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let end = i + 1;
      let escaped = false;
      while (end < inner.length) {
        const cur = inner[end]!;
        if (quote === '"' && escaped) {
          escaped = false;
        } else if (quote === '"' && cur === '\\') {
          escaped = true;
        } else if (cur === quote) {
          break;
        }
        end += 1;
      }
      items.push(unquoteTomlString(inner.slice(i, end + 1)));
      i = end + 1;
    } else {
      i += 1;
    }
  }
  return items;
}

function extractTomlSection(
  text: string,
  sectionNames: readonly string[],
): Map<string, string> | null {
  const wanted = new Set(sectionNames);
  const lines = text.split(/\r\n|\n|\r/u);
  let active = false;
  let found = false;
  let pendingKey: string | null = null;
  let pendingValue = '';
  let bracketDepth = 0;
  const values = new Map<string, string>();

  const countBrackets = (segment: string): number => {
    let delta = 0;
    let quote: '"' | "'" | null = null;
    let escaped = false;
    for (let i = 0; i < segment.length; i += 1) {
      const ch = segment[i]!;
      if (quote !== null) {
        if (quote === '"' && escaped) escaped = false;
        else if (quote === '"' && ch === '\\') escaped = true;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '[') {
        delta += 1;
      } else if (ch === ']') {
        delta -= 1;
      }
    }
    return delta;
  };

  for (const raw of lines) {
    const clean = stripTomlComment(raw).trim();
    if (clean.length === 0) continue;
    if (pendingKey !== null) {
      pendingValue += ' ' + clean;
      bracketDepth += countBrackets(clean);
      if (bracketDepth <= 0) {
        values.set(pendingKey, pendingValue.trim());
        pendingKey = null;
        pendingValue = '';
        bracketDepth = 0;
      }
      continue;
    }
    const header = /^\[{1,2}\s*([^\]]+?)\s*\]{1,2}$/u.exec(clean);
    if (header) {
      active = wanted.has(header[1]!.trim());
      if (active) found = true;
      continue;
    }
    if (!active) continue;
    const pair = /^([A-Za-z0-9_.-]+)\s*=\s*(.*)$/u.exec(clean);
    if (!pair) continue;
    const key = pair[1]!.toLowerCase();
    const val = pair[2]!.trim();
    const depth = countBrackets(val);
    if (depth > 0) {
      pendingKey = key;
      pendingValue = val;
      bracketDepth = depth;
    } else {
      values.set(key, val);
    }
  }
  // An unfinished array has a key but no usable value.
  if (pendingKey === 'addopts') values.set(pendingKey, '');
  return found ? values : null;
}

function splitShellArgs(raw: string): readonly string[] {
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
      if (quote === '"' && ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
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

function parseListOption(raw: string | undefined, isToml: boolean): readonly string[] {
  if (raw === undefined || raw.trim().length === 0) return [];
  const trimmed = raw.trim();
  if (isToml && trimmed.startsWith('[')) return parseTomlStringArray(trimmed).filter(Boolean);
  return (isToml ? unquoteTomlString(trimmed) : trimmed).split(/\s+/u).filter(Boolean);
}

export function hasSetupProjectName(manifest: string): boolean {
  return Boolean(extractIniSection(manifest, ['metadata'])?.get('name')?.trim());
}

export function pythonProjectName(manifest: string) {
  const name = extractTomlSection(manifest, ['project', 'tool.poetry'])?.get('name');
  return (
    name &&
    unquoteTomlString(name)
      .toLowerCase()
      .replace(/[-_.]+/gu, '-')
  );
}

function parseAddoptsOption(raw: string | undefined, isToml: boolean): readonly string[] {
  if (raw === undefined || raw.trim().length === 0) return [];
  const trimmed = raw.trim();
  if (isToml) {
    if (trimmed.startsWith('[')) return parseTomlStringArray(trimmed).filter(Boolean);
    return splitShellArgs(unquoteTomlString(trimmed));
  }
  return splitShellArgs(trimmed);
}

function normalizeRelativeFolder(raw: string): string {
  const segments: string[] = [];
  for (const segment of raw.replaceAll('\\', '/').split('/')) {
    if (segment === '' || segment === '.') continue;
    segments.push(segment);
  }
  return segments.length === 0 ? '.' : segments.join('/');
}

function inspectAddopts(args: readonly string[]): {
  readonly addoptsPaths: readonly string[];
  readonly ignorePaths: readonly string[];
  readonly filters: readonly string[];
  readonly doctestGlobs: readonly string[];
} {
  const addoptsPaths: string[] = [];
  const ignorePaths: string[] = [];
  const filters: string[] = [];
  const doctestGlobs: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === '--ignore' && i + 1 < args.length) {
      ignorePaths.push(normalizeRelativeFolder(args[i + 1]!));
      i += 1;
    } else if (token.startsWith('--ignore=')) {
      ignorePaths.push(normalizeRelativeFolder(token.slice('--ignore='.length)));
    } else if (token === '--doctest-glob' && i + 1 < args.length) {
      doctestGlobs.push(args[i + 1]!);
      i += 1;
    } else if (token.startsWith('--doctest-glob=')) {
      doctestGlobs.push(token.slice('--doctest-glob='.length));
    } else if ((token === '-m' || token === '-k') && i + 1 < args.length) {
      filters.push(`${token} ${JSON.stringify(args[i + 1]!)}`);
      i += 1;
    } else if ((token.startsWith('-m') || token.startsWith('-k')) && token.length > 2) {
      const flag = token.slice(0, 2);
      const value = token[2] === '=' ? token.slice(3) : token.slice(2);
      filters.push(`${flag} ${JSON.stringify(value)}`);
    } else if ((token === '--ignore-glob' || token === '--deselect') && i + 1 < args.length) {
      filters.push(`${token}=${args[i + 1]!}`);
      i += 1;
    } else if (token.startsWith('--ignore-glob=') || token.startsWith('--deselect=')) {
      filters.push(token);
    } else if (PYTEST_VALUE_FLAGS.has(token) && !args[i + 1]?.startsWith('-')) {
      i += 1;
    } else if (!token.startsWith('-')) {
      const [path] = token.split('::');
      if (path) addoptsPaths.push(normalizeRelativeFolder(path));
      if (token.includes('::')) filters.push(token);
    }
  }
  return { addoptsPaths, ignorePaths, filters, doctestGlobs };
}

/** A setup.cfg from another tool must not claim a Python project. */
export function hasPytestFilePatterns(text: string): boolean {
  return Boolean(extractIniSection(text, ['tool:pytest'])?.get('python_files')?.trim());
}

const pytestCandidates: readonly {
  readonly file: string;
  readonly isToml: boolean;
  readonly sections: readonly string[];
}[] = [
  { file: 'pytest.toml', isToml: true, sections: ['pytest'] },
  { file: '.pytest.toml', isToml: true, sections: ['pytest'] },
  { file: 'pytest.ini', isToml: false, sections: ['pytest'] },
  { file: '.pytest.ini', isToml: false, sections: ['pytest'] },
  { file: 'pyproject.toml', isToml: true, sections: ['tool.pytest.ini_options', 'tool.pytest'] },
  { file: 'tox.ini', isToml: false, sections: ['pytest'] },
  { file: 'setup.cfg', isToml: false, sections: ['tool:pytest'] },
];

export function isPytestConfig(path: string): boolean {
  return pytestCandidates.some(({ file }) => file === path);
}

function parsePytestConfig(
  tracked: ReadonlySet<string>,
  read: PresetProject['read'],
  cwd = '.',
): PytestConfig {
  for (const { file, isToml, sections } of pytestCandidates) {
    const path = posix.join(cwd, file);
    if (!tracked.has(path)) continue;
    const text = read(path);
    if (text === null) continue;
    const map = isToml ? extractTomlSection(text, sections) : extractIniSection(text, sections);
    if (map === null) continue;
    const customFiles = parseListOption(map.get('python_files'), isToml)
      .flatMap((entry) => entry.split(/\s+/u))
      .filter(Boolean);
    const testpaths = parseListOption(map.get('testpaths'), isToml).map(normalizeRelativeFolder);
    const addopts = map.get('addopts');
    // The TOML reader sees just the opening line of a multiline string.
    const delimiter = addopts?.slice(0, 3);
    const incomplete =
      isToml &&
      (addopts === '' ||
        ((delimiter === '"""' || delimiter === "'''") && !addopts?.includes(delimiter, 3)));
    const addoptsArgs = parseAddoptsOption(incomplete ? undefined : addopts, isToml);
    const { addoptsPaths, ignorePaths, filters, doctestGlobs } = inspectAddopts(addoptsArgs);
    const hasDjangoSettings =
      map.has('django_settings_module') ||
      addoptsArgs.some((arg) => arg === '--ds' || arg.startsWith('--ds='));
    const importlibMode = addoptsArgs.some(
      (arg, idx) =>
        arg === '--import-mode=importlib' ||
        (arg === '--import-mode' && addoptsArgs[idx + 1] === 'importlib'),
    );
    return {
      file,
      pythonFiles: customFiles.length > 0 ? customFiles : DEFAULT_PYTHON_FILES,
      testpaths,
      noRecurse: parseListOption(map.get('norecursedirs'), isToml),
      addoptsPaths,
      ignorePaths,
      addoptsFilters: filters,
      doctestGlobs,
      needsPytestReport:
        incomplete ||
        doctestGlobs.length > 0 ||
        addoptsArgs.some(
          (arg) => arg === '--doctest-modules' || arg === '--cov' || arg.startsWith('--cov='),
        ),
      hasDjangoSettings,
      importlibMode,
    };
  }

  return {
    file: null,
    pythonFiles: DEFAULT_PYTHON_FILES,
    testpaths: [],
    noRecurse: [],
    addoptsPaths: [],
    ignorePaths: [],
    addoptsFilters: [],
    doctestGlobs: [],
    needsPytestReport: false,
    hasDjangoSettings: false,
    importlibMode: false,
  };
}

function findDuplicatePytestModules(
  tests: readonly string[],
  tracked: ReadonlySet<string>,
): { readonly moduleName: string; readonly files: readonly string[] } | null {
  const byModule = new Map<string, string[]>();
  for (const file of tests) {
    if (/(?:^|\/)\.[^/]+\//u.test(file)) continue;
    const stem = posix.basename(file).replace(/\.py$/iu, '');
    const segs = [stem];
    let dir = posix.dirname(file);
    while (dir !== '.' && dir !== '/' && tracked.has(`${dir}/__init__.py`)) {
      segs.unshift(posix.basename(dir));
      dir = posix.dirname(dir);
    }
    const mod = segs.join('.');
    const list = byModule.get(mod) ?? [];
    list.push(file);
    byModule.set(mod, list);
  }
  const collisions = [...byModule.entries()]
    .filter(([, files]) => files.length > 1)
    .sort(([a], [b]) => a.localeCompare(b));
  if (collisions.length === 0) return null;
  const [moduleName, files] = collisions[0]!;
  return { moduleName, files: [...files].sort((a, b) => a.localeCompare(b)) };
}

function parseToxPytestSettings(text: string): readonly ToxPytestRun[] {
  const lines = text.split(/\r\n|\n|\r/u);
  const sections: { readonly name: string; readonly values: Map<string, string> }[] = [];
  let current: { readonly name: string; readonly values: Map<string, string> } | null = null;
  let currentKey: string | null = null;
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    const header = /^\[([^\]]+)\]$/u.exec(trimmed);
    if (header) {
      const name = header[1]!.trim();
      current =
        name === 'testenv' || name.startsWith('testenv:') ? { name, values: new Map() } : null;
      if (current) sections.push(current);
      currentKey = null;
      continue;
    }
    if (!current) continue;
    if (/^[ \t]/u.test(raw) && currentKey !== null) {
      const prev = current.values.get(currentKey) ?? '';
      current.values.set(currentKey, prev.length > 0 ? `${prev}\n${trimmed}` : trimmed);
      continue;
    }
    const pair = /^([A-Za-z0-9_.-]+)\s*[:=]\s*(.*)$/u.exec(trimmed);
    if (!pair) {
      currentKey = null;
      continue;
    }
    currentKey = pair[1]!.toLowerCase();
    current.values.set(currentKey, pair[2]!.trim());
  }

  const runs: ToxPytestRun[] = [];
  for (const section of sections) {
    const setenv = section.values.get('setenv') ?? '';
    let envDs: string | null = null;
    for (const line of setenv.split('\n')) {
      const clean = line.trim();
      const envMatch = /^(?:[A-Za-z0-9_!-]+:\s*)?DJANGO_SETTINGS_MODULE\s*=\s*(\S+)/u.exec(clean);
      if (envMatch) envDs = envMatch[1]!;
    }
    const commandsRaw = section.values.get('commands') ?? '';
    for (const line of commandsRaw.split('\n')) {
      let clean = line.trim();
      if (!clean) continue;
      let factor: string | null = null;
      const factorMatch = /^([A-Za-z0-9_!,.-]+):\s+(.+)$/u.exec(clean);
      if (factorMatch) {
        factor = factorMatch[1]!;
        clean = factorMatch[2]!.trim();
      }
      const tokens = splitShellArgs(clean);
      const pytestIndex = tokens.findIndex(
        (token, i) =>
          token === 'pytest' ||
          token === 'py.test' ||
          (token === 'pytest' && i > 0) ||
          (i >= 2 && tokens[i - 1] === '-m' && token === 'pytest'),
      );
      if (pytestIndex === -1) continue;
      let ds: string | null = envDs;
      const ignores: string[] = [];
      for (let i = pytestIndex + 1; i < tokens.length; i += 1) {
        const token = tokens[i]!;
        if (token === '--ds' && i + 1 < tokens.length) {
          ds = tokens[i + 1]!;
          i += 1;
        } else if (token.startsWith('--ds=')) {
          ds = token.slice('--ds='.length);
        } else if (token === '--ignore' && i + 1 < tokens.length) {
          ignores.push(normalizeRelativeFolder(tokens[i + 1]!));
          i += 1;
        } else if (token.startsWith('--ignore=')) {
          ignores.push(normalizeRelativeFolder(token.slice('--ignore='.length)));
        }
      }
      if (ds !== null) runs.push({ factor, ds, ignores });
    }
  }
  return runs;
}

function tryGlobToRegExp(pattern: string): RegExp | null {
  if (/[{}]/u.test(pattern)) return null;
  let out = '^';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (ch === '[') {
      const close = pattern.indexOf(']', i + 1);
      if (close === -1) return null;
      let content = pattern.slice(i + 1, close);
      if (content.length === 0) return null;
      if (content.startsWith('!')) content = '^' + content.slice(1);
      out += `[${content}]`;
      i = close;
    } else if (/[\\^$.|+()]/u.test(ch)) {
      out += '\\' + ch;
    } else {
      out += ch;
    }
  }
  try {
    return new RegExp(out + '$', 'u');
  } catch {
    return null;
  }
}

function globToRegExp(pattern: string): RegExp {
  const compiled = tryGlobToRegExp(pattern);
  if (compiled !== null) return compiled;
  const escaped = pattern.replace(/[\\^$.*+?()[\]{}|]/gu, '\\$&');
  return new RegExp(`^${escaped}$`, 'u');
}

function compilePythonFileMatcher(patterns: readonly string[]): (path: string) => boolean {
  const matchers = patterns.map((pattern) => {
    const normalized = pattern.replaceAll('\\', '/').replace(/^\.\//u, '');
    const glob = globToRegExp(normalized);
    const regex = patterns === DEFAULT_PYTHON_FILES ? new RegExp(glob.source, 'iu') : glob;
    const matchFullPath = normalized.includes('/');
    return (path: string) => regex.test(matchFullPath ? path : posix.basename(path));
  });
  return (path: string) => matchers.some((match) => match(path));
}

function isWithinAnyPrefix(path: string, prefixes: readonly string[]): boolean {
  return prefixes.some(
    (prefix) => prefix === '.' || path === prefix || path.startsWith(prefix + '/'),
  );
}

const globMetachar = /[*?[{]/u;

/**
 * Matches paths against pytest `testpaths` entries, supporting literal folders and glob patterns
 * (such as `pkg/*\/tests` or `pkg/**\/tests`). If any entry uses pattern syntax whose selection
 * cannot be determined reliably, `indeterminate` is `true` so no suite is falsely excluded.
 */
function compileTestpathMatcher(entries: readonly string[]): {
  readonly indeterminate: boolean;
  readonly matches: (path: string) => boolean;
  readonly suitePaths: (tests: readonly string[]) => readonly string[];
} {
  let indeterminate = false;
  const literals: string[] = [];
  const globs: RegExp[] = [];
  for (const entry of entries) {
    if (!globMetachar.test(entry)) {
      literals.push(entry);
      continue;
    }
    const regex = tryGlobToRegExp(entry);
    if (regex === null) indeterminate = true;
    else globs.push(regex);
  }
  const matchesGlob = (path: string) => globs.some((regex) => regex.test(path));
  return {
    indeterminate,
    matches(path) {
      if (isWithinAnyPrefix(path, literals)) return true;
      if (globs.length === 0) return false;
      for (let part = path; part !== '.'; part = posix.dirname(part)) {
        if (matchesGlob(part)) return true;
      }
      return false;
    },
    suitePaths(tests) {
      if (globs.length === 0) return entries;
      // Only a directly matched directory is an explicit suite, not every descendant.
      const explicit = new Set(entries);
      for (const test of tests) {
        for (let dir = posix.dirname(test); dir !== '.'; dir = posix.dirname(dir)) {
          if (matchesGlob(dir)) explicit.add(dir);
        }
      }
      return [...explicit];
    },
  };
}

function compilePytestSelection(config: PytestConfig) {
  // Pytest consults testpaths only when no positional arguments were supplied.
  const positional = config.addoptsPaths.length > 0;
  const roots = positional ? config.addoptsPaths : config.testpaths;
  const matcher = compileTestpathMatcher(roots);
  const ignoreGlob = '--ignore-glob=';
  const ignored = compileTestpathMatcher(
    config.addoptsFilters
      .filter((flag) => flag.startsWith(ignoreGlob))
      .map((flag) => {
        const pattern = normalizeRelativeFolder(flag.slice(ignoreGlob.length));
        return pattern.startsWith('*') && !pattern.includes('/') ? `**/${pattern}` : pattern;
      }),
  );
  const matchesName = compilePythonFileMatcher(config.pythonFiles);
  const matchesPythonFile = (path: string) =>
    config.addoptsPaths.includes(path) || matchesName(path);
  const exclusion = (path: string) => {
    if (isWithinAnyPrefix(path, config.ignorePaths)) {
      return config.ignorePaths.includes(path)
        ? `excludes ${posix.basename(path)} through --ignore in addopts`
        : 'excludes this folder through --ignore in addopts';
    }
    if (ignored.matches(path))
      return `excludes ${posix.basename(path)} through --ignore-glob in addopts`;
    if (config.noRecurse.length) {
      for (let dir = posix.dirname(path); dir !== '.' && dir !== '/'; dir = posix.dirname(dir)) {
        if (roots.includes(dir)) break;
        if (
          config.noRecurse.some((pattern) =>
            posix.matchesGlob(pattern.includes('/') ? dir : posix.basename(dir), pattern),
          )
        )
          return 'excludes this folder through norecursedirs';
      }
    }
    if (roots.length === 0 || matcher.indeterminate || matcher.matches(path)) return null;
    return positional
      ? 'selects other paths through addopts, which leaves out these tests'
      : 'sets testpaths, which leaves out these tests';
  };
  return {
    matchesPythonFile,
    exclusion,
    remainingFilters: config.addoptsFilters.filter(
      (flag) => ignored.indeterminate || !flag.startsWith(ignoreGlob),
    ),
    includesPath: (path: string) => exclusion(path) === null,
    explicitlySelected: matcher.matches,
    suitePaths: matcher.suitePaths,
  };
}

/** Apply the same pytest selection to the saved arguments, independent of Makefile targets. */
export function savedPytestSelection(
  command: PresetCommand,
  tracked: ReadonlySet<string>,
  read: PresetProject['read'],
) {
  const words = [command.tool, ...(command.args ?? [])];
  const start = argStart(words);
  if (start === -1) return null;
  const cwd = command.cwd ?? '.';
  const config = parsePytestConfig(tracked, read, cwd);
  const extra = inspectAddopts(words.slice(start));
  const selection = compilePytestSelection({
    ...config,
    addoptsPaths: [...config.addoptsPaths, ...extra.addoptsPaths],
    ignorePaths: [...config.ignorePaths, ...extra.ignorePaths],
    addoptsFilters: [...config.addoptsFilters, ...extra.filters],
  });
  return (folder: string) =>
    isWithinAnyPrefix(folder, [cwd]) &&
    !selection.remainingFilters.length &&
    selection.includesPath(posix.relative(cwd, folder) || '.');
}

function negativeMarker(config: PytestConfig): string | undefined {
  const [filter] = config.addoptsFilters;
  return filter &&
    config.addoptsFilters.length === 1 &&
    /^-m "not [A-Za-z_][A-Za-z0-9_]*"$/u.test(filter)
    ? filter
    : undefined;
}

/** Use exactly the marker selection setup can name. Other selectors remain unsupported. */
export function pytestMarkerFilter(
  file: string,
  text: string,
  paths: readonly string[],
): string | undefined {
  const config = parsePytestConfig(new Set([file]), () => text);
  const filter = negativeMarker(config);
  if (!filter) return undefined;
  const selection = compilePytestSelection(config);
  return paths.some(
    (path) =>
      !ignoredPath.test(path) &&
      path.endsWith('.py') &&
      !['conftest.py', '__init__.py'].includes(posix.basename(path)) &&
      selection.matchesPythonFile(path) &&
      selection.includesPath(path),
  )
    ? filter
    : undefined;
}

export function pytestPathFilter(
  tracked: ReadonlySet<string>,
  read: PresetProject['read'],
  cwd: string,
): (file: string) => boolean {
  const selection = compilePytestSelection(parsePytestConfig(tracked, read, cwd));
  return (file) => {
    const path = posix.relative(cwd, file);
    if (!selection.includesPath(path)) return false;
    if (selection.matchesPythonFile(path)) return true;
    // The repository scan also offers support modules from test folders.
    return !isDefaultPythonFile(path) && !isUncollectedTestFile(path, read(file) ?? '');
  };
}

/** Only locked `[[package]]` entries count in poetry.lock / uv.lock, never transitive `[package.extras]`. */
function lockfileDeclaresPytest(text: string): boolean {
  let inPackage = false;
  for (const raw of text.split(/\r\n|\n|\r/u)) {
    const line = stripTomlComment(raw).trim();
    if (!line) continue;
    if (line.startsWith('[')) {
      inPackage = /^\[\[\s*package\s*\]\]$/u.test(line);
      continue;
    }
    if (!inPackage) continue;
    const nameMatch = /^name\s*=\s*(.+)$/u.exec(line);
    if (!nameMatch) continue;
    const pkgName = unquoteTomlString(nameMatch[1]!.trim()).toLowerCase();
    if (pkgName === 'pytest' || /^pytest[-_]/u.test(pkgName)) return true;
  }
  return false;
}

function needsMainCliSetup(text: string): boolean {
  const match = mainGuardPattern.exec(text);
  if (!match) return false;
  const guardIndent = match[0].length - match[0].trimStart().length;
  const body: string[] = [];
  for (const raw of text.slice(match.index + match[0].length).split(/\r\n|\n|\r/u)) {
    const clean = raw.replace(/#.*$/u, '');
    if (clean.trim().length === 0) continue;
    const indent = clean.length - clean.trimStart().length;
    if (indent <= guardIndent) break;
    body.push(clean);
  }
  return mainCliArgPattern.test(body.join('\n'));
}

const reqIncludeLine = /^(?:-r|--requirement(?:=|\s+))\s*(\S+)/u;

function inspectRequirementsPytest(
  startPath: string,
  tracked: ReadonlySet<string>,
  read: PresetProject['read'],
  visited: Set<string>,
): { readonly hasPytest: boolean; readonly hasUnresolvedInclude: boolean } {
  if (visited.has(startPath)) return { hasPytest: false, hasUnresolvedInclude: false };
  visited.add(startPath);
  const text = read(startPath);
  if (text === null) return { hasPytest: false, hasUnresolvedInclude: true };
  let hasUnresolvedInclude = false;
  const dir = posix.dirname(startPath);
  for (const line of text.split(/\r\n|\n|\r/u)) {
    const clean = stripTomlComment(line).trim();
    if (!clean) continue;
    const includeMatch = reqIncludeLine.exec(clean);
    if (includeMatch) {
      const target = includeMatch[1]!.replace(/^["']|["']$/gu, '');
      const joined = posix.normalize(dir === '.' ? target : posix.join(dir, target));
      if (!joined || joined === '..' || joined.startsWith('../') || !tracked.has(joined)) {
        hasUnresolvedInclude = true;
        continue;
      }
      const nested = inspectRequirementsPytest(joined, tracked, read, visited);
      if (nested.hasPytest) return { hasPytest: true, hasUnresolvedInclude: false };
      if (nested.hasUnresolvedInclude) hasUnresolvedInclude = true;
      continue;
    }
    if (pytestMentionPattern.test(clean)) return { hasPytest: true, hasUnresolvedInclude: false };
  }
  return { hasPytest: false, hasUnresolvedInclude };
}

function hasPytestDeclaration(paths: readonly string[], read: PresetProject['read']): boolean {
  const pathSet = new Set(paths);
  for (const path of paths) {
    if (pytestConfigFiles.has(path) || path.endsWith('/conftest.py')) return true;
    if (requirementsFile.test(path)) {
      if (inspectRequirementsPytest(path, pathSet, read, new Set()).hasPytest) return true;
      continue;
    }
    if (manifestFiles.has(path)) {
      const text = read(path);
      if (text === null || !pytestMentionPattern.test(text)) continue;
      if (path === 'poetry.lock' || path === 'uv.lock') {
        if (lockfileDeclaresPytest(text)) return true;
        continue;
      }
      const ini = path === 'tox.ini' || path === 'setup.cfg';
      for (const line of text.split(/\r\n|\n|\r/u)) {
        if (ini && line.trimStart().startsWith(';')) continue;
        if (pytestMentionPattern.test(stripTomlComment(line))) return true;
      }
    }
  }
  return false;
}

/** Count the refused suite with the same configured filenames and roots as a runnable one. */
export function refusedTestFiles({ paths, read }: PresetProject): number {
  const selection = compilePytestSelection(parsePytestConfig(new Set(paths), read));
  return paths.filter(
    (path) =>
      /\.py$/iu.test(path) &&
      !/(?:^|\/)(?:conftest|__init__)\.py$/u.test(path) &&
      !nonExampleIgnoredPath.test(path) &&
      (!ignoredPath.test(path) || selection.explicitlySelected(path)) &&
      selection.matchesPythonFile(path) &&
      selection.includesPath(path),
  ).length;
}

export function commands(project: PresetProject): PresetAnswer {
  return projectCommands(project, 'root');
}

function projectCommands(
  { paths, read, repository }: PresetProject,
  location: 'root' | 'nested',
): PresetAnswer {
  const ownPaths = paths.filter((path) => !ignoredPath.test(path));
  const tracked = new Set(ownPaths);
  const pyproject = tracked.has('pyproject.toml') ? read('pyproject.toml') : null;
  const managerResult = classifyManager(tracked, pyproject);
  if (managerResult.outcome === 'refused') return managerResult.message;
  const { manager } = managerResult;

  const config = parsePytestConfig(tracked, read);
  const selection = compilePytestSelection(config);
  const { matchesPythonFile } = selection;
  const notRun: NotRun[] = [];
  const seenNotRun = new Set<string>();
  const addNotRun = (entry: NotRun) => {
    const key = `${entry.folder}\0${entry.file}\0${entry.reason}`;
    if (seenNotRun.has(key)) return;
    seenNotRun.add(key);
    notRun.push(entry);
  };

  const folderHasPythonTests = (folder: string): boolean => {
    const prefix = `${folder}/`;
    for (const path of ownPaths) {
      if (!path.startsWith(prefix) || !/\.py$/iu.test(path)) continue;
      const base = posix.basename(path);
      if (base === 'conftest.py' || base === '__init__.py') continue;
      if (matchesPythonFile(path)) return true;
      const text = read(path);
      if (text !== null && definesPythonTest(text)) return true;
    }
    return false;
  };

  // V1.114 C3 & Rule 4: a nested lockfile or pytest configuration in a folder without Python test
  // files is not a test part and is ignored cleanly.
  const nestedLockFolders = new Map<string, readonly string[]>();
  const nestedPytestConfigs: { readonly folder: string; readonly file: string }[] = [];
  for (const path of ownPaths) {
    if (nestedLockFile.test(path)) {
      const folder = posix.dirname(path);
      const list = nestedLockFolders.get(folder) ?? [];
      nestedLockFolders.set(folder, [...list, path]);
    }
    if (
      nestedPytestIni.test(path) ||
      (nestedPyproject.test(path) && pytestIniOptionsPattern.test(read(path) ?? ''))
    ) {
      nestedPytestConfigs.push({ folder: posix.dirname(path), file: path });
    }
  }

  // Keep only outermost nested lockfile folders that actually hold Python tests.
  const nestedLockWithTests: { readonly folder: string; readonly files: readonly string[] }[] = [];
  for (const [folder, files] of [...nestedLockFolders.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (!folderHasPythonTests(folder)) continue;
    if (nestedLockWithTests.some((parent) => folder.startsWith(`${parent.folder}/`))) continue;
    nestedLockWithTests.push({ folder, files });
  }
  const nestedLockDirs = nestedLockWithTests.map((entry) => entry.folder);

  for (const { folder, file } of nestedPytestConfigs) {
    if (isWithinAnyPrefix(folder, nestedLockDirs)) continue;
    if (!folderHasPythonTests(folder)) continue;
    addNotRun({
      folder,
      file,
      reason: 'has its own pytest configuration that a root pytest run does not load',
    });
  }

  const collectedTests: string[] = [];
  const outsidePytest = new Set<string>();
  let hasUnittestImport = false;
  let hasPytestImport = false;
  let hasUncollectedTests = false;

  const explicitExamplePaths = paths.filter(
    (path) =>
      !nonExampleIgnoredPath.test(path) &&
      examplePyFile.test(path) &&
      selection.explicitlySelected(path),
  );
  const candidatePyPaths = [...ownPaths, ...explicitExamplePaths].filter(
    (path) => /\.py$/iu.test(path) && !isWithinAnyPrefix(path, nestedLockDirs),
  );

  for (const path of candidatePyPaths) {
    const base = posix.basename(path);
    if (base === 'conftest.py' || base === '__init__.py') continue;
    const isPatternMatch = matchesPythonFile(path);
    const text = read(path);
    if (isPatternMatch) {
      const reason = selection.exclusion(path);
      if (reason !== null && config.file !== null) {
        if (pythonHelperStem.test(base) && (text === null || !pythonTestDef.test(text))) {
          continue;
        }
        addNotRun({ folder: posix.dirname(path), file: config.file, reason });
        continue;
      }
      collectedTests.push(path);
      if (text !== null) {
        if (pytestImportPattern.test(text)) hasPytestImport = true;
        if (unittestImportPattern.test(text) || definesTestCaseSubclass.test(text))
          hasUnittestImport = true;
      }
      continue;
    }

    if (text !== null && isUncollectedTestFile(path, text)) {
      hasUncollectedTests = true;
      if (definesTestCaseSubclass.test(text) || unittestImportPattern.test(text))
        outsidePytest.add(path);
      addNotRun({
        folder: posix.dirname(path),
        file: path,
        reason: 'defines Python tests outside pytest collection patterns',
      });
    }
  }

  if (collectedTests.length > 0 && selection.remainingFilters.length > 0 && config.file !== null) {
    addNotRun({
      folder: '.',
      file: config.file,
      reason: `filters tests through addopts (${selection.remainingFilters.join(', ')})`,
    });
  }

  // A Python part whose only tests lie under examples/ must be named rather than vanish silently.
  if (collectedTests.length === 0) {
    const seenExampleFolders = new Set<string>();
    for (const path of paths) {
      if (nonExampleIgnoredPath.test(path) || !examplePyFile.test(path)) continue;
      const base = posix.basename(path);
      if (base === 'conftest.py' || base === '__init__.py') continue;
      const text = read(path);
      if (matchesPythonFile(path) || (text !== null && definesPythonTest(text))) {
        const folder = posix.dirname(path);
        if (seenExampleFolders.has(folder)) continue;
        seenExampleFolders.add(folder);
        addNotRun({
          folder,
          file: path,
          reason: 'lies under examples/, which Temrax skips by default',
        });
      }
    }
  }

  const localPaths = ownPaths.filter((path) => !isWithinAnyPrefix(path, nestedLockDirs));
  const pytestDeclared = hasPytestDeclaration(localPaths, read);
  const hasTests = collectedTests.length > 0;
  const lockedUnittest =
    (manager === 'uv' || manager === 'poetry') &&
    !pytestDeclared &&
    !hasPytestImport &&
    (hasUnittestImport || outsidePytest.size > 0);
  const calls = lockedUnittest
    ? unittestCalls({ paths, read, ...(repository ? { repository } : {}) }, tracked)
    : [];
  const hasRunnerCandidate = hasTests || calls.length > 0;
  if (hasRunnerCandidate) {
    for (const { folder, files } of nestedLockWithTests) {
      addNotRun({
        folder,
        file: files[0]!,
        reason: 'has its own Python lockfile that the root command does not run',
      });
    }
  }
  const usesCustomPythonFiles = collectedTests.some((path) => !isDefaultPythonFile(path));
  const hasCondaEnv =
    manager === 'pip' &&
    ['environment.yml', 'environment.yaml'].some((file) => {
      if (!tracked.has(file)) return false;
      const text = read(file);
      return text !== null && isCondaPythonEnv(text);
    });
  const hasNonCondaMarker = markers.some(
    (marker) =>
      marker !== 'environment.yml' && marker !== 'environment.yaml' && tracked.has(marker),
  );
  if (!hasNonCondaMarker && !hasCondaEnv) {
    return { commands: [], environment: [], keepAdapter: false, testFiles: 0 };
  }
  const hasManagePy = localPaths.some(
    (path) => path === 'manage.py' || path.endsWith('/manage.py'),
  );
  const unittestOnly =
    manager !== 'hatch' && hasTests && hasUnittestImport && !hasPytestImport && !pytestDeclared;
  const baseNotes: string[] = unittestOnly ? [UNITTEST_NOTE] : [];

  // Preserve every project main sets up today (e.g. pdm.lock beside pyproject.toml, or Pipfile
  // beside pytest.ini). Refuse an unsupported manager only when no standard Python marker exists.
  const hasMainPythonMarker = mainPythonMarkers.some((marker) => tracked.has(marker));
  const unsupportedManager = unsupportedManagerFiles.find(([file]) => tracked.has(file));
  if (unsupportedManager !== undefined && !hasMainPythonMarker) {
    if (!hasTests && nestedLockWithTests.length === 0 && notRun.length === 0)
      return { commands: [], environment: [], keepAdapter: false };
    const [file, label] = unsupportedManager;
    return `Temrax has no preset for ${label} (${file}) yet. Name its test command with --test-command and --test-reports.`;
  }

  // N5: never emit a pytest command (or false "no test" advice) for a Django manage.py project or
  // locked uv/Poetry environment where pytest is not declared or imported anywhere.
  if ((hasTests || hasUncollectedTests) && !pytestDeclared && !hasPytestImport) {
    if (hasManagePy) {
      const prefix =
        manager === 'uv'
          ? 'uv run --offline --no-sync python'
          : manager === 'poetry'
            ? 'poetry run python'
            : manager === 'hatch'
              ? 'hatch run python'
              : 'python';
      const example = pytestInitLine(manager, repository?.folder);
      if (location === 'nested')
        return example !== null
          ? `Found Django manage.py without pytest declared, so specify a JUnit runner with --test-command and --test-reports, for example \`${example}\` (after adding pytest-django).`
          : 'Found Django manage.py without pytest declared, so specify a JUnit runner with --test-command and --test-reports.';
      return `Found Django manage.py without pytest declared. Standard "${prefix} manage.py test" writes no structured test report by itself; add pytest-django (with DJANGO_SETTINGS_MODULE in pytest.ini or pyproject.toml) and run "temrax init" again, or configure a JUnit XML runner with --test-command and --test-reports${example !== null ? `, for example \`${example}\`` : ''}.`;
    }
    // Keep the existing nested lock-only preset for plain pytest functions without a manifest.
    const plainFunctions =
      location === 'nested' &&
      !hasMainPythonMarker &&
      !lockedUnittest &&
      collectedTests.every((path) => definesTestFunction.test(read(path) ?? ''));
    if (hasRunnerCandidate && !plainFunctions && (manager === 'uv' || manager === 'poetry')) {
      // Only the project's unittest call decides which modules it loads.
      const modules = [...collectedTests, ...outsidePytest];
      const moved = calls.find((call) => call.changedDirectory);
      if (moved)
        return `${moved.source} changes the unittest working directory, so specify the runner with --test-command and --test-reports.`;
      const call = chosenCall(calls, modules);
      if (call !== null && typeof call !== 'string') {
        const left = notRun.filter((entry) => !outsidePytest.has(entry.file));
        left.push(...notLoaded(call, modules));
        const run = ['python', '-B', UNITTEST_SCRIPT, '{reports}/unittest.xml', ...call.args!];
        const worktreeNote = manager === 'uv' ? UV_WORKTREE_NOTE : POETRY_WORKTREE_NOTE;
        return {
          commands: [
            {
              name: 'unittest',
              tool: manager,
              args: ['run', ...(manager === 'uv' ? ['--offline', '--no-sync'] : []), ...run],
              format: 'junit-xml',
              reports: [{ files: '{reports}/unittest.xml' }],
            },
          ],
          environment: ENVIRONMENT[manager],
          keepAdapter: false,
          testFiles: modules.filter(call.loads).length,
          notes: [unittestNote(call.line, call.source, repository?.folder), worktreeNote],
          ...(left.length > 0 ? { notRun: left } : {}),
        };
      }
      const label = manager === 'uv' ? 'uv' : 'Poetry';
      const example = pytestInitLine(manager, repository?.folder);
      if (location === 'nested')
        return example !== null
          ? `Found ${label} without pytest declared or a clear unittest call, so specify the runner with --test-command and --test-reports, for example \`${example}\` (after adding pytest).`
          : `Found ${label} without pytest declared or a clear unittest call, so specify the runner with --test-command and --test-reports.`;
      return `Found ${label} without pytest declared in the project manifests.${call === null ? '' : ` ${call}`} Add pytest to the project dependencies${example !== null ? ` (then run \`${example}\`)` : ''}, or name its test command with --test-command and --test-reports.`;
    }
    if (unittestOnly) {
      const cliMainTests = collectedTests.filter((path) => {
        const text = read(path);
        return text !== null && needsMainCliSetup(text);
      });
      if (cliMainTests.length > 0) {
        const names = cliMainTests.slice(0, 3).join(', ');
        const example = wrapperInitLine(repository?.folder);
        return example !== null
          ? `Found unittest tests (${names}) that parse command-line arguments in __main__ without pytest declared, so bare pytest cannot run them. Commit a wrapper script (such as test.sh) that runs the suite with its required arguments and writes JUnit XML into "$1/junit.xml", then run \`${example}\`, or name the test command with --test-command and --test-reports.`
          : `Found unittest tests (${names}) that parse command-line arguments in __main__ without pytest declared, so bare pytest cannot run them. Name the test command with --test-command and --test-reports.`;
      }
      const localPathSet = new Set(localPaths);
      const testReqFile = localPaths
        .filter((path) => {
          if (path.includes('/') || !devOrTestRequirementsFile.test(path)) return false;
          const text = read(path);
          if (
            text === null ||
            !text.split(/\r?\n/u).some((line) => stripTomlComment(line).trim().length > 0)
          ) {
            return false;
          }
          const inspected = inspectRequirementsPytest(path, localPathSet, read, new Set());
          return !inspected.hasPytest && !inspected.hasUnresolvedInclude;
        })
        .sort()[0];
      if (testReqFile !== undefined) {
        if (location === 'nested') {
          return `Found unittest tests beside ${testReqFile} without pytest declared, so bare pytest cannot run them. Name the test command with --test-command and --test-reports.`;
        }
        return `Found unittest tests beside ${testReqFile} without pytest declared, so bare pytest cannot run them. Add pytest to ${testReqFile}, or name the test command with --test-command and --test-reports.`;
      }
    }
  }

  // N5: check whether tox.ini supplies Django --ds settings that bare pytest does not know.
  const toxExtraArgs: string[] = [];
  if (hasTests && !config.hasDjangoSettings && tracked.has('tox.ini')) {
    const toxText = read('tox.ini');
    const toxRuns = toxText !== null ? parseToxPytestSettings(toxText) : [];
    if (toxRuns.length > 0) {
      const distinctByKey = new Map<string, ToxPytestRun>();
      for (const run of toxRuns) {
        if ([run.ds, ...run.ignores].some((value) => value && /\{[^{}]+\}/u.test(value))) {
          return 'tox.ini contains an unresolved substitution in a pytest option. Specify the pytest command with literal values for the intended tox environment.';
        }
        const key = `${run.ds ?? ''}\0${run.ignores.join('\0')}`;
        if (!distinctByKey.has(key)) distinctByKey.set(key, run);
      }
      const uniqueRuns = [...distinctByKey.values()];
      if (uniqueRuns.length === 1 && uniqueRuns[0]!.factor === null) {
        const only = uniqueRuns[0]!;
        if (only.ds !== null) toxExtraArgs.push(`--ds=${only.ds}`);
        for (const folder of only.ignores) {
          toxExtraArgs.push(`--ignore=${folder}`);
          addNotRun({
            folder,
            file: 'tox.ini',
            reason: 'excludes this folder through --ignore in tox.ini',
          });
        }
      } else {
        const describeRun = (run: ToxPytestRun) => {
          const parts = [
            ...(run.ds ? [`--ds=${run.ds}`] : []),
            ...run.ignores.map((dir) => `--ignore=${dir}`),
          ];
          return run.factor ? `${run.factor}: ${parts.join(' ')}` : parts.join(' ');
        };
        return `tox.ini configures pytest with Django settings (${uniqueRuns.map(describeRun).join('; ')}) that bare pytest does not load automatically. Name one command that runs them all with --test-command and --test-reports.`;
      }
    }
  }

  if (!hasTests && nestedLockWithTests.length > 0) {
    const nestedCommands: PresetCommand[] = [];
    const nestedEnv = new Set<string>();
    const nestedNotes = new Set<string>();
    const nestedRefusals: string[] = [];
    const counts = new Map<string, number>();
    let nestedTestFiles = 0;

    for (const { folder, files } of nestedLockWithTests) {
      const prefix = `${folder}/`;
      const answer = projectCommands(
        {
          paths: paths
            .filter((path) => path.startsWith(prefix))
            .map((path) => path.slice(prefix.length)),
          read: (path) => read(`${prefix}${path}`),
          repository: repository
            ? { ...repository, folder: posix.join(repository.folder, folder) }
            : { folder, paths, read },
        },
        'nested',
      );
      if (typeof answer === 'string') {
        nestedRefusals.push(`${folder}: ${answer}`);
        addNotRun({
          folder,
          file: files[0]!,
          reason: `could not be configured automatically: ${answer.replace(/\.$/u, '')}`,
        });
        continue;
      }
      for (const entry of answer.notRun ?? []) {
        addNotRun({
          folder: posix.join(folder, entry.folder),
          file: posix.join(folder, entry.file),
          reason: entry.reason,
        });
      }
      for (const { name: original, cwd, ...command } of answer.commands) {
        const name = original.replace(/-\d+$/u, '');
        const count = (counts.get(name) ?? 0) + 1;
        counts.set(name, count);
        nestedCommands.push({
          name: count === 1 ? name : `${name}-${count}`,
          cwd: posix.join(folder, cwd ?? '.'),
          ...command,
        });
      }
      for (const name of answer.environment) nestedEnv.add(name);
      for (const note of answer.notes ?? []) nestedNotes.add(note);
      nestedTestFiles += answer.testFiles ?? 0;
    }
    if (nestedCommands.length === 0 && nestedRefusals.length > 0) {
      return nestedRefusals.join(' ');
    }
    return {
      commands: nestedCommands,
      environment: [...nestedEnv],
      keepAdapter: false,
      testFiles: nestedTestFiles,
      ...(nestedNotes.size > 0 ? { notes: [...nestedNotes] } : {}),
      ...(notRun.length > 0 ? { notRun } : {}),
    };
  }

  // V1.148: bare pytest is only right when nothing shows that the project keeps suites apart.
  let suiteExtraArgs: readonly string[] = [];
  let narrowedPaths: readonly string[] = [];
  let narrowedIgnores: readonly string[] = [];
  let effectiveTestFiles = collectedTests.length;
  if (hasTests) {
    const suiteSplit = inspectPythonSuiteSplit({
      paths,
      ownPaths,
      tracked,
      read,
      manager,
      collectedTests,
      testpaths: selection.suitePaths(collectedTests),
      addoptsPaths: config.addoptsPaths,
      includesPath: selection.includesPath,
      addoptsFilters: config.addoptsFilters,
      doctestGlobs: config.doctestGlobs,
      configFile: config.file,
      ...(repository ? { around: repository } : {}),
    });
    if (suiteSplit.kind === 'refuse') return suiteSplit.message;
    if (suiteSplit.kind === 'narrow') {
      suiteExtraArgs = suiteSplit.extraArgs;
      narrowedPaths = suiteSplit.narrowedPaths;
      narrowedIgnores = suiteSplit.narrowedIgnores;
      for (const entry of suiteSplit.notRun) addNotRun(entry);
      effectiveTestFiles = collectedTests.filter(
        (rel) =>
          (narrowedPaths.length === 0 || isWithinAnyPrefix(rel, narrowedPaths)) &&
          !isWithinAnyPrefix(rel, narrowedIgnores),
      ).length;
    }
  }

  // Prevent root pytest from walking into another environment.
  const nestedIgnoreArgs: string[] = [];
  for (const folder of nestedLockDirs) {
    const folderPrefix = `${folder}/`;
    const walkedByRoot =
      selection.includesPath(folder) ||
      ownPaths.some((path) => path.startsWith(folderPrefix) && selection.includesPath(path));
    if (walkedByRoot) nestedIgnoreArgs.push(`--ignore=${folder}`);
  }

  // Separate installable Python packages under example(s)/ are skipped from ownPaths,
  // but bare pytest still recurses into them unless testpaths/norecursedirs or --ignore stops it.
  if (hasTests) {
    const walkedByPytest = (path: string) =>
      !nonExampleIgnoredPath.test(path) &&
      /\.py$/iu.test(path) &&
      !/(?:^|\/)(?:conftest|__init__)\.py$/u.test(path) &&
      matchesPythonFile(path) &&
      selection.includesPath(path) &&
      !selection.explicitlySelected(path) &&
      (narrowedPaths.length === 0 || isWithinAnyPrefix(path, narrowedPaths)) &&
      !isWithinAnyPrefix(path, narrowedIgnores) &&
      !isWithinAnyPrefix(path, nestedLockDirs);

    const examplePackages = new Map<
      string,
      { readonly topDir: string; readonly manifest: string }
    >();
    for (const path of paths) {
      if (nonExampleIgnoredPath.test(path)) continue;
      const match = exampleSubpackageManifest.exec(path);
      if (!match) continue;
      if (path.endsWith('/pyproject.toml')) {
        const text = read(path);
        const clean =
          text === null
            ? ''
            : text
                .split(/\r?\n/u)
                .map((line) => stripTomlComment(line))
                .join('\n');
        if (!pythonPackageSection.test(clean)) continue;
      }
      const topDir = match[1]!;
      const folder = `${topDir}/${match[2]!}`;
      if (!examplePackages.has(folder)) examplePackages.set(folder, { topDir, manifest: path });
    }
    const outermostExamplePkgs: {
      readonly folder: string;
      readonly topDir: string;
      readonly manifest: string;
    }[] = [];
    for (const [folder, info] of [...examplePackages.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      if (outermostExamplePkgs.some((parent) => folder.startsWith(`${parent.folder}/`))) continue;
      const prefix = `${folder}/`;
      if (paths.some((path) => path.startsWith(prefix) && walkedByPytest(path))) {
        outermostExamplePkgs.push({ folder, ...info });
      }
    }
    const byTopDir = new Map<string, typeof outermostExamplePkgs>();
    for (const pkg of outermostExamplePkgs) {
      const list = byTopDir.get(pkg.topDir) ?? [];
      list.push(pkg);
      byTopDir.set(pkg.topDir, list);
    }
    for (const [topDir, pkgs] of [...byTopDir.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const pkgFolders = pkgs.map((pkg) => pkg.folder);
      const topPrefix = `${topDir}/`;
      const hasOtherWalkedTests = paths.some(
        (path) =>
          path.startsWith(topPrefix) &&
          walkedByPytest(path) &&
          !isWithinAnyPrefix(path, pkgFolders),
      );
      if (!hasOtherWalkedTests) {
        if (!nestedIgnoreArgs.includes(`--ignore=${topDir}`)) {
          nestedIgnoreArgs.push(`--ignore=${topDir}`);
        }
        addNotRun({
          folder: topDir,
          file: pkgs[0]!.manifest,
          reason: `contains separate Python packages under ${topDir}/ that the root pytest command does not run`,
        });
      } else {
        for (const pkg of pkgs) {
          if (!nestedIgnoreArgs.includes(`--ignore=${pkg.folder}`)) {
            nestedIgnoreArgs.push(`--ignore=${pkg.folder}`);
          }
          addNotRun({
            folder: pkg.folder,
            file: pkg.manifest,
            reason: `is a separate Python package under ${topDir}/ that the root pytest command does not run`,
          });
        }
      }
    }
  }

  // Under pytest's default prepend import mode, two collected test files with the same
  // import module name (because their folders lack __init__.py) crash collection with
  // ImportPathMismatchError unless narrowed or run with --import-mode=importlib.
  if (hasTests && !config.importlibMode) {
    const ignoredFolders = nestedIgnoreArgs
      .filter((arg) => arg.startsWith('--ignore='))
      .map((arg) => arg.slice('--ignore='.length));
    const activeCollected = collectedTests.filter(
      (rel) =>
        (narrowedPaths.length === 0 || isWithinAnyPrefix(rel, narrowedPaths)) &&
        !isWithinAnyPrefix(rel, narrowedIgnores) &&
        !isWithinAnyPrefix(rel, ignoredFolders),
    );
    const duplicate = findDuplicatePytestModules(activeCollected, tracked);
    if (duplicate !== null) {
      const example = pytestExample(
        manager,
        ['--import-mode=importlib', ...suiteExtraArgs, ...toxExtraArgs, ...nestedIgnoreArgs],
        repository?.folder,
      );
      const shown = duplicate.files.slice(0, 3).join(', ');
      const extraCount =
        duplicate.files.length > 3 ? ` and ${duplicate.files.length - 3} more` : '';
      return `Pytest collects duplicate test module "${duplicate.moduleName}" without __init__.py (${shown}${extraCount}), which fails collection under default prepend import mode. Add __init__.py packages, narrow testpaths, or pass --import-mode=importlib: temrax init ${example}.`;
    }
  }

  const left = notRun.length > 0 ? { notRun } : {};
  if (!hasTests) {
    return {
      commands: [],
      environment: [],
      keepAdapter: manager === 'pip' && notRun.length === 0,
      testFiles: 0,
      ...left,
    };
  }

  if (manager === 'uv') {
    const notes = [...baseNotes, UV_WORKTREE_NOTE];
    return {
      commands: [
        {
          name: 'pytest',
          tool: 'uv',
          args: [
            'run',
            '--offline',
            '--no-sync',
            'python',
            '-B',
            '-m',
            'pytest',
            ...suiteExtraArgs,
            '-o',
            'cache_dir={reports}/pytest-cache',
            ...toxExtraArgs,
            ...nestedIgnoreArgs,
            '--junitxml={reports}/pytest.xml',
          ],
          format: 'junit-xml',
          reports: [{ files: '{reports}/pytest.xml' }],
        },
      ],
      environment: ENVIRONMENT.uv,
      keepAdapter: false,
      testFiles: effectiveTestFiles,
      notes,
      ...left,
    };
  }

  if (manager === 'poetry') {
    const notes = [...baseNotes, POETRY_WORKTREE_NOTE];
    return {
      commands: [
        {
          name: 'pytest',
          tool: 'poetry',
          args: [
            'run',
            'python',
            '-B',
            '-m',
            'pytest',
            ...suiteExtraArgs,
            '-o',
            'cache_dir={reports}/pytest-cache',
            ...toxExtraArgs,
            ...nestedIgnoreArgs,
            '--junitxml={reports}/pytest.xml',
          ],
          format: 'junit-xml',
          reports: [{ files: '{reports}/pytest.xml' }],
        },
      ],
      environment: ENVIRONMENT.poetry,
      keepAdapter: false,
      testFiles: effectiveTestFiles,
      notes,
      ...left,
    };
  }

  if (manager === 'hatch') {
    return {
      commands: [
        {
          name: 'pytest',
          tool: 'hatch',
          args: [
            ...HATCH_PYTEST_ARGS,
            ...suiteExtraArgs,
            '-o',
            'cache_dir={reports}/pytest-cache',
            ...toxExtraArgs,
            ...nestedIgnoreArgs,
            '--junitxml={reports}/pytest.xml',
          ],
          format: 'junit-xml',
          reports: [{ files: '{reports}/pytest.xml' }],
        },
      ],
      environment: ENVIRONMENT.hatch,
      keepAdapter: false,
      testFiles: effectiveTestFiles,
      notes: [HATCH_WORKTREE_NOTE],
      ...left,
    };
  }

  // The fixed listing accepts only test-file nodes and a single known marker selection.
  // Other selectors, module doctests and coverage output need pytest's own JUnit report.
  const supportedSelection =
    selection.remainingFilters.length === 0 ||
    (negativeMarker(config) !== undefined &&
      paths.filter((path) => isPytestConfig(path.toLowerCase())).length === 1);
  const keepAdapter =
    !hasCondaEnv &&
    !usesCustomPythonFiles &&
    !config.needsPytestReport &&
    supportedSelection &&
    nestedIgnoreArgs.length === 0 &&
    toxExtraArgs.length === 0 &&
    suiteExtraArgs.length === 0;
  const pipNotes = [
    ...baseNotes,
    ...(hasCondaEnv ? [CONDA_ENV_NOTE] : usesCustomPythonFiles ? [PYTHON_FILES_NOTE] : []),
  ];

  return {
    commands: [
      {
        name: 'python',
        tool: 'python',
        args: [
          '-B',
          '-m',
          'pytest',
          ...suiteExtraArgs,
          '-o',
          'cache_dir={reports}/pytest-cache',
          ...toxExtraArgs,
          ...nestedIgnoreArgs,
          '--junitxml={reports}/pytest.xml',
        ],
        format: 'junit-xml',
        reports: [{ files: '{reports}/pytest.xml' }],
      },
    ],
    environment: keepAdapter ? [] : ENVIRONMENT.pip,
    keepAdapter,
    testFiles: effectiveTestFiles,
    ...(pipNotes.length > 0 ? { notes: pipNotes } : {}),
    ...left,
  };
}
