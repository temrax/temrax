// The selector of the plan (scripts/ci/select.ts): one row per rule over an invented tree, written
// here by hand, and guards that hold its rows to the real repository: the tests it names exist,
// every path ci.yml runs is a row, and the Docker packages cover the provider's prerequisites and
// callers. The plan and the gate: ci-gate.test.ts; the workflow: ci-workflow.test.ts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { OBLIGATIONS, needsGitleaks, type Obligation } from '../ci/gate.ts';
import { COMPILER_TESTS } from '../ci/local-wsl.ts';
import {
  DOCKER_PACKAGES,
  DOCUMENT_CONTRACTS,
  JOB_INPUTS,
  PACKAGING_TESTS,
  REPOSITORY_READERS,
  isBroad,
  isRunnableTest,
  reachesRoot,
  referencesOf,
  select,
  type RepositoryTree,
} from '../ci/select.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
// Built at run time: every pull request changes the package table, and a test naming it would be
// one of its readers.
const TABLE = `${['docs', 'delivery', 'packages'].join('/')}.md`;
const SETTINGS = `${['.github', 'repository-settings'].join('/')}.json`;

// ---- The invented tree -----------------------------------------------------------------------

const FILES: Readonly<Record<string, string>> = {
  'README.md': '# Toy\n',
  LICENSE: 'Apache\n',
  'docs/notes.md': 'Prose only.\n',
  'docs/glossary.md': '# Glossary\n',
  'docs/architecture/adr/0001.md': '# ADR\n',
  'docs/requirements/core.md': '# Requirements\n',
  [TABLE]: '| ID |\n',
  'docs/delivery/table.md': '| stage |\n',
  [SETTINGS]: '{}\n',
  '.github/python/requirements.txt': 'pytest==1\n',
  '.github/workflows/ci.yml': 'jobs: {}\n',
  'package.json': '{}\n',
  'pnpm-lock.yaml': '',
  'tsconfig.json': '{}\n',
  'temrax.config.json': '{}\n',
  'test/glossary.test.mjs': "readFileSync(new URL('../docs/glossary.md', import.meta.url));\n",
  'test/architecture-register.test.mjs': "new URL('../docs/architecture/', import.meta.url);\n",
  'test/requirements-register.test.mjs': "new URL('../docs/requirements/', import.meta.url);\n",
  'test/packed-install.test.mjs': "for (const file of ['LICENSE', 'NOTICE']) pack(file);\n",
  'test/config-packed-install.test.mjs': "pack('config');\n",
  // A script test reading a delivery document from the root, and one that names `test/` patterns.
  'scripts/test/self-hosting.test.ts':
    "read('docs/delivery/table.md'); read('temrax.config.json');\n",
  'scripts/test/patterns.test.ts': "const patterns = ['test/*.test.mjs'];\n",
  'scripts/test/release.test.ts': "import { check } from '../release.ts';\n",
  'scripts/test/guard.test.ts': "import { guard } from '../guard.ts';\n",
  'scripts/release.ts': "readFileSync('CHANGELOG.md');\n",
  'scripts/guard.ts':
    "import { words } from './words.ts';\nreadFileSync('.claude/settings.json');\n",
  'scripts/words.ts': 'export const words = [];\n',
  'scripts/keeper-runtime.ts': 'install();\n',
  'scripts/test/keeper-runtime.test.ts': "import '../keeper-runtime.ts';\n",
  'scripts/windows-proof/run.ts': "import { table } from './table.ts';\n",
  'scripts/windows-proof/table.ts': "readFileSync('scripts/windows-proof/names.txt');\n",
  'scripts/windows-proof/names.txt': 'node.exe\n',
  'scripts/ci/plan.ts': "readFileSync('docs/notes.md');\n",
  'scripts/build-package.ts': "copy('LICENSE');\n",
  '.claude/settings.json': '{}\n',
  '.codex/hooks.json': '{}\n',
  '.agents/hooks.json': '{}\n',
  // A script test that names a settings file in parts.
  'scripts/test/hooks-config.test.ts': "read(path.join(ROOT, '.codex', 'hooks.json'));\n",
  // Tests that read the repository as a whole.
  'packages/router/test/own-view.test.ts': "spawnSync('git', ['ls-files']);\n",
  'test/support-modules.test.mjs': "walk(new URL('../', import.meta.url));\n",
  'test/workspace-inputs.test.mjs': "execFileSync('git', ['ls-files']);\n",
  'scripts/test/ci-select.test.ts': "execFileSync('git', ['ls-files']);\n",
  'CHANGELOG.md': '## 0.1.0\n',
  // A package test that imports a script: changed script code reaches Windows.
  'packages/router/test/launchers.test.ts': "import '../../../scripts/windows-proof/table.ts';\n",
  'packages/router/README.md': '# Router\n',
  'packages/router/test/readme-example.test.ts': "compile(readFileSync('../README.md'));\n",
  'packages/router/src/router.ts': 'export {};\n',
  'packages/resources/src/postgres-docker.ts': 'export {};\n',
  'packages/core/test/packed.test.ts': "new URL('../../../', import.meta.url); 'LICENSE';\n",
  // An invented project in a package test: the package table of a toy repository.
  'packages/cli/test/support/observed.ts': `export const REGISTRY = '${TABLE}';\n`,
  'packages/cli/test/observe.test.ts': "import { REGISTRY } from './support/observed.ts';\n",
  // A package test that reaches the root and reads a document from there.
  'packages/bench/test/directions.test.ts':
    "const root = new URL('../../../', import.meta.url);\nread(root, 'docs/architecture/README.md');\n",
  'docs/architecture/README.md': '# Register\n',
  // The cross-package edge of test support: the CLI's world imports the supervisor's support.
  'packages/supervisor/test/support/host-guard.ts': 'export const guard = 1;\n',
  'packages/cli/test/support/world.ts':
    "import { guard } from '../../../supervisor/test/support/host-guard.ts';\n",
  'packages/cli/test/world.test.ts': "import './support/world.ts';\n",
  'tools/new.ts': 'export {};\n',
};

const TOY: RepositoryTree = {
  files: Object.keys(FILES).sort(),
  read: (file) => {
    const text = FILES[file];
    if (text === undefined) throw new Error(`no file ${file}`);
    return text;
  },
};

const PREFLIGHT = ['static', 'secrets'];
const LINUX = [...PREFLIGHT, 'test-part'];
const PRODUCT = OBLIGATIONS.filter((name) => name !== 'resources-docker');
const ALL = 'whole suite';
const EVERY_FILE = ['packages/router/test/own-view.test.ts', 'test/workspace-inputs.test.mjs'];
const CODE_READERS = [
  ...EVERY_FILE,
  'scripts/test/ci-select.test.ts',
  'test/support-modules.test.mjs',
];
const data = (...tests: string[]) => [...new Set([...tests, ...EVERY_FILE])].sort();
const code = (...tests: string[]) => [...new Set([...tests, ...CODE_READERS])].sort();

interface Row {
  readonly rule: string;
  readonly changes: readonly string[] | undefined;
  readonly jobs: readonly Obligation[] | readonly string[];
  /** The Linux test files, or ALL for the whole suite; empty when test-part does not run. */
  readonly tests: readonly string[] | typeof ALL;
}

const ROWS: readonly Row[] = [
  // 1. Text only: no runtime matrix, no Windows; executable documents run their own test.
  { rule: '1 prose with no reader', changes: ['docs/notes.md'], jobs: LINUX, tests: data() },
  {
    rule: '1 architecture register',
    changes: ['docs/architecture/adr/0001.md'],
    jobs: LINUX,
    tests: data('test/architecture-register.test.mjs', 'test/requirements-register.test.mjs'),
  },
  {
    rule: '1 glossary',
    changes: ['docs/glossary.md'],
    jobs: LINUX,
    tests: data('test/glossary.test.mjs'),
  },
  {
    rule: '1 requirements register',
    changes: ['docs/requirements/core.md'],
    jobs: LINUX,
    tests: data('test/requirements-register.test.mjs'),
  },
  {
    rule: '1 the README example of the router, and its packaging',
    changes: ['packages/router/README.md'],
    jobs: LINUX,
    tests: data(
      'packages/core/test/packed.test.ts',
      'packages/router/test/readme-example.test.ts',
      'scripts/test/release.test.ts',
      'test/config-packed-install.test.mjs',
      'test/packed-install.test.mjs',
    ),
  },
  {
    rule: '1 a shipped licence: the packaging check',
    changes: ['LICENSE'],
    jobs: LINUX,
    tests: data(
      'packages/core/test/packed.test.ts',
      'scripts/test/release.test.ts',
      'test/config-packed-install.test.mjs',
      'test/packed-install.test.mjs',
    ),
  },
  {
    rule: '1 a root document read by a package test that reaches the root: Linux only',
    changes: ['docs/architecture/README.md'],
    jobs: LINUX,
    tests: data(
      'packages/bench/test/directions.test.ts',
      'test/architecture-register.test.mjs',
      'test/requirements-register.test.mjs',
    ),
  },
  // 2. Repository settings and delivery documents: the tests that read them, by search.
  {
    rule: '2 repository settings with no reader but the repository readers',
    changes: [SETTINGS],
    jobs: LINUX,
    tests: data(),
  },
  {
    rule: '2 the package table, named only by an invented project in a package test',
    changes: [TABLE],
    jobs: LINUX,
    tests: data(),
  },
  {
    rule: '2 a delivery document a script test reads from the root',
    changes: ['docs/delivery/table.md'],
    jobs: LINUX,
    tests: data('scripts/test/self-hosting.test.ts'),
  },
  {
    rule: '2 data read by a script: the script counts as changed code',
    changes: ['.claude/settings.json'],
    jobs: LINUX,
    tests: data('scripts/test/guard.test.ts'),
  },
  {
    rule: '2 the session hook selects the repository readers',
    changes: ['.agents/hooks.json'],
    jobs: LINUX,
    tests: data(),
  },
  {
    rule: '2 a settings file a test names in parts',
    changes: ['.codex/hooks.json'],
    jobs: LINUX,
    tests: data('scripts/test/hooks-config.test.ts'),
  },
  {
    rule: '2 a script imported by a script: followed to the tests of both',
    changes: ['scripts/words.ts'],
    jobs: LINUX,
    tests: code('scripts/test/guard.test.ts'),
  },
  {
    rule: '2 a changed root test runs itself and what names it exactly, not a test/ pattern',
    changes: ['test/glossary.test.mjs'],
    jobs: LINUX,
    tests: code('scripts/test/patterns.test.ts', 'test/glossary.test.mjs'),
  },
  // 3. Docker: the provider, its prerequisites and callers, not other packages.
  {
    rule: '3 the Docker provider',
    changes: ['packages/resources/src/postgres-docker.ts'],
    jobs: OBLIGATIONS,
    tests: ALL,
  },
  {
    rule: '3 another package',
    changes: ['packages/router/src/router.ts'],
    jobs: PRODUCT,
    tests: ALL,
  },
  // 4. Python: its pinned requirements alone run the Python integration.
  {
    rule: '4 the Python requirements',
    changes: ['.github/python/requirements.txt'],
    jobs: [...LINUX, 'synthetic-suite'],
    tests: data(),
  },
  // 5. Windows: shared runtime code and its test support; the job inputs of Windows.
  {
    rule: '5 cross-package test support (the CLI world imports the supervisor support)',
    changes: ['packages/supervisor/test/support/host-guard.ts'],
    jobs: OBLIGATIONS,
    tests: ALL,
  },
  {
    rule: '5 the keeper runtime installer of both Windows jobs',
    changes: ['scripts/keeper-runtime.ts'],
    jobs: [...LINUX, 'windows-test-part', 'windows-proof'],
    tests: code('scripts/test/keeper-runtime.test.ts'),
  },
  {
    rule: '5 a script the Windows proof runs',
    changes: ['scripts/windows-proof/run.ts'],
    jobs: [...LINUX, 'windows-proof'],
    tests: code(),
  },
  {
    rule: '5 data a Windows proof script reads, imported by a package test: the full set',
    changes: ['scripts/windows-proof/names.txt'],
    jobs: OBLIGATIONS,
    tests: ALL,
  },
  {
    rule: '5 script code a package test imports: the full set',
    changes: ['scripts/windows-proof/table.ts'],
    jobs: OBLIGATIONS,
    tests: ALL,
  },
  // 6. Broad inputs.
  ...[
    'package.json',
    'packages/router/package.json',
    'pnpm-lock.yaml',
    'tsconfig.json',
    'packages/router/tsconfig.build.json',
    '.github/workflows/ci.yml',
  ].map((file) => ({ rule: `6 ${file}`, changes: [file], jobs: OBLIGATIONS, tests: ALL }) as const),
  ...['scripts/ci/plan.ts', 'scripts/build-package.ts', '.githooks/pre-push'].map(
    (file) => ({ rule: `6 ${file}`, changes: [file], jobs: OBLIGATIONS, tests: ALL }) as const,
  ),
  // 7. Unknown, unreadable, empty.
  { rule: '7 an unknown path', changes: ['tools/new.ts'], jobs: OBLIGATIONS, tests: ALL },
  { rule: '7 an unknown root file', changes: ['.npmrc'], jobs: OBLIGATIONS, tests: ALL },
  { rule: '7 unreadable', changes: undefined, jobs: OBLIGATIONS, tests: ALL },
  { rule: '7 empty', changes: [], jobs: OBLIGATIONS, tests: ALL },
  // A union: the text change adds nothing to a package change.
  {
    rule: 'union of a document and a package',
    changes: ['docs/glossary.md', 'packages/router/src/router.ts'],
    jobs: PRODUCT,
    tests: ALL,
  },
];

test('rules: each changed path selects the expected jobs and tests', () => {
  for (const row of ROWS) {
    const selection = select(row.changes, TOY);
    const jobs = OBLIGATIONS.filter((name) => selection.jobs[name]);
    assert.deepEqual(
      jobs,
      OBLIGATIONS.filter((name) => row.jobs.includes(name)),
      row.rule,
    );
    const tests = selection.jobs['test-part'] ? (selection.linuxTests ?? ALL) : [];
    assert.deepEqual(tests, row.tests, row.rule);
    assert.ok(selection.reasons.length > 0, row.rule);
  }
});

test('rules: the Windows matrix follows installer inputs independently of its callers', () => {
  const keeper = 'scripts/keeper-runtime.ts';
  const caller = 'scripts/release.ts';
  const checker = 'scripts/release-workflows.ts';
  const comment = '// Called by scripts/release.ts\n';
  const dependency = "import './release.ts';";
  const settings = ['temrax.config.json', 'scripts/test/self-hosting.test.ts'];
  const matrix = (changes: string[], installer: string) => {
    const tree: RepositoryTree = {
      files: [...TOY.files, checker],
      read(file) {
        if (file === keeper) return installer;
        if (file === caller)
          return "import './keeper-runtime.ts'; import './release-workflows.ts';";
        if (file === checker) return 'const pattern = /\\bsecrets\\./;';
        return TOY.read(file);
      },
    };
    const selection = select(changes, tree);
    assert.equal(selection.jobs['windows-proof'], true);
    if (changes.includes(caller))
      assert.ok(selection.linuxTests?.includes('scripts/test/keeper-runtime.test.ts'));
    return selection.jobs['windows-test-part'];
  };

  assert.equal(matrix([caller], comment), false);
  assert.equal(matrix([caller], comment + dependency), true);
  assert.equal(matrix([caller], "log('//'); /* scripts/release.ts */"), false);
  assert.equal(matrix([caller], "log('//'); read('scripts/release.ts');"), true);
  assert.equal(matrix(settings, comment), false);
  assert.equal(matrix([...settings, keeper], comment), true);
  // Give the checker a real path to the installer to isolate the pattern from the comment.
  assert.equal(matrix(settings, dependency), false);
  assert.equal(matrix(settings, dependency + " read('./');"), true);
  assert.equal(matrix([checker], dependency), true);
  assert.equal(matrix([caller], comment + " read('scripts/release.ts');"), true);
  assert.equal(matrix([caller], comment + 'import {'), true);

  // A rename supplies both paths, even when the old input is absent from the new tree.
  const fixture = "read('scripts/old.json');";
  assert.equal(matrix(['scripts/new.json'], comment + fixture), false);
  assert.equal(matrix(['scripts/old.json', 'scripts/new.json'], comment + fixture), true);
  const pin = "import '../packages/supervisor/src/windows/runtime-pin.ts';";
  assert.equal(matrix(['packages/supervisor/src/windows/runtime-pin.ts'], pin), true);
  assert.equal(matrix(['packages/router/src/router.ts'], pin), true);
});

test('rules: unreadable trees and missing explicit tests select broadly', () => {
  const unreadable: RepositoryTree = {
    files: TOY.files,
    read: () => {
      throw new Error('EISDIR');
    },
  };
  assert.equal(select(['docs/notes.md'], unreadable).jobs['windows-test-part'], true);
  const withoutGlossaryTest: RepositoryTree = {
    files: TOY.files.filter((file) => file !== 'test/glossary.test.mjs'),
    read: TOY.read,
  };
  const selection = select(['docs/glossary.md'], withoutGlossaryTest);
  assert.equal(selection.jobs['test-part'], true);
  assert.equal(selection.linuxTests, null);
  assert.equal(selection.jobs['windows-test-part'], false);
  // A test the contract could not name (a space) selects the whole suite, not a red gate.
  const spaced: RepositoryTree = {
    files: [...TOY.files, 'test/odd name.test.mjs'],
    read: (file) => (file === 'test/odd name.test.mjs' ? "'../docs/notes.md'" : TOY.read(file)),
  };
  assert.equal(select(['docs/notes.md'], spaced).linuxTests, null);
  assert.equal(select(['docs/notes.md'], spaced).jobs['test-part'], true);
});

test('rules: referencesOf recognizes relative, root, package and folder references', () => {
  const names = (file: string, text: string) =>
    referencesOf(file, text).map((reference) => `${reference.path}${reference.folder ? '/' : ''}`);
  assert.deepEqual(names('test/a.test.mjs', "'../docs/glossary.md'"), [
    'docs/glossary.md/',
    'docs/glossary.md/',
  ]);
  assert.ok(names('test/a.test.mjs', "'../docs/architecture/'").includes('docs/architecture/'));
  // A package file without a way to the root names paths of its own package only.
  assert.deepEqual(names('packages/cli/test/x.ts', `'${TABLE}'`), [
    'packages/cli/docs/delivery/packages.md/',
  ]);
  // With the working folder or a relative word to the root, it names root paths too.
  assert.ok(names('packages/cli/test/x.ts', "process.cwd(); 'docs/x.md'").includes('docs/x.md/'));
  assert.ok(names('scripts/test/x.test.ts', "join(root, 'CHANGELOG.md')").includes('CHANGELOG.md'));
  // A relative word that leaves the tree names nothing there; its bare form still counts.
  assert.deepEqual(names('test/a.test.mjs', "'../../etc/passwd'"), ['etc/passwd/']);
});

// ---- Guards against the real repository ------------------------------------------------------

// Only the real-tree checks need Git. Share one index read and propagate failures to the tests.
let tracked: readonly string[] | undefined;
const REAL: RepositoryTree = {
  get files() {
    return (tracked ??= execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' })
      .split('\0')
      .filter(Boolean));
  },
  read: (file) => readFileSync(path.join(ROOT, file), 'utf8'),
};

test('guard: every selectable WSL test naming the compiler binary is accounted for', () => {
  // These tests construct tool layouts in fixtures. Resolving the real compiler
  // still requires an entry even if the same test also builds a fixture.
  const fixtures = new Set([
    'packages/cli/test/gate-queue-plan.test.ts',
    'packages/cli/test/stack-adapter.test.ts',
    'packages/stack-node/test/launchers-gegenprobe.test.ts',
    'packages/stack-node/test/launchers.test.ts',
    'packages/stack-node/test/stack.test.ts',
  ]);
  const binary = /\bbin[\\/]+tsc\b|['"`]bin['"`]\s*,\s*['"`]tsc['"`]/u;
  const resolves = /\bresolve\(\s*['"`]typescript\/|typescript\/unstable\//u;
  for (const file of REAL.files) {
    if (!isRunnableTest(file) || !/^(?:packages\/[^/]+|scripts)\/test\//u.test(file)) continue;
    const text = REAL.read(file);
    if (!resolves.test(text)) {
      if (!binary.test(text)) continue;
      if (fixtures.delete(file)) continue;
    }
    assert.ok(COMPILER_TESTS.has(file), `${file} needs an entry in COMPILER_TESTS`);
  }
  assert.deepEqual([...fixtures], [], 'remove stale fixture exceptions');
});

test('guard: every test the rows name exists and runs in the suite', () => {
  for (const file of [...DOCUMENT_CONTRACTS.flatMap((row) => row.tests), ...PACKAGING_TESTS]) {
    assert.ok(REAL.files.includes(file), file);
    assert.ok(isRunnableTest(file), file);
  }
});

test('guard: every repository path ci.yml runs is broad, a package path, a test or a job input', () => {
  // Comment lines name paths without running them.
  const text = readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8')
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
  const named = new Set(
    referencesOf('.github/workflows/ci.yml', text)
      .map((reference) => reference.path)
      .filter((name) => REAL.files.some((file) => file === name || file.startsWith(`${name}/`))),
  );
  assert.ok(named.has('scripts/keeper-runtime.ts'), 'the guard reads ci.yml');
  for (const name of named) {
    const covered =
      isBroad(name) ||
      name === 'packages' ||
      name.startsWith('packages/') ||
      isRunnableTest(name) ||
      // A test pattern's folder: the files below it are tests and their support.
      (REAL.files.some((file) => file.startsWith(`${name}/`)) &&
        REAL.files
          .filter((file) => file.startsWith(`${name}/`))
          .every((file) => file.startsWith('test/') || file.includes('/test/'))) ||
      JOB_INPUTS.some((row) =>
        row.paths.endsWith('/') ? `${name}/`.startsWith(row.paths) : name === row.paths,
      );
    assert.ok(covered, `ci.yml runs ${name}, which no row of the selector covers`);
  }
});

test('guard: the Docker packages hold the provider, its prerequisites, its tests and its callers', () => {
  const manifest = (name: string) =>
    JSON.parse(readFileSync(path.join(ROOT, 'packages', name, 'package.json'), 'utf8')) as {
      name: string;
      dependencies?: Record<string, string>;
    };
  const folders = REAL.files
    .filter((file) => /^packages\/[^/]+\/package\.json$/.test(file))
    .map((file) => file.split('/')[1] ?? '');
  const folderOf = new Map(folders.map((folder) => [manifest(folder).name, folder]));
  const dependenciesOf = (folder: string) =>
    Object.keys(manifest(folder).dependencies ?? {})
      .map((name) => folderOf.get(name))
      .filter((name): name is string => name !== undefined);
  const needed = new Set<string>(['resources']);
  // The packages the Docker tests import, by package name or by a relative path.
  const dockerTests = REAL.files.filter(
    (file) =>
      file.startsWith('packages/resources/test/') ||
      file === 'packages/bench/test/resources-docker.test.ts',
  );
  for (const file of dockerTests) {
    const text = readFileSync(path.join(ROOT, file), 'utf8');
    for (const [, name] of text.matchAll(/from '(@temrax\/[^/']+)/g))
      needed.add(folderOf.get(name ?? '') ?? `unknown ${name}`);
    for (const reference of referencesOf(file, text))
      if (/^packages\/[^/]+\//.test(reference.path) && REAL.files.includes(reference.path))
        needed.add(reference.path.split('/')[1] ?? '');
  }
  for (const folder of [...needed])
    for (const dependency of dependenciesOf(folder)) needed.add(dependency);
  for (let grew = true; grew;) {
    grew = false;
    for (const folder of [...needed])
      for (const dependency of dependenciesOf(folder))
        if (!needed.has(dependency)) {
          needed.add(dependency);
          grew = true;
        }
  }
  for (const folder of folders)
    if (dependenciesOf(folder).includes('resources')) needed.add(folder);
  for (const folder of needed) assert.ok(DOCKER_PACKAGES.includes(folder), folder);
});

test('real tree: the settings and delivery table run the preflight and the repository readers', () => {
  const selection = select([SETTINGS, TABLE], REAL);
  assert.deepEqual(
    OBLIGATIONS.filter((name) => selection.jobs[name]),
    ['static', 'secrets', 'test-part'],
  );
  assert.deepEqual(selection.linuxTests, [
    'packages/router/test/own-view.test.ts',
    // Named in parts, so that this file does not read as a reader of those tests.
    `${['scripts/test/config-version-oracle', 'test'].join('.')}.ts`,
    `${['scripts/test/queue-gate-wrapper', 'test'].join('.')}.ts`,
    'test/workspace-inputs.test.mjs',
  ]);
});

// Test-side files that reach the root and list folders or tracked files. Each is a repository
// reader of the selector, or lists only what it names or what it made itself.
const ENUMERATION =
  /\bls-files\b|\breaddir(?:Sync)?\(|\bglob(?:Sync)?\(|\bopendir(?:Sync)?\(|\bwalk\(/;
const LISTS_ONLY_ITS_OWN: Readonly<Record<string, string>> = {
  'test/architecture-register.test.mjs': 'lists docs/architecture/, which it names',
  'test/requirements-register.test.mjs': 'lists docs/requirements/, which it names',
  'test/compatibility-records.test.mjs': 'lists three schema packages, which it names',
  'test/packed-install.test.mjs': 'lists its temporary consumer folder',
  'test/config-packed-install.test.mjs': 'lists its temporary consumer folder',
  'scripts/test/keeper-runtime.test.ts': 'lists its temporary folders',
  'scripts/test/observation-trigger.test.ts': 'lists its temporary folders',
  'scripts/test/ci-windows-parts.test.ts': 'lists package test files, whose changes run everything',
  'scripts/test/queue-gate-v5-workflow.test.ts':
    'lists scripts/queue-gate/v5/, the wrapper it checks, which it names',
  'scripts/test/pinned-gate-required-gegenprobe.test.ts':
    'lists the launcher folder below its own temporary state folder',
  'scripts/test/config-version-guard.test.ts':
    'lists scripts/ and .githooks/, the tools it guards, which it names, and its temporary tree',
};

test('guard: every test of the tree that runs the hooks or gitleaks is a gitleaks test, and none is a package test', () => {
  // Running the hook entry, gitleaks itself, or the hooks' sandbox that commits through them.
  const runsHooks =
    /temrax-hook\.ts|requireGitleaks|gitleaks must be on PATH|githooks\/test\/sandbox|'gitleaks'/;
  const found = REAL.files.filter(
    (file) =>
      /\.test\.(?:ts|mjs)$/.test(file) &&
      file !== 'scripts/test/ci-select.test.ts' &&
      runsHooks.test(readFileSync(path.join(ROOT, file), 'utf8')),
  );
  assert.ok(found.includes('scripts/test/bootstrap-hooks.test.ts'), 'the guard reads the tree');
  for (const file of found) {
    assert.ok(needsGitleaks(file), `${file} runs the hooks or gitleaks but is not a gitleaks test`);
    // Windows runs the package tests without gitleaks.
    assert.ok(!file.startsWith('packages/'), file);
  }
});

test('guard: every test-side file that lists the repository is a repository reader or names what it lists', () => {
  const readers = new Set(REPOSITORY_READERS.map((row) => row.test));
  const found: string[] = [];
  for (const file of REAL.files) {
    if (!(file.startsWith('test/') || file.includes('/test/')) || !/\.(?:[cm]?[jt]s)$/.test(file))
      continue;
    const text = readFileSync(path.join(ROOT, file), 'utf8');
    if (!ENUMERATION.test(text) || !reachesRoot(file, text)) continue;
    found.push(file);
    assert.ok(
      readers.has(file) || file in LISTS_ONLY_ITS_OWN,
      `${file} lists the repository: a repository reader, or a reason in LISTS_ONLY_ITS_OWN`,
    );
  }
  for (const file of [...readers, ...Object.keys(LISTS_ONLY_ITS_OWN)])
    assert.ok(found.includes(file), `${file} is listed but no longer lists the repository`);
});

test('real tree: documents run their contract tests on Linux, never Windows', () => {
  for (const [file, expected] of [
    ['README.md', []],
    ['docs/glossary.md', ['test/glossary.test.mjs']],
    [
      'docs/architecture/adr/0001-stacks.md',
      ['test/architecture-register.test.mjs', 'test/requirements-register.test.mjs'],
    ],
    ['docs/requirements/core.md', ['test/requirements-register.test.mjs']],
  ] as const) {
    const selection = select([file], REAL);
    assert.equal(selection.jobs['windows-test-part'], false, file);
    assert.equal(selection.jobs['windows-proof'], false, file);
    for (const test of expected) assert.ok(selection.linuxTests?.includes(test), `${file} ${test}`);
  }
  assert.ok(
    select(['packages/router/README.md'], REAL).linuxTests?.includes(
      'packages/router/test/readme-example.test.ts',
    ),
  );
});
