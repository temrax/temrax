// Python (`docs/technologies/python.md`): uv and Poetry projects via project test commands, and
// plain pip/venv pytest projects via the standard Python stack adapter (`keepAdapter: true`).
// Standard-library `unittest` writes no report by itself; `unittest.TestCase` suites run through
// pytest with a setup note. Any discovered Python test project, manager, or test file that this
// preset cannot start is refused with its path rather than passed over in silence.
import type { PresetAnswer, PresetProject } from './types.ts';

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
  /(?:^|\/)(?:\.?venv|vendor|third_party|fixtures|examples?|samples?|docs|testdata)\//u;
const pytestFile = /(?:^|\/)(?:test_[^/]*|[^/]*_test)\.py$/u;
const unittestFile = /(?:^|\/)test[^/]*\.py$/u;
const djangoTestsFile = /(?:^|\/)tests\.py$/u;
const testFolderPyFile = /(?:^|\/)tests?\/.*\.py$/u;
const behaveFeatureFile = /(?:^|\/)features\/.*\.feature$/u;
const robotTestFile = /\.robot$/u;
const nestedLockFile = /^.+\/(?:uv|poetry)\.lock$/u;
const nestedPytestIni = /^.+\/\.?pytest\.ini$/u;
const nestedPyproject = /^.+\/pyproject\.toml$/u;
const pytestIniOptionsPattern = /^\s*\[tool\.pytest(?:\.|\])/mu;
const unsupportedManagerFiles = [
  ['Pipfile.lock', 'Pipenv'],
  ['Pipfile', 'Pipenv'],
  ['pdm.lock', 'PDM'],
  ['pixi.lock', 'Pixi'],
  ['pixi.toml', 'Pixi'],
] as const;
const requirementsFile = /(?:^|\/)requirements(?:[-_.][^/]*)?\.txt$/u;
const pytestConfigFiles = new Set(['pytest.ini', '.pytest.ini', 'conftest.py']);
const manifestFiles = new Set(['pyproject.toml', 'setup.cfg', 'tox.ini', 'uv.lock', 'poetry.lock']);

const uvSectionPattern = /^\s*\[tool\.uv(?:\.|\])/mu;
const poetrySectionPattern = /^\s*\[tool\.poetry(?:\.|\])/mu;
const poetryBackendPattern = /^\s*build-backend\s*=\s*["']poetry\.core\.masonry\.api["']/mu;
const pytestMentionPattern = /(?:^|[^a-z0-9_-])pytest(?:[^a-z0-9_-]|$)/iu;
const customPythonFilesPattern = /^\s*python_files\s*=/mu;
const unittestImportPattern = /^\s*(?:import\s+unittest\b|from\s+unittest\b)/mu;
const pytestImportPattern = /^\s*(?:import\s+pytest\b|from\s+pytest\b)/mu;

const UNITTEST_NOTE =
  'The tests run with pytest, which has to be installed in the environment (standard library unittest writes no test report by itself).';

const HOW_MANUAL =
  'Keep one package manager, or name the test command with --test-command and --test-reports.';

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
  const hasPoetryConfig =
    pyproject !== null &&
    (poetrySectionPattern.test(pyproject) || poetryBackendPattern.test(pyproject));

  const isUv = hasUvLock || hasUvConfig;
  const isPoetry = hasPoetryLock || hasPoetryConfig;
  if (isUv && isPoetry)
    return {
      outcome: 'refused',
      message: `Competing Python package managers found (uv and Poetry). ${HOW_MANUAL}`,
    };

  if (isUv) return { outcome: 'found', manager: 'uv' };
  if (isPoetry) return { outcome: 'found', manager: 'poetry' };
  return { outcome: 'found', manager: 'pip' };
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

function hasCustomPythonFiles(paths: readonly string[], read: PresetProject['read']): boolean {
  for (const path of paths) {
    if (
      path !== 'pyproject.toml' &&
      path !== 'pytest.ini' &&
      path !== '.pytest.ini' &&
      path !== 'setup.cfg' &&
      path !== 'tox.ini'
    )
      continue;
    const text = read(path);
    if (text !== null && customPythonFilesPattern.test(text)) return true;
  }
  return false;
}

function inspectTests(
  ownPaths: readonly string[],
  read: PresetProject['read'],
): {
  readonly hasTests: boolean;
  readonly unittestOnly: boolean;
  readonly unstartableTest?: string;
} {
  const pytestCandidates = ownPaths.filter((path) => pytestFile.test(path));
  const extraUnittestCandidates = ownPaths.filter(
    (path) => unittestFile.test(path) && !pytestFile.test(path),
  );
  let hasUnittestImport = false;
  let hasPytestImport = false;
  let hasExtraUnittestFile = false;

  for (const path of pytestCandidates) {
    const text = read(path);
    if (text === null) continue;
    if (pytestImportPattern.test(text)) hasPytestImport = true;
    if (unittestImportPattern.test(text)) hasUnittestImport = true;
  }
  for (const path of extraUnittestCandidates) {
    const text = read(path);
    if (text === null) continue;
    if (pytestImportPattern.test(text)) {
      hasPytestImport = true;
      hasExtraUnittestFile = true;
    }
    if (unittestImportPattern.test(text)) {
      hasUnittestImport = true;
      hasExtraUnittestFile = true;
    }
  }

  let hasTests = pytestCandidates.length > 0 || hasExtraUnittestFile;
  const customConfigured = hasCustomPythonFiles(ownPaths, read);
  const djangoTests = ownPaths.find((path) => djangoTestsFile.test(path));
  if (djangoTests !== undefined) {
    if (customConfigured) {
      hasTests = true;
    } else {
      return { hasTests: false, unittestOnly: false, unstartableTest: djangoTests };
    }
  }
  for (const path of ownPaths) {
    if (!testFolderPyFile.test(path)) continue;
    if (
      pytestFile.test(path) ||
      unittestFile.test(path) ||
      path.endsWith('/conftest.py') ||
      path.endsWith('/__init__.py')
    )
      continue;
    const text = read(path);
    if (text === null) continue;
    const importsPytest = pytestImportPattern.test(text);
    const importsUnittest = unittestImportPattern.test(text);
    if (!importsPytest && !importsUnittest) continue;
    if (customConfigured) {
      hasTests = true;
      if (importsPytest) hasPytestImport = true;
      if (importsUnittest) hasUnittestImport = true;
    } else {
      return { hasTests: false, unittestOnly: false, unstartableTest: path };
    }
  }
  const unittestOnly =
    hasTests && hasUnittestImport && !hasPytestImport && !hasPytestDeclaration(ownPaths, read);
  return { hasTests, unittestOnly };
}

export function commands({ paths, read }: PresetProject): PresetAnswer {
  const ownPaths = paths.filter((path) => !ignoredPath.test(path));
  const tracked = new Set(ownPaths);
  const pyproject = tracked.has('pyproject.toml') ? read('pyproject.toml') : null;
  const managerResult = classifyManager(tracked, pyproject);
  if (managerResult.outcome === 'refused') return managerResult.message;
  const { manager } = managerResult;

  const nestedLock = ownPaths.find((path) => nestedLockFile.test(path));
  if (nestedLock !== undefined)
    return `Found a nested Python project with its own lockfile (${nestedLock}). Name each test command with --test-command, --test-folder and --test-reports.`;

  const nestedPytestConfig = ownPaths.find(
    (path) =>
      nestedPytestIni.test(path) ||
      (nestedPyproject.test(path) && pytestIniOptionsPattern.test(read(path) ?? '')),
  );
  if (nestedPytestConfig !== undefined)
    return `Found a nested pytest configuration (${nestedPytestConfig}) that a root pytest run does not load. Name each test command with --test-command, --test-folder and --test-reports.`;

  const behaveFeature = ownPaths.find((path) => behaveFeatureFile.test(path));
  if (behaveFeature !== undefined)
    return `Found Behave features (${behaveFeature}), which pytest does not run by itself. Name its test command with --test-command and --test-reports.`;

  const robotTest = ownPaths.find((path) => robotTestFile.test(path));
  if (robotTest !== undefined)
    return `Found Robot Framework tests (${robotTest}), which pytest does not run. Name its test command with --test-command and --test-reports.`;

  const { hasTests, unittestOnly, unstartableTest } = inspectTests(ownPaths, read);
  const notes = unittestOnly ? [UNITTEST_NOTE] : undefined;

  const unsupportedManager = unsupportedManagerFiles.find(([file]) => tracked.has(file));
  if (unsupportedManager !== undefined) {
    if (!hasTests && unstartableTest === undefined)
      return { commands: [], environment: [], keepAdapter: false };
    const [file, label] = unsupportedManager;
    return `Temrax has no preset for ${label} (${file}) yet. Name its test command with --test-command and --test-reports.`;
  }

  if (unstartableTest !== undefined)
    return `Found Python tests (${unstartableTest}) outside pytest's default test_*.py / *_test.py naming. Configure python_files in pyproject.toml or pytest.ini, or name the test command with --test-command and --test-reports.`;

  if (!hasTests) return { commands: [], environment: [], keepAdapter: manager === 'pip' };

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
            '-p',
            'no:cacheprovider',
            '--junitxml={reports}/pytest.xml',
          ],
          format: 'junit-xml',
          reports: [{ files: '{reports}/pytest.xml' }],
        },
      ],
      environment: ['UV_PROJECT_ENVIRONMENT', 'UV_PYTHON_INSTALL_DIR', 'APPDATA'],
      keepAdapter: false,
      ...(notes ? { notes } : {}),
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
            '-p',
            'no:cacheprovider',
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
      ...(notes ? { notes } : {}),
    };

  return {
    commands: [
      {
        name: 'python',
        tool: 'python',
        args: ['-m', 'pytest', '-p', 'no:cacheprovider', '--junitxml={reports}/pytest.xml'],
        format: 'junit-xml',
        reports: [{ files: '{reports}/pytest.xml' }],
      },
    ],
    environment: [],
    keepAdapter: true,
    ...(notes ? { notes } : {}),
  };
}
