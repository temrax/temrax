// The selector of a pull request (scripts/ci/select.ts): one row per rule over an invented tree,
// written here by hand, and a few checks on the real repository. A missed test is found in the merge
// group, so nothing here proves the selection complete. The plan and the gate: ci-gate.test.ts; the
// workflow: ci-workflow.test.ts; a missed test end to end: ci-once.test.ts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { needsGitleaks } from '../ci/gate.ts';
import {
  WHOLE_TREE_TESTS,
  affectsWindows,
  referencesOf,
  select,
  windowsChoice,
  windowsTests,
  type RepositoryTree,
} from '../ci/select.ts';
import { isRunnableTest } from '../ci/test-parts.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

// ---- The invented tree -----------------------------------------------------------------------

const FILES: Readonly<Record<string, string>> = {
  'docs/notes.md': 'Prose only.\n',
  'docs/glossary.md': '# Glossary\n',
  'docs/architecture/adr/0001.md': '# ADR\n',
  '.codex/hooks.json': '{}\n',
  'pnpm-lock.yaml': '',
  'test/glossary.test.mjs': "readFileSync(new URL('../docs/glossary.md', import.meta.url));\n",
  'test/register.test.mjs': "new URL('../docs/architecture/', import.meta.url);\n",
  'test/workspace-inputs.test.mjs': "execFileSync('git', ['ls-files']);\n",
  // A script, the script that imports it, and their tests.
  'scripts/words.ts': 'export const words = [];\n',
  'scripts/guard.ts': "import { words } from './words.ts';\n",
  'scripts/test/guard.test.ts': "import { guard } from '../guard.ts';\n",
  'scripts/test/hooks-config.test.ts': "read(path.join(ROOT, '.codex', 'hooks.json'));\n",
  'scripts/test/patterns.test.ts': "const patterns = ['test/*.test.mjs', 'scripts/'];\n",
  // The proof imports a helper; it names the reporter in a comment only.
  'scripts/windows-proof/run.ts':
    "// Reported by scripts/report.ts.\nimport { wait } from '../wait.ts';\n",
  'scripts/wait.ts': "import { clock } from './clock.ts';\n",
  'scripts/clock.ts':
    "export const clock = {\n  *ticks() { yield import('./tick.ts'); },\n  zone: './zone.json',\n};\n",
  'scripts/tick.ts': 'export const tick = 1;\n',
  'scripts/zone.json': '{}\n',
  // A witness of the proof in Python, and its helper.
  'scripts/windows-proof/witness.py': "HELPER = '../helper.py'\n",
  'scripts/helper.py': '',
  // Broad files: one imports a helper and a package test runs it, one only lists a folder.
  'scripts/build-package.ts': "await import('./linux.ts');\n",
  'scripts/linux.ts': 'export const linux = 1;\n',
  'packages/near/test/packed.test.ts': "import '../../../scripts/build-package.ts';\n",
  'scripts/ci/select.ts': "const FOLDERS = ['scripts/'];\n",
  'scripts/report.ts': "read('docs/notes.md');\n",
  // A script that product code imports.
  'scripts/rules.ts': 'export const rules = [];\n',
  'packages/near/src/rules.ts':
    "import '../../../scripts/ci/select.ts';\nimport(new URL('../../../scripts/rules.ts', import.meta.url));\n",
  // Two packages: near imports toy.
  'packages/toy/package.json': '{"name":"@temrax/toy","exports":{".":"./src/index.ts"}}\n',
  'packages/toy/src/toy.ts': 'export const toy = 1;\n',
  'packages/toy/src/index.ts': "export * from './toy.ts';\n",
  'packages/toy/src/windows/job.ts': 'export const job = 1;\n',
  'packages/toy/test/toy.test.ts': "import { toy } from '../src/toy.ts';\n",
  'packages/toy/test/job.test.ts': "import { job } from '../src/windows/job.ts';\n",
  // Test support, imported by the support of another package.
  'packages/toy/test/support/world.ts': "import { toy } from '../../src/toy.ts';\n",
  'packages/near/package.json': '{"name":"@temrax/near","exports":{"./near":"./src/near.ts"}}\n',
  'packages/near/src/near.ts': "import { toy } from '@temrax/toy';\n",
  'packages/near/test/near.test.ts': "import { near } from '../src/near.ts';\n",
  'packages/near/test/public.test.ts': "import { toy } from '@temrax/toy';\n",
  'packages/near/test/support/world.ts': "import '../../../toy/test/support/world.ts';\n",
  'packages/near/test/world.test.ts': "import './support/world.ts';\n",
  // Product code naming a document of the project it is given, not of this repository.
  'packages/near/src/reader.ts': "read(root, 'docs/notes.md');\n",
  'packages/near/test/reader.test.ts': "import '../src/reader.ts'; const own = 'docs/notes.md';\n",
  // The test side alone: data below a folder a test names, a file nothing names, data that product
  // code reads, and support that the proof imports.
  'packages/toy/test/fixtures/one.json': '{}\n',
  'packages/toy/test/fixture.test.ts': "read(new URL('./fixtures/', import.meta.url));\n",
  'packages/toy/test/support/orphan.ts': 'export const orphan = 1;\n',
  'packages/near/test/samples/one.json': '{}\n',
  'packages/near/src/sample.ts': "read(new URL('../test/samples/one.json', import.meta.url));\n",
  'packages/toy/test/support/job.ts': 'export const job = 1;\n',
  'packages/toy/test/proof.test.ts': "import './support/job.ts';\n",
  'scripts/windows-proof/adapter.ts': "import '../../packages/toy/test/support/job.ts';\n",
  // Test-side code that one test imports and another reaches only through the name of its folder,
  // and support that only a test outside the packages names.
  'packages/toy/test/fixtures/plugin.ts': 'export const plugin = 1;\n',
  'packages/toy/test/plugin.test.ts': "import './fixtures/plugin.ts';\n",
  'packages/toy/test/support/shared.ts': 'export const shared = 1;\n',
  'scripts/test/shared.test.ts': "import '../../packages/toy/test/support/shared.ts';\n",
};

const TOY: RepositoryTree = {
  files: Object.keys(FILES).sort(),
  read: (file) => {
    const text = FILES[file];
    if (text === undefined) throw new Error(`no file ${file}`);
    return text;
  },
};
const ALWAYS = 'test/workspace-inputs.test.mjs';

const ROWS: readonly (readonly [rule: string, changes: string[], tests: string[]])[] = [
  ['prose nothing reads', ['docs/notes.md'], []],
  ['a document a test names', ['docs/glossary.md'], ['test/glossary.test.mjs']],
  [
    'a document below a folder a test names',
    ['docs/architecture/adr/0001.md'],
    ['test/register.test.mjs'],
  ],
  ['a file named in parts', ['.codex/hooks.json'], ['scripts/test/hooks-config.test.ts']],
  [
    'a script: its readers and theirs, not a folder word',
    ['scripts/words.ts'],
    ['scripts/test/guard.test.ts'],
  ],
  [
    'a changed test: itself, and not what names its pattern',
    ['test/glossary.test.mjs'],
    ['test/glossary.test.mjs'],
  ],
  [
    'product code: two steps, where test support takes none; a third step is left to the group',
    ['packages/toy/src/toy.ts'],
    [
      'packages/near/test/public.test.ts',
      'packages/near/test/world.test.ts',
      'packages/toy/test/toy.test.ts',
    ],
  ],
  [
    'the entry of a package: its importers and their tests',
    ['packages/toy/src/index.ts'],
    ['packages/near/test/near.test.ts', 'packages/near/test/public.test.ts'],
  ],
  [
    'test support: the tests that use it, through other support',
    ['packages/toy/test/support/world.ts'],
    ['packages/near/test/world.test.ts'],
  ],
  ['a deleted file', ['scripts/gone.ts'], []],
  ['an unread root file', ['pnpm-lock.yaml'], []],
  ['an empty change', [], []],
  [
    'a union',
    ['docs/glossary.md', 'scripts/guard.ts'],
    ['scripts/test/guard.test.ts', 'test/glossary.test.mjs'],
  ],
];

test('rules: each change selects the tests near it, and the whole-tree tests always', () => {
  for (const [rule, changes, tests] of ROWS)
    assert.deepEqual(select(changes, TOY).tests, [...tests, ALWAYS].sort(), rule);
});

test('rules: a change to code for Windows takes its package tests there too, any other none', () => {
  const windows = (...changes: string[]) => {
    const selection = select(changes, TOY);
    return [selection.windows, windowsTests(selection)];
  };
  assert.deepEqual(windows('packages/toy/src/windows/job.ts'), [
    true,
    ['packages/toy/test/job.test.ts'],
  ]);
  // The proof runs without package tests; the tests of a script stay on Linux.
  assert.deepEqual(windows('scripts/windows-proof/run.ts'), [true, []]);
  assert.deepEqual(windows('scripts/keeper-runtime.ts'), [true, []]);
  assert.deepEqual(windows('scripts/ci/windows-parts.ts'), [true, []]);
  for (const other of [
    'packages/toy/src/toy.ts',
    'docs/windows.md',
    'packages/toy/windows.md',
    'scripts/ci/plan.ts',
  ])
    assert.deepEqual(windows(other), [false, []], other);
});

test('rules: a merge group leaves Windows out only for a change that cannot alter a result there', () => {
  for (const [change, reason] of [
    // Broad inputs, product code and tests, the code Windows runs, and paths no rule places.
    ['pnpm-lock.yaml', 'pnpm-lock.yaml'],
    ['packages/toy/package.json', 'packages/toy/package.json'],
    ['.github/workflows/ci.yml', '.github/workflows/ci.yml'],
    ['scripts/ci/plan.ts', 'scripts/ci/plan.ts'],
    ['packages/toy/src/toy.ts', 'packages/toy/src/toy.ts'],
    ['packages/toy/test/toy.test.ts', 'packages/toy/test/toy.test.ts'],
    ['packages/toy/src/prompt.md', 'packages/toy/src/prompt.md'],
    ['scripts/windows-proof/run.ts', 'scripts/windows-proof/run.ts'],
    ['scripts/keeper-runtime.ts', 'scripts/keeper-runtime.ts'],
    ['mystery.bin', 'mystery.bin'],
    ['new-area/readme.md', 'new-area/readme.md'],
    // Code outside the packages that a Windows script or a package reads, however far away.
    ['scripts/clock.ts', 'scripts/clock.ts, read by scripts/windows-proof/run.ts'],
    ['scripts/rules.ts', 'scripts/rules.ts, read by packages/near/src/rules.ts'],
    ['scripts/tick.ts', 'scripts/tick.ts, read by scripts/windows-proof/run.ts'],
    ['scripts/helper.py', 'scripts/helper.py, read by scripts/windows-proof/witness.py'],
    ['scripts/linux.ts', 'scripts/linux.ts, read by packages/near/test/packed.test.ts'],
    // Data that a Windows script reads.
    ['scripts/zone.json', 'scripts/zone.json, read by scripts/windows-proof/run.ts'],
  ] as const) {
    assert.equal(affectsWindows([change], TOY), reason);
    assert.equal(affectsWindows(['docs/notes.md', change], TOY), reason);
  }
  assert.equal(affectsWindows([], TOY), 'the change set is empty');
  for (const change of [
    'docs/notes.md',
    'AGENTS.md',
    'temrax.pin.json',
    'packages/toy/README.md',
    'test/glossary.test.mjs',
    'scripts/guard.ts',
    'scripts/test/guard.test.ts',
    // The proof names it in a comment, which reads nothing.
    'scripts/report.ts',
  ])
    assert.equal(affectsWindows([change], TOY), undefined, change);
});

test('rules: a merge group runs on Windows only the tests that read a change of the test side alone', () => {
  const TIMES = ['scripts/ci/linux-times.json', 'scripts/ci/windows-times.json'];
  const NOTE = 'docs/notes.md';
  // The measured times start nothing, alone or beside a change that starts nothing.
  for (const changes of [TIMES, [TIMES[1]!], [TIMES[0]!, NOTE]])
    assert.equal(windowsChoice(changes, TOY).kind, 'none', changes.join());
  // Changed tests run themselves; support and data run every test that reads them.
  for (const [changes, tests] of [
    [['packages/toy/test/toy.test.ts'], ['packages/toy/test/toy.test.ts']],
    [['packages/toy/test/support/world.ts'], ['packages/near/test/world.test.ts']],
    [['packages/near/test/support/world.ts'], ['packages/near/test/world.test.ts']],
    [['packages/toy/test/fixtures/one.json'], ['packages/toy/test/fixture.test.ts']],
    // Code below a folder counts as read by the test that names the folder.
    [
      ['packages/toy/test/fixtures/plugin.ts'],
      ['packages/toy/test/fixture.test.ts', 'packages/toy/test/plugin.test.ts'],
    ],
    [
      ['packages/toy/test/job.test.ts', 'packages/toy/test/support/world.ts', NOTE, TIMES[1]!],
      ['packages/near/test/world.test.ts', 'packages/toy/test/job.test.ts'],
    ],
  ] as const) {
    const choice = windowsChoice(changes, TOY);
    assert.deepEqual([choice.kind, choice.kind === 'tests' && choice.tests], ['tests', tests]);
  }
  // Any doubt keeps the full suite, and so does every change beyond the test side. A removed
  // path that no package test names is a doubt: nobody can say what it took along.
  for (const [changes, why] of [
    [
      ['packages/toy/test/gone.test.ts'],
      'packages/toy/test/gone.test.ts, removed, which no package test names',
    ],
    [
      ['packages/toy/test/toy.test.ts', 'packages/toy/test/support/gone.ts'],
      'packages/toy/test/support/gone.ts, removed, which no package test names',
    ],
    [
      ['packages/toy/test/support/orphan.ts'],
      'packages/toy/test/support/orphan.ts, which no package test names',
    ],
    [
      ['packages/near/test/samples/one.json'],
      'packages/near/test/samples/one.json, read by packages/near/src/sample.ts',
    ],
    [
      ['packages/toy/test/support/job.ts'],
      'packages/toy/test/support/job.ts, read by scripts/windows-proof/adapter.ts',
    ],
    [
      ['packages/toy/test/support/shared.ts'],
      'packages/toy/test/support/shared.ts, which no package test names',
    ],
    [['packages/toy/test/tsconfig.json'], 'packages/toy/test/tsconfig.json'],
    [['packages/toy/test/tsconfig.build.json'], 'packages/toy/test/tsconfig.build.json'],
    // A test folder below the source of a package is product code.
    [['packages/toy/src/test/helper.ts'], 'packages/toy/src/test/helper.ts'],
    // The tool beside the measured times is code of CI, whatever its name shares with them.
    [['scripts/ci/windows-times.ts'], 'scripts/ci/windows-times.ts'],
    [['packages/toy/test/toy.test.ts', 'packages/toy/src/toy.ts'], 'packages/toy/src/toy.ts'],
    [['packages/toy/test/toy.test.ts', 'pnpm-lock.yaml'], 'pnpm-lock.yaml'],
    [['packages/toy/test/toy.test.ts', 'scripts/ci/plan.ts'], 'scripts/ci/plan.ts'],
    [[TIMES[1]!, 'scripts/ci/test-parts.ts'], 'scripts/ci/test-parts.ts'],
    [[TIMES[1]!, 'packages/toy/src/toy.ts'], 'packages/toy/src/toy.ts'],
    [['packages/toy/test/toy.test.ts', 'mystery.bin'], 'mystery.bin'],
  ] as const) {
    const choice = windowsChoice(changes, TOY);
    assert.deepEqual([choice.kind, choice.why], ['full', why]);
  }
  // Where the full suite runs, the plan still learns what the change reaches.
  const product = windowsChoice(['packages/toy/src/toy.ts'], TOY);
  assert.deepEqual(product.kind === 'full' && product.reach, [
    'packages/near/test/near.test.ts',
    'packages/near/test/public.test.ts',
    'packages/near/test/world.test.ts',
    'packages/toy/test/toy.test.ts',
  ]);
  assert.deepEqual(windowsChoice([], TOY), {
    kind: 'full',
    why: 'the change set is empty',
    reach: null,
  });
  // Every other change answers as affectsWindows does.
  for (const change of ['docs/notes.md', 'scripts/guard.ts', 'scripts/clock.ts', 'pnpm-lock.yaml'])
    assert.equal(
      windowsChoice([change], TOY).kind,
      affectsWindows([change], TOY) === undefined ? 'none' : 'full',
      change,
    );
  // A selection also runs the whole-tree tests among the package tests, where the tree holds them.
  const VIEW = 'packages/router/test/own-view.test.ts';
  assert.ok(WHOLE_TREE_TESTS.includes(VIEW));
  const WITH_VIEW: RepositoryTree = {
    files: [...TOY.files, VIEW].sort(),
    read: (file) => FILES[file] ?? '',
  };
  const viewed = windowsChoice(['packages/toy/test/toy.test.ts'], WITH_VIEW);
  assert.deepEqual(viewed.kind === 'tests' && viewed.tests, [
    VIEW,
    'packages/toy/test/toy.test.ts',
  ]);
  assert.equal(windowsChoice(TIMES, WITH_VIEW).kind, 'none');
  // A removed file is judged by who still names it: the proof, product code, or a test.
  const without = (gone: string): RepositoryTree => ({
    files: TOY.files.filter((file) => file !== gone),
    read: TOY.read,
  });
  for (const [gone, answer] of [
    [
      'packages/toy/test/support/job.ts',
      ['full', 'packages/toy/test/support/job.ts, read by scripts/windows-proof/adapter.ts'],
    ],
    [
      'packages/near/test/samples/one.json',
      ['full', 'packages/near/test/samples/one.json, read by packages/near/src/sample.ts'],
    ],
    [
      'packages/toy/test/fixtures/one.json',
      ['tests', 'only the test side of the packages changed'],
    ],
  ] as const) {
    const choice = windowsChoice([gone], without(gone));
    assert.deepEqual([choice.kind, choice.why], answer, gone);
  }
  // A dot file acts by where it lies, whoever names it: also one a test names, and a folder.
  const dotted: RepositoryTree = {
    files: [...TOY.files, 'packages/toy/test/.gitattributes', 'packages/toy/test/.cache/one.json'],
    read: (file) =>
      file === 'packages/toy/test/toy.test.ts'
        ? FILES[file] + "read('./.gitattributes'); read('./.cache/');\n"
        : (FILES[file] ?? ''),
  };
  for (const change of ['packages/toy/test/.gitattributes', 'packages/toy/test/.cache/one.json']) {
    const choice = windowsChoice([change], dotted);
    assert.deepEqual([choice.kind, choice.why], ['full', change]);
  }
  // The times start nothing only while the planner alone names them.
  for (const [reader, text] of [
    [
      'packages/toy/test/weights.test.ts',
      "read(new URL('../../../scripts/ci/windows-times.json', import.meta.url));\n",
    ],
    ['scripts/windows-proof/weights.ts', "read('scripts/ci/windows-times.json');\n"],
  ] as const) {
    const named: RepositoryTree = {
      files: [...TOY.files, reader, 'scripts/ci/windows-times.json'].sort(),
      read: (file) => (file === reader ? text : (FILES[file] ?? '')),
    };
    const choice = windowsChoice(['scripts/ci/windows-times.json'], named);
    assert.deepEqual(
      [choice.kind, choice.why],
      ['full', `scripts/ci/windows-times.json, read by ${reader}`],
    );
    assert.equal(windowsChoice(['scripts/ci/linux-times.json'], named).kind, 'none');
  }
});

test('rules: only a change of Markdown alone leaves out the type check', () => {
  const typecheck = (...changes: string[]) => select(changes, TOY).typecheck;
  assert.equal(typecheck('docs/notes.md', 'packages/toy/README.md'), false);
  for (const other of ['docs/data.json', 'packages/toy/src/toy.ts', 'package.json'])
    assert.equal(typecheck('docs/notes.md', other), true, other);
});

test('rules: referencesOf recognizes relative, root, package and folder references', () => {
  const names = (file: string, text: string) =>
    new Set(
      referencesOf(file, text).map(
        (reference) => `${reference.path}${reference.folder ? '/' : ''}`,
      ),
    );
  assert.deepEqual(
    names('test/a.test.mjs', "'../docs/glossary.md'"),
    new Set(['docs/glossary.md/']),
  );
  // A package test without a way to the root names paths of its own package only.
  const inPackage = 'packages/cli/test/x.test.ts';
  assert.deepEqual(names(inPackage, "'docs/x.md'"), new Set(['packages/cli/docs/x.md/']));
  for (const root of ['process.cwd()', "'../../../'", "join(here, '..', '..', '..')"])
    assert.ok(names(inPackage, `${root}; 'docs/x.md'`).has('docs/x.md/'), root);
  // Product code names only what it imports or reaches from its own folder.
  assert.deepEqual(
    names('packages/cli/src/x.ts', "import './y.ts'; read('docs/x.md');"),
    new Set(['packages/cli/src/y.ts/']),
  );
  assert.ok(names('scripts/test/x.test.ts', "join(root, 'CHANGELOG.md')").has('CHANGELOG.md'));
  // A relative word that leaves the tree names nothing there.
  assert.deepEqual(names('packages/cli/src/x.ts', "'../../../../etc/passwd'"), new Set());
});

// ---- The real repository ----------------------------------------------------------------------

const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' })
  .split('\0')
  .filter(Boolean);
const REAL: RepositoryTree = {
  files: tracked,
  read: (file) => readFileSync(path.join(ROOT, file), 'utf8'),
};

test('real tree: the whole-tree tests exist, and documents and code select their own tests', () => {
  for (const file of WHOLE_TREE_TESTS) assert.ok(tracked.includes(file), file);
  for (const [change, expected] of [
    ['docs/glossary.md', 'test/glossary.test.mjs'],
    ['docs/requirements/core.md', 'test/requirements-register.test.mjs'],
    ['packages/router/README.md', 'packages/router/test/readme-example.test.ts'],
    ['scripts/ci/plan.ts', 'scripts/test/ci-gate.test.ts'],
    ['packages/schema/src/ci.ts', 'packages/schema/test/ci.test.ts'],
    ['.github/workflows/ci.yml', 'scripts/test/ci-workflow.test.ts'],
  ] as const) {
    assert.ok(tracked.includes(change), change);
    const { tests } = select([change], REAL);
    assert.ok(tests.includes(expected), `${change} selects ${expected}`);
    assert.ok(tests.length < tracked.filter(isRunnableTest).length, change);
  }
});

test('guard: every test of the tree that runs the hooks or gitleaks is a gitleaks test, and none is a package test', () => {
  // Running the hook entry, gitleaks itself, or the hooks' sandbox that commits through them.
  const runsHooks =
    /temrax-hook\.ts|requireGitleaks|gitleaks must be on PATH|githooks\/test\/sandbox|'gitleaks'/;
  const found = tracked.filter(
    (file) =>
      isRunnableTest(file) &&
      file !== 'scripts/test/ci-select.test.ts' &&
      runsHooks.test(REAL.read(file)),
  );
  assert.ok(found.includes('scripts/test/bootstrap-hooks.test.ts'), 'the guard reads the tree');
  for (const file of found) {
    assert.ok(needsGitleaks(file), `${file} runs the hooks or gitleaks but is not a gitleaks test`);
    // Windows runs the package tests without gitleaks.
    assert.ok(!file.startsWith('packages/'), file);
  }
});
