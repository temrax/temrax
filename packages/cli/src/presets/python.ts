// Python (`docs/technologies/python.md`): uv and Poetry projects via project test commands, and
// plain pip/venv pytest projects via the standard Python stack adapter (`keepAdapter: true`).
// Standard-library `unittest` writes no report by itself; `unittest.TestCase` suites run through
// pytest with a setup note. Tests that pytest would not collect are named under `notRun`, and
// setup stops only when competing managers block selection or nothing at all would run.
import { posix } from 'node:path';
import { inspectPythonSuiteSplit } from './python-suites.ts';
import type { NotRun, PresetAnswer, PresetCommand, PresetProject } from './types.ts';

export const title = 'Python';
export const markers = [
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
];

type PythonManager = 'pip' | 'uv' | 'poetry';

const ignoredPath =
  /(?:^|\/)(?:\.?venv|vendor|_vendored|third_party|fixtures|examples?|samples?|docs|testdata)\//u;
const nonExampleIgnoredPath =
  /(?:^|\/)(?:\.?venv|vendor|_vendored|third_party|fixtures|samples?|docs|testdata)\//u;
const examplePyFile = /(?:^|\/)examples?\/.*\.py$/u;

const DEFAULT_PYTHON_FILES: readonly string[] = ['test_*.py', '*_test.py'];
const inTestFolder = /(?:^|\/)tests?\//u;
const djangoTestsFile = /(?:^|\/)tests\.py$/u;
const testNamedPyFile = /(?:^|\/)test[^/]*\.py$/u;
const behaveFeatureFile = /(?:^|\/)features\/.*\.feature$/u;
const robotTestFile = /\.robot$/u;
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

const requirementsFile = /(?:^|\/)requirements(?:[-_.][^/]*)?\.txt$/u;
const pytestConfigFiles = new Set(['pytest.ini', '.pytest.ini', 'conftest.py']);
const manifestFiles = new Set([
  'pyproject.toml',
  'setup.cfg',
  'setup.py',
  'tox.ini',
  'uv.lock',
  'poetry.lock',
]);

const uvSectionPattern = /^\s*\[tool\.uv(?:\.|\])/mu;
const poetrySectionPattern = /^\s*\[tool\.poetry(?:\.|\])/mu;
const pytestMentionPattern = /(?:^|[^a-z0-9_-])pytest(?:[^a-z0-9_-]|$)/iu;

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

const HOW_MANUAL =
  'Keep one package manager, or name the test command with --test-command and --test-reports.';

interface PytestConfig {
  readonly file: string | null;
  readonly pythonFiles: readonly string[];
  readonly testpaths: readonly string[];
  readonly ignorePaths: readonly string[];
  readonly addoptsFilters: readonly string[];
  readonly doctestGlobs: readonly string[];
  readonly hasDjangoSettings: boolean;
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
  if (inTestFolder.test(path) || djangoTestsFile.test(path)) return definesPythonTest(text);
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
  return { outcome: 'found', manager: 'pip' };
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
  if (isToml) {
    if (trimmed.startsWith('['))
      return parseTomlStringArray(trimmed)
        .flatMap((entry) => entry.split(/\s+/u))
        .filter(Boolean);
    return unquoteTomlString(trimmed).split(/\s+/u).filter(Boolean);
  }
  return trimmed.split(/\s+/u).filter(Boolean);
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
  readonly ignorePaths: readonly string[];
  readonly filters: readonly string[];
  readonly doctestGlobs: readonly string[];
} {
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
    }
  }
  return { ignorePaths, filters, doctestGlobs };
}

function parsePytestConfig(
  tracked: ReadonlySet<string>,
  read: PresetProject['read'],
): PytestConfig {
  const candidates: readonly {
    readonly file: string;
    readonly isToml: boolean;
    readonly sections: readonly string[];
  }[] = [
    { file: 'pytest.ini', isToml: false, sections: ['pytest'] },
    { file: '.pytest.ini', isToml: false, sections: ['pytest'] },
    { file: 'pyproject.toml', isToml: true, sections: ['tool.pytest.ini_options', 'tool.pytest'] },
    { file: 'tox.ini', isToml: false, sections: ['pytest'] },
    { file: 'setup.cfg', isToml: false, sections: ['tool:pytest'] },
  ];

  for (const { file, isToml, sections } of candidates) {
    if (!tracked.has(file)) continue;
    const text = read(file);
    if (text === null) continue;
    const map = isToml ? extractTomlSection(text, sections) : extractIniSection(text, sections);
    if (map === null) continue;
    const customFiles = parseListOption(map.get('python_files'), isToml);
    const testpaths = parseListOption(map.get('testpaths'), isToml).map(normalizeRelativeFolder);
    const addoptsArgs = parseAddoptsOption(map.get('addopts'), isToml);
    const { ignorePaths, filters, doctestGlobs } = inspectAddopts(addoptsArgs);
    const hasDjangoSettings =
      map.has('django_settings_module') ||
      addoptsArgs.some((arg) => arg === '--ds' || arg.startsWith('--ds='));
    return {
      file,
      pythonFiles: customFiles.length > 0 ? customFiles : DEFAULT_PYTHON_FILES,
      testpaths,
      ignorePaths,
      addoptsFilters: filters,
      doctestGlobs,
      hasDjangoSettings,
    };
  }

  return {
    file: null,
    pythonFiles: DEFAULT_PYTHON_FILES,
    testpaths: [],
    ignorePaths: [],
    addoptsFilters: [],
    doctestGlobs: [],
    hasDjangoSettings: false,
  };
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
    const regex = globToRegExp(normalized);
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
} {
  let indeterminate = false;
  const matchers: ((path: string) => boolean)[] = [];
  for (const entry of entries) {
    if (entry === '.') {
      matchers.push(() => true);
      continue;
    }
    if (!globMetachar.test(entry)) {
      matchers.push((path) => path === entry || path.startsWith(entry + '/'));
      continue;
    }
    const regex = tryGlobToRegExp(entry);
    if (regex === null) {
      indeterminate = true;
      continue;
    }
    matchers.push((path) => {
      if (regex.test(path)) return true;
      const parts = path.split('/');
      for (let i = 1; i < parts.length; i += 1) {
        if (regex.test(parts.slice(0, i).join('/'))) return true;
      }
      return false;
    });
  }
  return {
    indeterminate,
    matches: (path: string) => matchers.some((match) => match(path)),
  };
}

function hasPytestDeclaration(paths: readonly string[], read: PresetProject['read']): boolean {
  for (const path of paths) {
    if (pytestConfigFiles.has(path) || path.endsWith('/conftest.py')) return true;
    if (manifestFiles.has(path) || requirementsFile.test(path)) {
      const text = read(path);
      if (text !== null && pytestMentionPattern.test(text)) return true;
    }
  }
  return false;
}

export function commands({ paths, read }: PresetProject): PresetAnswer {
  const ownPaths = paths.filter((path) => !ignoredPath.test(path));
  const tracked = new Set(ownPaths);
  const pyproject = tracked.has('pyproject.toml') ? read('pyproject.toml') : null;
  const managerResult = classifyManager(tracked, pyproject);
  if (managerResult.outcome === 'refused') return managerResult.message;
  const { manager } = managerResult;

  const config = parsePytestConfig(tracked, read);
  const matchesPythonFile = compilePythonFileMatcher(config.pythonFiles);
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
      if (!path.startsWith(prefix) || !path.endsWith('.py')) continue;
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
    if (behaveFeatureFile.test(path)) {
      addNotRun({
        folder: posix.dirname(path),
        file: path,
        reason: 'has Behave features that pytest does not run',
      });
    }
    if (robotTestFile.test(path)) {
      addNotRun({
        folder: posix.dirname(path),
        file: path,
        reason: 'has Robot Framework tests that pytest does not run',
      });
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
  const excludedByTestpaths = new Set<string>();
  const excludedByIgnore = new Set<string>();
  let hasUnittestImport = false;
  let hasPytestImport = false;

  const testpathMatcher = compileTestpathMatcher(config.testpaths);
  const explicitExamplePaths =
    config.testpaths.length > 0
      ? paths.filter(
          (path) =>
            !nonExampleIgnoredPath.test(path) &&
            examplePyFile.test(path) &&
            testpathMatcher.matches(path),
        )
      : [];
  const candidatePyPaths = [...ownPaths, ...explicitExamplePaths].filter(
    (path) => path.endsWith('.py') && !isWithinAnyPrefix(path, nestedLockDirs),
  );

  for (const path of candidatePyPaths) {
    const base = posix.basename(path);
    if (base === 'conftest.py' || base === '__init__.py') continue;
    const isPatternMatch = matchesPythonFile(path);
    const text = read(path);
    if (isPatternMatch) {
      if (config.ignorePaths.length > 0 && isWithinAnyPrefix(path, config.ignorePaths)) {
        const folder = posix.dirname(path);
        if (!excludedByIgnore.has(folder)) {
          excludedByIgnore.add(folder);
          addNotRun({
            folder,
            file: config.file ?? 'pyproject.toml',
            reason: 'excludes this folder through --ignore in addopts',
          });
        }
        continue;
      }
      if (
        config.testpaths.length > 0 &&
        !testpathMatcher.indeterminate &&
        !testpathMatcher.matches(path)
      ) {
        const folder = posix.dirname(path);
        if (!excludedByTestpaths.has(folder)) {
          excludedByTestpaths.add(folder);
          addNotRun({
            folder,
            file: config.file ?? 'pyproject.toml',
            reason: 'sets testpaths, which leaves out these tests',
          });
        }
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
      addNotRun({
        folder: posix.dirname(path),
        file: path,
        reason: 'defines Python tests outside pytest collection patterns',
      });
    }
  }

  if (collectedTests.length > 0 && config.addoptsFilters.length > 0 && config.file !== null) {
    addNotRun({
      folder: '.',
      file: config.file,
      reason: `filters tests through addopts (${config.addoptsFilters.join(', ')})`,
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

  const hasTests = collectedTests.length > 0;
  const pytestDeclared = hasPytestDeclaration(ownPaths, read);
  const hasManagePy = ownPaths.some((path) => path === 'manage.py' || path.endsWith('/manage.py'));
  const unittestOnly = hasTests && hasUnittestImport && !hasPytestImport && !pytestDeclared;
  const notes = unittestOnly ? [UNITTEST_NOTE] : undefined;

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

  // N5: never emit a pytest command for a Django manage.py project or locked uv/Poetry environment
  // where pytest is not declared or imported anywhere.
  if (hasTests && !pytestDeclared && !hasPytestImport) {
    if (hasManagePy) {
      const prefix =
        manager === 'uv'
          ? 'uv run --offline --no-sync python'
          : manager === 'poetry'
            ? 'poetry run python'
            : 'python';
      return `Found Django manage.py without pytest declared. Standard "${prefix} manage.py test" writes no structured test report by itself; add pytest-django or a JUnit XML runner and configure --test-command and --test-reports.`;
    }
    if (manager === 'uv' || manager === 'poetry') {
      const label = manager === 'uv' ? 'uv' : 'Poetry';
      return `Found ${label} without pytest declared in the project manifests. Add pytest to the project dependencies, or name its test command with --test-command and --test-reports.`;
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
        const first = uniqueRuns[0]!;
        const prefix =
          manager === 'uv'
            ? 'uv run --offline --no-sync python -B -m pytest'
            : manager === 'poetry'
              ? 'poetry run python -B -m pytest'
              : 'python -m pytest';
        const firstFlags = [
          ...(first.ds ? [`--ds=${first.ds}`] : []),
          ...first.ignores.map((dir) => `--ignore=${dir}`),
        ].join(' ');
        return `tox.ini configures pytest with Django settings (${uniqueRuns.map(describeRun).join('; ')}) that bare pytest does not load automatically. Name the command that counts, for example --test-command "${prefix} ${firstFlags} -o cache_dir={reports}/pytest-cache --junitxml={reports}/pytest.xml" --test-reports "{reports}/pytest.xml".`;
      }
    }
  }

  // When the root has no tests of its own, configure each clean nested lockfile project directly
  // in its own folder instead of refusing with "no test".
  if (!hasTests && nestedLockWithTests.length > 0) {
    const nestedCommands: PresetCommand[] = [];
    const nestedEnv = new Set<string>();
    const nestedRefusals: string[] = [];
    let nestedTestFiles = 0;

    for (const { folder, files } of nestedLockWithTests) {
      const hasUv = files.some((file) => posix.basename(file) === 'uv.lock');
      const hasPoetry = files.some((file) => posix.basename(file) === 'poetry.lock');
      if (hasUv && hasPoetry) {
        addNotRun({
          folder,
          file: files[0]!,
          reason: 'has competing Python lockfiles (uv.lock and poetry.lock)',
        });
        continue;
      }
      const nestedManager: 'uv' | 'poetry' = hasUv ? 'uv' : 'poetry';
      const prefix = `${folder}/`;
      const relAllPaths = paths
        .filter((path) => path.startsWith(prefix))
        .map((path) => path.slice(prefix.length));
      const relOwnPaths = ownPaths
        .filter((path) => path.startsWith(prefix))
        .map((path) => path.slice(prefix.length));
      const relTracked = new Set(relOwnPaths);
      const subRead: PresetProject['read'] = (rel) => read(`${prefix}${rel}`);
      const subConfig = parsePytestConfig(relTracked, subRead);
      const subMatchesFile = compilePythonFileMatcher(subConfig.pythonFiles);
      const subTestpaths = compileTestpathMatcher(subConfig.testpaths);
      const explicitSubExamples =
        subConfig.testpaths.length > 0
          ? relAllPaths.filter(
              (rel) =>
                !nonExampleIgnoredPath.test(rel) &&
                examplePyFile.test(rel) &&
                subTestpaths.matches(rel),
            )
          : [];
      const subCollected: string[] = [];
      for (const rel of new Set([...relOwnPaths, ...explicitSubExamples])) {
        if (!rel.endsWith('.py')) continue;
        const base = posix.basename(rel);
        if (base === 'conftest.py' || base === '__init__.py') continue;
        if (!subMatchesFile(rel)) continue;
        if (subConfig.ignorePaths.length > 0 && isWithinAnyPrefix(rel, subConfig.ignorePaths))
          continue;
        if (
          subConfig.testpaths.length > 0 &&
          !subTestpaths.indeterminate &&
          !subTestpaths.matches(rel)
        )
          continue;
        subCollected.push(rel);
      }

      const subSplit = inspectPythonSuiteSplit({
        paths: relAllPaths,
        ownPaths: relOwnPaths,
        tracked: relTracked,
        read: subRead,
        manager: nestedManager,
        collectedTests: subCollected,
        testpaths: subConfig.testpaths,
        addoptsFilters: subConfig.addoptsFilters,
        doctestGlobs: subConfig.doctestGlobs,
        configFile: subConfig.file,
      });

      if (subSplit.kind === 'refuse') {
        nestedRefusals.push(`${folder}: ${subSplit.message}`);
        addNotRun({
          folder,
          file: files[0]!,
          reason: `could not be configured automatically: ${subSplit.message.replace(/\.$/u, '')}`,
        });
        continue;
      }

      let subExtraArgs: readonly string[] = [];
      let subCount = subCollected.length;
      if (subSplit.kind === 'narrow') {
        subExtraArgs = subSplit.extraArgs;
        for (const entry of subSplit.notRun) {
          addNotRun({
            folder: posix.join(folder, entry.folder),
            file: posix.join(folder, entry.file),
            reason: entry.reason,
          });
        }
        subCount = subCollected.filter(
          (rel) =>
            (subSplit.narrowedPaths.length === 0 ||
              isWithinAnyPrefix(rel, subSplit.narrowedPaths)) &&
            !isWithinAnyPrefix(rel, subSplit.narrowedIgnores),
        ).length;
      }
      nestedTestFiles += subCount;

      const baseName =
        nestedCommands.length === 0 ? 'pytest' : `pytest-${nestedCommands.length + 1}`;
      if (nestedManager === 'uv') {
        nestedCommands.push({
          name: baseName,
          cwd: folder,
          tool: 'uv',
          args: [
            'run',
            '--offline',
            '--no-sync',
            'python',
            '-B',
            '-m',
            'pytest',
            ...subExtraArgs,
            '-o',
            'cache_dir={reports}/pytest-cache',
            '--junitxml={reports}/pytest.xml',
          ],
          format: 'junit-xml',
          reports: [{ files: '{reports}/pytest.xml' }],
        });
        for (const name of ['UV_PROJECT_ENVIRONMENT', 'UV_PYTHON_INSTALL_DIR', 'APPDATA'])
          nestedEnv.add(name);
      } else {
        nestedCommands.push({
          name: baseName,
          cwd: folder,
          tool: 'poetry',
          args: [
            'run',
            'python',
            '-B',
            '-m',
            'pytest',
            ...subExtraArgs,
            '-o',
            'cache_dir={reports}/pytest-cache',
            '--junitxml={reports}/pytest.xml',
          ],
          format: 'junit-xml',
          reports: [{ files: '{reports}/pytest.xml' }],
        });
        for (const name of [
          'POETRY_VIRTUALENVS_PATH',
          'POETRY_VIRTUALENVS_IN_PROJECT',
          'VIRTUAL_ENV',
          'APPDATA',
        ])
          nestedEnv.add(name);
      }
    }
    if (nestedCommands.length === 0 && nestedRefusals.length > 0) {
      return nestedRefusals.join(' ');
    }
    const leftNested = notRun.length > 0 ? { notRun } : {};
    return {
      commands: nestedCommands,
      environment: [...nestedEnv],
      keepAdapter: false,
      testFiles: nestedTestFiles,
      ...leftNested,
    };
  }

  // V1.148: bare pytest is only right when nothing shows that the project keeps suites apart.
  let suiteExtraArgs: readonly string[] = [];
  let effectiveTestFiles = collectedTests.length;
  if (hasTests) {
    const suiteSplit = inspectPythonSuiteSplit({
      paths,
      ownPaths,
      tracked,
      read,
      manager,
      collectedTests,
      testpaths: config.testpaths,
      addoptsFilters: config.addoptsFilters,
      doctestGlobs: config.doctestGlobs,
      configFile: config.file,
    });
    if (suiteSplit.kind === 'refuse') return suiteSplit.message;
    if (suiteSplit.kind === 'narrow') {
      suiteExtraArgs = suiteSplit.extraArgs;
      for (const entry of suiteSplit.notRun) addNotRun(entry);
      effectiveTestFiles = collectedTests.filter(
        (rel) =>
          (suiteSplit.narrowedPaths.length === 0 ||
            isWithinAnyPrefix(rel, suiteSplit.narrowedPaths)) &&
          !isWithinAnyPrefix(rel, suiteSplit.narrowedIgnores),
      ).length;
    }
  }

  // When the root has tests, name every nested lockfile project with tests under `notRun` and
  // prevent root pytest from walking into it inside the wrong environment.
  const nestedIgnoreArgs: string[] = [];
  for (const { folder, files } of nestedLockWithTests) {
    addNotRun({
      folder,
      file: files[0]!,
      reason: 'has its own Python lockfile that the root command does not run',
    });
    const folderPrefix = `${folder}/`;
    const walkedByRoot =
      (config.testpaths.length === 0 ||
        testpathMatcher.indeterminate ||
        testpathMatcher.matches(folder) ||
        ownPaths.some((path) => path.startsWith(folderPrefix) && testpathMatcher.matches(path))) &&
      !isWithinAnyPrefix(folder, config.ignorePaths);
    if (walkedByRoot) nestedIgnoreArgs.push(`--ignore=${folder}`);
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

  if (manager === 'uv')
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
      environment: ['UV_PROJECT_ENVIRONMENT', 'UV_PYTHON_INSTALL_DIR', 'APPDATA'],
      keepAdapter: false,
      testFiles: effectiveTestFiles,
      ...(notes ? { notes } : {}),
      ...left,
    };

  if (manager === 'poetry')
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
      environment: [
        'POETRY_VIRTUALENVS_PATH',
        'POETRY_VIRTUALENVS_IN_PROJECT',
        'VIRTUAL_ENV',
        'APPDATA',
      ],
      keepAdapter: false,
      testFiles: effectiveTestFiles,
      ...(notes ? { notes } : {}),
      ...left,
    };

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
    environment: [],
    keepAdapter:
      nestedIgnoreArgs.length === 0 && toxExtraArgs.length === 0 && suiteExtraArgs.length === 0,
    testFiles: effectiveTestFiles,
    ...(notes ? { notes } : {}),
    ...left,
  };
}
