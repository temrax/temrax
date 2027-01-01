// `temrax init` adds the lines for folders that a tool fills anew and hides itself, such as `.husky/_/`.
// Without them the first `temrax verify run` stops, although `git status` is clean. Every project is invented.
import assert from 'node:assert/strict';
import {
  chmodSync,
  linkSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
  mkdtempSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { untrackedAdditions } from '@temrax/verify';
import { run } from '../src/cli.ts';
import { cures } from '../src/cures.ts';
import { buildFolders } from '../src/jvm-tools.ts';
import { EXIT } from '../src/outcome.ts';
import { declaredFolders } from '../src/python-tools.ts';
import { git } from './support/gate-world.ts';
import { project } from './support/init-project.ts';
import { commitAll, type Files } from './support/test-command.ts';
import { PROJECT } from './support/verify.ts';
import { gitPath, makeHost } from './support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

type Project = ReturnType<typeof project>;

const plain: Files = {
  'go.mod': 'module example.org/x\n',
  'x_test.go': 'package x\n\nimport "testing"\n\nfunc TestX(t *testing.T) {}\n',
};
/** A project that has decided about the file of Claude Code already. */
const go: Files = { ...plain, '.claude/.gitignore': 'settings.local.json\n' };
const husky = (scripts: object, more: Files = {}): Files => ({
  ...go,
  'package.json': JSON.stringify({ name: 'x', scripts, devDependencies: { husky: '9.0.0' } }),
  ...more,
});
/** What the tool leaves: the folder with a rule of its own that hides everything in it. */
function leave({ folder }: Project, ...paths: string[]) {
  for (const path of paths) {
    mkdirSync(join(folder, path), { recursive: true });
    writeFileSync(join(folder, path, '.gitignore'), '*\n');
    writeFileSync(join(folder, path, path.endsWith('_') ? 'husky.sh' : 'content'), '');
  }
  assert.equal(git(folder, ['status', '--porcelain', '--', ...paths]), '', 'Git shows nothing');
}
const rules = ({ folder }: Project) => readFileSync(join(folder, '.gitignore'), 'utf8');
/** What a verification of the last commit finds beside it. */
const beside = ({ folder }: Project) =>
  untrackedAdditions({ repository: folder, git: gitPath() }, git(folder, ['rev-parse', 'HEAD']));

test('the first verification of a project with Husky finds nothing beside the commit', async (t) => {
  // Set up after the installation, and before it.
  for (const installed of [true, false]) {
    const one = project(t, husky({ prepare: 'husky' }, { '.husky/pre-commit': 'npm test\n' }));
    if (installed) leave(one, '.husky/_');
    const { exit, answer } = await one.init();
    assert.equal(exit, EXIT.passed);
    assert.deepEqual(answer.gitignore, { lines: ['.husky/_/'], written: true });
    assert.ok(answer.changed.includes('.gitignore'));
    assert.match(one.shown(), /Temrax added to \.gitignore: \.husky\/_\/\. Tools leave/u);
    assert.equal(rules(one), '.husky/_/\n');
    commitAll(one.folder, {});
    leave(one, '.husky/_');
    assert.deepEqual(await beside(one), []);
    // A second setup has nothing to add.
    const again = await one.init();
    assert.deepEqual([again.answer.gitignore, again.answer.changed], [undefined, []]);
    // Without the line the verification stops at the folder.
    writeFileSync(join(one.folder, '.gitignore'), '');
    assert.deepEqual(await beside(one), ['.husky/_/']);
  }
});

test('setup names an extended ignore file once and keeps every extension in JSON', async (t) => {
  const examples: Files[] = [{}, { 'AGENTS.md': 'Our instructions\n' }];
  for (const files of examples) {
    const one = project(t, { ...plain, '.gitignore': 'build/\n', ...files });
    const { exit, answer } = await one.init();
    assert.equal(exit, EXIT.passed);
    assert.deepEqual(answer.extended.toSorted(), ['.gitignore', ...Object.keys(files)]);
    assert.equal(rules(one), 'build/\n**/.claude/settings.local.json\n');
    const shown = one.shown();
    const additions = shown.split('\n').filter((line) => line.startsWith('Temrax added'));
    assert.equal(additions.filter((line) => line.includes('.gitignore')).length, 1);
    assert.match(shown, /Temrax added to \.gitignore: \*\*\/\.claude\/settings\.local\.json\./u);
    if ('AGENTS.md' in files) assert.match(shown, /Temrax added its part to AGENTS\.md\./u);
  }
});

test('setup finds the folder of Husky by its call or by the committed hooks', async (t) => {
  const hook = { '.husky/pre-commit': '' };
  const below = (prepare: string): Files => ({
    ...go,
    ...hook,
    'web/.husky/pre-commit': '',
    'web/package.json': JSON.stringify({ scripts: { prepare } }),
  });
  for (const [files, lines] of [
    [husky({ prepare: 'husky install' }, hook), ['.husky/_/']],
    [
      husky(
        { postinstall: 'is-ci || husky install .config/husky && echo ok' },
        { '.config/husky/pre-push': '' },
      ),
      ['.config/husky/_/'],
    ],
    [husky({ prepare: 'husky || true' }, hook), ['.husky/_/']],
    [husky({ prepare: 'npx husky install 2>/dev/null || exit 0' }, hook), ['.husky/_/']],
    // The folder that is given, in quotes or not, and never the usual one beside it.
    ...[
      'husky hooks',
      'husky "hooks"',
      "husky install 'hooks/'",
      'yarn husky ./hooks',
      'husky hooks 2>/dev/null || true',
    ].map((prepare) => [husky({ prepare }, { ...hook, 'hooks/pre-commit': '' }), ['hooks/_/']]),
    [
      husky({ prepare: 'husky "project hooks"' }, { 'project hooks/pre-commit': '' }),
      ['project hooks/_/'],
    ],
    // Other words with that name in them.
    [husky({ add: 'npm install husky', say: 'echo husky' }, { 'x/pre-commit': '' }), undefined],
    // Only a shell knows the folder. The committed hooks answer then.
    [husky({ prepare: 'husky $HOOKS' }, hook), ['.husky/_/']],
    [below('cd ../.. && husky'), undefined],
    [below('cd .. && husky web/.husky'), ['web/.husky/_/']],
    // A script of its own starts it.
    [husky({ prepare: 'node .husky/install.mjs' }, { '.husky/install.mjs': '' }), ['.husky/_/']],
    [husky({ prepare: 'husky ../outside' }), undefined],
    // Husky does nothing in a folder without `.git`, and neither do other words of it.
    [below('husky'), undefined],
    [below('cd .. && husky add .husky/pre-commit && husky uninstall'), undefined],
    // A sample says nothing about the project, nor do hooks that nothing starts.
    [
      { ...go, ...hook, 'examples/a/package.json': '{"scripts":{"prepare":"cd ../.. && husky"}}' },
      undefined,
    ],
    [{ ...go, ...hook, 'package.json': 'no JSON' }, undefined],
  ] as [Files, string[] | undefined][])
    assert.deepEqual(
      (await project(t, files).init()).answer.gitignore?.lines,
      lines,
      JSON.stringify(files),
    );
});

test('setup adds the folders of Python tools that are used or lie there', async (t) => {
  const used = project(t, {
    ...go,
    'api/pyproject.toml': '[dependency-groups]\ndev = ["pytest", "hypothesis>=6"]\n[tool.ruff]\n',
    'api/mypy.ini': '[mypy]\n',
    'api/uv.lock': 'version = 1\n',
  });
  const all = ['.hypothesis', '.mypy_cache', '.pytest_cache', '.ruff_cache', '.venv'];
  assert.deepEqual(
    (await used.init()).answer.gitignore.lines,
    all.map((name) => `${name}/`),
  );
  commitAll(used.folder, {});
  leave(used, ...all.map((name) => `api/${name}`));
  assert.deepEqual(await beside(used), []);

  const there = project(t, { ...go, 'tools/lint.sh': '' });
  leave(there, 'tools/.ruff_cache', 'other');
  // Temrax does not know what the other folder is for.
  assert.deepEqual((await there.init()).answer.gitignore.lines, ['.ruff_cache/']);
});

test('a tool counts where a project declares it, not where a text mentions it', () => {
  const mypy = ['.mypy_cache'];
  for (const [path, text, lines] of [
    [
      'requirements-dev.txt',
      'pytest-cov==5.0  # reports\nmypy[reports]>=1\n',
      [...mypy, '.pytest_cache'],
    ],
    [
      'requirements/test.in',
      '# we do not use pytest, ruff or mypy\nmypy-extensions\n-r base.in\n',
      [],
    ],
    [
      'pyproject.toml',
      '[project]\nname = "pytest-tools"\nkeywords = ["ruff", "mypy"]\ndescription = """\n[tool.mypy]\n"""\n',
      [],
    ],
    [
      'pyproject.toml',
      '[project]\ndependencies = [\n  "rich[x]", # no "ruff"\n  "mypy",\n]\nkeywords = ["pytest"]\n',
      mypy,
    ],
    ['pyproject.toml', '[tool.poetry.group.dev.dependencies]\nmypy = "^1"\nruff-lsp = "*"\n', mypy],
    [
      'pyproject.toml',
      '[tool.uv]\ndev-dependencies = ["mypy>=1"]\n[[tool.mypy.overrides]]\n',
      mypy,
    ],
    ['pyproject.toml', '[project.optional-dependencies]\nlint = ["mypy"]\n', mypy],
    ['setup.cfg', '[tool:pytest]\n[metadata]\nname = mypy\n', ['.pytest_cache']],
    ['tox.ini', '# [mypy]\n[testenv]\ndescription = mypy\n', []],
    ['.pre-commit-config.yaml', 'repos:\n  - repo: x # ruff\n    hooks:\n      - id: mypy\n', mypy],
  ] as [string, string, string[]][])
    assert.deepEqual([...declaredFolders(path, () => text)].sort(), lines, text);
});

test('a permission that somebody saves in Claude Code does not stop the first verification', async (t) => {
  const line = '**/.claude/settings.local.json';
  const save = ({ folder }: Project, below: string) => {
    mkdirSync(join(folder, below, '.claude'), { recursive: true });
    writeFileSync(join(folder, below, '.claude', 'settings.local.json'), '{}\n');
  };
  const one = project(t, { ...plain, 'web/index.js': '' });
  // Setup commits its own files in `.claude/`, so nothing stays open there.
  assert.deepEqual((await one.init()).answer.gitignore, { lines: [line], written: true });
  commitAll(one.folder, {});
  save(one, '.');
  assert.deepEqual(await beside(one), []);
  // A session can start in a folder below.
  save(one, 'web');
  commitAll(one.folder, { 'web/.claude/settings.json': '{}\n' });
  assert.deepEqual(await beside(one), []);
  assert.deepEqual((await one.init()).answer.changed, []);
  // The rule that Claude Code writes for one person is none of the project.
  writeFileSync(join(one.folder, '.gitignore'), '');
  writeFileSync(join(one.folder, '.git', 'info', 'exclude'), `${line}\n`);
  assert.equal(git(one.folder, ['status', '--porcelain', '--', '.claude', 'web']), '');
  assert.deepEqual(await beside(one), [
    '.claude/settings.local.json',
    'web/.claude/settings.local.json',
  ]);
  // Also where the project has files for Claude Code already.
  const used = project(t, { ...plain, '.claude/commands/ship.md': '' });
  assert.deepEqual((await used.init()).answer.gitignore, { lines: [line], written: true });
  // The project may ignore the whole folder, or keep the file.
  const rule = { '.gitignore': '.claude/*\n!.claude/settings.json\n!.claude/skills/\n' };
  assert.equal((await project(t, { ...plain, ...rule }).init()).answer.gitignore, undefined);
  const kept = project(t, plain);
  save(kept, '.');
  // The person who runs this test may use Claude Code and ignore the file.
  git(kept.folder, ['add', '--force', '.claude/settings.local.json']);
  commitAll(kept.folder, {});
  assert.equal((await kept.init()).answer.gitignore, undefined);
});

test('setup adds the folders that plugins of a build leave', async (t) => {
  const kotlin = 'plugins { kotlin("jvm") version "2.0.21" }\n';
  for (const [files, places] of [
    [{ 'settings.gradle.kts': '', 'app/build.gradle.kts': kotlin }, ['.kotlin']],
    [{ 'build.gradle': "plugins { id 'org.jetbrains.kotlin.android' }\n" }, ['.kotlin']],
    [{ 'build.gradle': 'plugins { id ("io.quarkus") }\n' }, ['.quarkus']],
    [
      { 'build.gradle': 'plugins { id "io.quarkus" version "${quarkusPluginVersion}" }\n' },
      ['.quarkus'],
    ],
    [
      {
        'build.gradle':
          'plugins {\n  id "org.jetbrains.kotlin.jvm" version "2.1.0"\n' +
          '  id "org.springframework.boot" version "${springBootVersion}"\n}\n',
      },
      ['.kotlin'],
    ],
    [
      {
        'build.gradle.kts': 'plugins { kotlin("jvm") version "${property("kotlinVersion")}" }\n',
      },
      ['.kotlin'],
    ],
    [{ 'settings.gradle': 'pluginManagement { plugins { id "io.quarkus" } }\n' }, ['.quarkus']],
    [
      {
        'android/settings.gradle': '',
        'android/gradle/libs.versions.toml': '[plugins]\nk = { id = "org.jetbrains.kotlin.jvm" }\n',
      },
      ['android/.kotlin'],
    ],
    [{ 'pom.xml': '<artifactId>quarkus-maven-plugin</artifactId>\n' }, ['.quarkus']],
    [{ 'buildSrc/build.gradle.kts': 'plugins {\n  `kotlin-dsl`\n}\n' }, ['buildSrc/.kotlin']],
    [{ 'build.gradle': "apply plugin: 'kotlin-android'\n" }, ['.kotlin']],
    [{ 'build.gradle.kts': 'apply(plugin = "io.quarkus")\n' }, ['.quarkus']],
    [{ 'build.gradle.kts': 'apply { plugin("io.quarkus") }\n' }, ['.quarkus']],
    [{ 'build.gradle.kts': 'plugins.apply("io.quarkus")\n' }, ['.quarkus']],
    [{ 'build.gradle.kts': 'pluginManager.apply("io.quarkus")\n' }, ['.quarkus']],
    [{ 'build.gradle': 'apply(plugin: "io.quarkus")\n' }, ['.quarkus']],
    [{ 'build.gradle': 'apply { plugin "io.quarkus" }\n' }, ['.quarkus']],
    [{ 'build.gradle': 'project.plugins.apply "io.quarkus"\n' }, ['.quarkus']],
    [{ 'build.gradle.kts': 'classpath(kotlin("gradle-plugin"))\n' }, ['.kotlin']],
    [
      { 'build.gradle.kts': 'classpath("org.jetbrains.kotlin:kotlin-gradle-plugin")\n' },
      ['.kotlin'],
    ],
    [
      { 'build.gradle': 'classpath "org.jetbrains.kotlin:kotlin-gradle-plugin:$kotlinVersion"\n' },
      ['.kotlin'],
    ],
    [
      { 'build.gradle': 'classpath "org.jetbrains.kotlin:kotlin-gradle-plugin:2.0"\n' },
      ['.kotlin'],
    ],
    [
      { 'build.gradle': 'exclude "**/*.x"\nplugins { id "io.quarkus" }\nexclude "a*/"\n' },
      ['.quarkus'],
    ],
    [{ 'libs.versions.toml': '[plugins]\nq = "io.quarkus:3.1" # used\n' }, ['.quarkus']],
    [
      {
        'libs.versions.toml': '[libraries]\nk = "org.jetbrains.kotlin:kotlin-gradle-plugin:2.1"\n',
      },
      ['.kotlin'],
    ],
    [
      {
        'libs.versions.toml':
          '[libraries]\nk = { module = "org.jetbrains.kotlin:kotlin-gradle-plugin" }\n',
      },
      ['.kotlin'],
    ],
    [
      {
        'libs.versions.toml':
          '[libraries]\nk = { group = "org.jetbrains.kotlin", name = "kotlin-gradle-plugin" }\n',
      },
      ['.kotlin'],
    ],
    [{ 'build.gradle.kts': 'plugins { id("io.quarkus") }\n' }, ['.quarkus']],
    [
      { 'libs.versions.toml': '[plugins]\nx = { id = "com.example.x", version.ref = "kotlin" }\n' },
      [],
    ],
    [{ 'libs.versions.toml': '[plugins]\nx = { id = "com.example.x", version = "kotlin" }\n' }, []],
    [{ 'build.gradle': 'plugins { id "org.jetbrains.kotlin.${target}" }\n' }, []],
    [{ 'build.gradle': 'pluginManager.apply("org.jetbrains.kotlin." + target)\n' }, []],
    [{ 'build.gradle.kts': 'plugins { java }\nval name = kotlin("stdlib")\n' }, []],
    [{ 'build.gradle': 'plugins { /* id "io.quarkus" */ java }\n' }, []],
    [{ 'build.gradle': `println 'plugins { id "io.quarkus" }'\n` }, []],
    [{ 'settings.gradle.kts': 'plugins { configure { id("io.quarkus") } }\n' }, []],
    [
      { 'build.gradle.kts': 'compileOnly("org.jetbrains.kotlin:kotlin-gradle-plugin-api:2.1")\n' },
      [],
    ],
    // The plugin for Maven leaves nothing, and neither does a comment.
    [
      {
        'pom.xml':
          '<groupId>org.jetbrains.kotlin</groupId>\n<!-- <artifactId>quarkus-maven-plugin</artifactId> -->\n',
      },
      [],
    ],
    [{ 'build.gradle': '// kotlin("jvm")\n/* io.quarkus */\nurl "https://x.example"\n' }, []],
    // A comment behind a line, a library, and a helper for libraries that has the name of the plugin.
    [
      {
        'gradle/libs.versions.toml':
          '[versions]\ns = "2.1" # org.jetbrains.kotlin.jvm or io.quarkus later\n',
      },
      [],
    ],
    [
      {
        'gradle/libs.versions.toml': '[libraries]\nk = "org.jetbrains.kotlin:kotlin-stdlib:1.9"\n',
      },
      [],
    ],
    [
      {
        'build.gradle':
          'dependencies { implementation "org.jetbrains.kotlin:kotlin-stdlib:1.9.23" }\n',
      },
      [],
    ],
    [
      {
        'build.gradle.kts': 'plugins { java }\ndependencies { implementation(kotlin("stdlib")) }\n',
      },
      [],
    ],
    [{ 'pom.xml': '<groupId>io.quarkus</groupId><artifactId>quarkus-core</artifactId>\n' }, []],
  ] as [Record<string, string>, string[]][]) {
    const paths = new Set(Object.keys(files));
    const found = [...paths].flatMap((path) =>
      buildFolders(path, paths, (at) => files[at] ?? null),
    );
    assert.deepEqual(found, places, JSON.stringify(files));
  }
  const one = project(t, { ...go, 'app/build.gradle.kts': kotlin, 'settings.gradle.kts': '' });
  assert.deepEqual(
    (
      await one.init(
        '--test-command',
        'go test -json ./...',
        '--test-format',
        'go-json',
        '--test-reports',
        'stdout',
      )
    ).answer.gitignore.lines,
    ['.kotlin/'],
  );
  commitAll(one.folder, {});
  // With a file in it, since a folder without any is no entry in the first place.
  mkdirSync(join(one.folder, '.kotlin', 'sessions'), { recursive: true });
  writeFileSync(join(one.folder, '.kotlin', 'sessions', 'one'), '');
  assert.deepEqual(await beside(one), []);
  // A build folder of Meson has the name that somebody gave it. A line for it holds in the root only.
  const meson = project(t, { ...go, 'sub/x.c': '' });
  for (const folder of ['out', 'sub/build dir']) {
    leave(meson, folder);
    mkdirSync(join(meson.folder, folder, 'meson-private'));
    writeFileSync(join(meson.folder, folder, 'meson-private', 'coredata.dat'), '');
  }
  assert.deepEqual((await meson.init()).answer.gitignore.lines, ['/out/', 'sub/build dir/']);
  commitAll(meson.folder, {});
  assert.deepEqual(await beside(meson), []);
});

test('what belongs to one person or one computer gets a line where it lies', async (t) => {
  const one = project(t, { ...plain, 'py/src/a.py': '', 'vendor/assets/a.css': '' });
  const add = (path: string) => {
    mkdirSync(dirname(join(one.folder, path)), { recursive: true });
    writeFileSync(join(one.folder, path), 'x\n');
  };
  const lying = [
    '.bundle/config',
    '.claude/agent-memory-local/a.md',
    '.claude/scheduled_tasks.lock',
    'CLAUDE.local.md',
    'py/src/a.egg-info/PKG-INFO',
    'vendor/bundle/ruby/a.rb',
  ];
  for (const path of lying) add(path);
  assert.deepEqual((await one.init()).answer.gitignore, {
    lines: [
      '**/.claude/settings.local.json',
      '*.egg-info/',
      '.claude/agent-memory-local/',
      '.claude/scheduled_tasks.lock',
      '/.bundle/',
      '/CLAUDE.local.md',
      'vendor/bundle/',
    ],
    written: true,
  });
  commitAll(one.folder, {});
  assert.deepEqual(await beside(one), []);
  add('py/src/.bundle/new.rb');
  add('py/src/CLAUDE.local.md');
  assert.equal(
    git(one.folder, ['status', '--porcelain', '--untracked-files=all']),
    '?? py/src/.bundle/new.rb\n?? py/src/CLAUDE.local.md',
  );
  // Without anything else in `vendor/` Git lists it as a whole. The line for the folder in it is enough, and one
  // for all of it would hide what is to come.
  const gem = project(t, go);
  mkdirSync(join(gem.folder, 'vendor', 'bundle'), { recursive: true });
  writeFileSync(join(gem.folder, 'vendor', 'bundle', 'a.rb'), '');
  const { lines, open } = (await gem.init()).answer.gitignore;
  assert.deepEqual([lines, open], [['vendor/bundle/'], undefined]);
  commitAll(gem.folder, {});
  assert.deepEqual(await beside(gem), []);
  // A committed one is the decision of the project.
  const kept = project(t, { ...go, '.bundle/config': 'x\n', 'vendor/bundle/a.rb': '' });
  assert.equal((await kept.init()).answer.gitignore, undefined);
});

test('nothing is added that the project has decided already', async (t) => {
  const uses: Files = { ...go, 'api/pytest.ini': '[pytest]\n' };
  const covered = project(t, { ...uses, 'api/.gitignore': '.pytest_cache\n' });
  assert.equal((await covered.init()).answer.gitignore, undefined);
  // A line would cover a file that is tracked.
  const kept = project(t, { ...uses, 'api/.pytest_cache/keep': '' });
  assert.equal((await kept.init()).answer.gitignore, undefined);
  // The list of one person and the one of this clone are no rules of the project.
  const own = project(t, uses);
  writeFileSync(join(own.folder, '.git', 'info', 'exclude'), '.pytest_cache/\n');
  assert.deepEqual((await own.init()).answer.gitignore.lines, ['.pytest_cache/']);
  // Which rules hide the folder itself, asked before it is there. The same rule decides once it is.
  const hooks = husky(
    { prepare: 'husky && husky web/.husky' },
    { '.husky/pre-commit': '', 'web/.husky/pre-commit': '' },
  );
  for (const [rule, lines] of [
    ['_', undefined],
    ['**/.husky/_/', undefined],
    ['.husky/*\n!.husky/pre-commit\nweb/.husky/**\n!web/.husky/pre-commit', undefined],
    ['/.husky/_\n/web/.husky/_', undefined],
    ['.husky/_/*\nweb/.husky/_/', ['.husky/_/']],
    ['.husky/_/**\nweb/.husky/_/', ['.husky/_/']],
    ['web/.husky/_/\n!*', ['.husky/_/', 'web/.husky/_/']],
    // `**` can stand for more than one folder, and a name can match just one file.
    ['**/.husky/_/*', ['.husky/_/', 'web/.husky/_/']],
    ['x\ncontent\n.gitignore', ['.husky/_/', 'web/.husky/_/']],
    ['web/', ['.husky/_/']],
  ] as const) {
    const one = project(t, { ...hooks, '.gitignore': `${rule}\n` });
    assert.deepEqual((await one.init()).answer.gitignore?.lines, lines, rule);
    commitAll(one.folder, {});
    leave(one, '.husky/_', 'web/.husky/_');
    assert.deepEqual(await beside(one), [], rule);
  }
  // More folders than one command line takes.
  const many = Object.fromEntries(
    Array.from({ length: 230 }, (_, n) => [`${'long'.repeat(35)}${n}/conftest.py`, '']),
  );
  const rule = { '.gitignore': '.pytest_cache/\n' };
  assert.equal((await project(t, { ...go, ...many, ...rule }).init()).answer.gitignore, undefined);
});

test('setup says where a verification stops also with the lines', async (t) => {
  // A closer rule takes the folder back in, for one of the two.
  const uses: Files = {
    ...go,
    'api/pytest.ini': '[pytest]\n',
    'api/.gitignore': '!.pytest_cache/\n',
  };
  const closer = project(t, { ...uses, 'web/pytest.ini': '[pytest]\n' });
  const open = [
    { folder: 'api/.pytest_cache/', reason: 'a rule in api/.gitignore takes it back in' },
  ];
  assert.deepEqual((await closer.init()).answer.gitignore, {
    lines: ['.pytest_cache/'],
    written: true,
    open,
  });
  assert.match(
    closer.shown(),
    /stops at api\/\.pytest_cache\/ once its tool has run: a rule in api/u,
  );
  commitAll(closer.folder, {});
  leave(closer, 'api/.pytest_cache', 'web/.pytest_cache');
  assert.deepEqual(await beside(closer), ['api/.pytest_cache/']);
  // Setup never writes a line that helps nobody, and a second one says the same.
  const alone = project(t, uses);
  for (const again of [false, true]) {
    const { answer } = await alone.init();
    assert.deepEqual(answer.gitignore, { lines: [], written: false, open });
    assert.equal(answer.changed.includes('.gitignore'), false, String(again));
    commitAll(alone.folder, { again: String(again) });
  }
  // The one line would cover a file that is tracked elsewhere.
  const kept = project(t, { ...go, 'api/uv.lock': '', 'old/.venv/keep': '' });
  assert.deepEqual((await kept.init()).answer.gitignore, {
    lines: [],
    written: false,
    open: [{ folder: 'api/.venv/', reason: 'the project tracks a file that the line would cover' }],
  });
  // Before the first hook Git lists the whole folder. The line helps all the same.
  const bare = project(t, husky({ prepare: 'husky' }));
  // The list of this clone is no rule of the project, also for a folder that Git does not list itself.
  writeFileSync(join(bare.folder, '.git', 'info', 'exclude'), '.husky/_/\n');
  // Setup asks Git in a folder of its own and takes it away again.
  const own = mkdtempSync(join(tmpdir(), 'own-'));
  const names = ['TEMP', 'TMP', 'TMPDIR'];
  const previous = names.map((name) => process.env[name]);
  for (const name of names) process.env[name] = own;
  const first = (await bare.init()).answer.gitignore;
  const left = readdirSync(own);
  names.forEach((name, at) => {
    if (previous[at] === undefined) delete process.env[name];
    else process.env[name] = previous[at];
  });
  rmSync(own, { recursive: true });
  assert.deepEqual(left, []);
  assert.deepEqual(first.lines, ['.husky/_/']);
  assert.equal(first.open, undefined);
  assert.doesNotMatch(bare.shown(), /stops at/u);
  commitAll(bare.folder, {});
  const second = (await bare.init()).answer;
  assert.deepEqual([second.changed, second.gitignore], [[], undefined]);
  leave(bare, '.husky/_');
  assert.deepEqual(await beside(bare), []);
  commitAll(bare.folder, { '.husky/pre-commit': '' });
  assert.deepEqual(await beside(bare), []);
});

test('an unusual .gitignore stays whole, or somebody gets the line to add', async (t) => {
  const files = husky({ prepare: 'husky' }, { '.husky/pre-commit': '' });
  for (const [before, after] of [
    ['', '.husky/_/\n'],
    ['node_modules', 'node_modules\n.husky/_/\n'],
    ['a\r\nb\r\n', 'a\r\nb\r\n.husky/_/\r\n'],
    ['a\r\nb', 'a\r\nb\r\n.husky/_/\r\n'],
    ['.husky/_/\n!.husky/_/\n', '.husky/_/\n!.husky/_/\n.husky/_/\n'],
  ] as const) {
    const one = project(t, { ...files, '.gitignore': before });
    assert.equal((await one.init()).exit, EXIT.passed);
    assert.equal(rules(one), after);
    git(one.folder, ['add', '.gitignore']);
    assert.match(git(one.folder, ['check-ignore', '--verbose', '.husky/_/x']), /^\.gitignore:/u);
  }
  // Bytes that are no UTF-8 stay as they are.
  const latin = project(t, files);
  writeFileSync(join(latin.folder, '.gitignore'), Buffer.from([0x23, 0xe4, 0x0a]));
  commitAll(latin.folder, {});
  await latin.init();
  assert.deepEqual(
    readFileSync(join(latin.folder, '.gitignore')),
    Buffer.concat([Buffer.from([0x23, 0xe4, 0x0a]), Buffer.from('.husky/_/\n')]),
  );

  const byHand = async (change: (file: string) => void, reason: RegExp, commit = true) => {
    const one = project(t, files);
    const file = join(one.folder, '.gitignore');
    change(file);
    if (commit) commitAll(one.folder, {});
    const before = readFileSync(file);
    const { exit, answer } = await one.init();
    assert.equal(exit, EXIT.passed, JSON.stringify(answer));
    assert.deepEqual(answer.gitignore, { lines: ['.husky/_/'], written: false });
    assert.equal(answer.changed.includes('.gitignore'), false);
    const said = one.shown();
    assert.match(said, reason);
    assert.match(said, /Add there and commit: \.husky\/_\/\./u);
    assert.deepEqual(readFileSync(file), before);
    chmodSync(file, 0o644);
  };
  await byHand((file) => writeFileSync(file, 'mine\n'), /it has uncommitted changes/u, false);
  await byHand((file) => writeFileSync(file, Buffer.from('a\n', 'utf16le')), /its encoding/u);
  await byHand((file) => {
    writeFileSync(join(dirname(file), 'rules'), 'a\n');
    linkSync(join(dirname(file), 'rules'), file);
  }, /no ordinary file/u);
  if (process.getuid?.() !== 0)
    await byHand((file) => {
      writeFileSync(file, 'a\n');
      chmodSync(file, 0o444);
    }, /it cannot be written/u);
  // A user of Windows needs a right of its own for a link to a file.
  if (process.platform !== 'win32')
    await byHand((file) => {
      writeFileSync(join(dirname(file), 'rules'), 'a\n');
      symlinkSync('rules', file);
    }, /it is a link/u);
});

test('setup never suggests ignoring or deleting a hidden folder holding a worktree', async (t) => {
  const one = project(t, go);
  leave(one, '.worktrees');
  git(one.folder, ['worktree', 'add', '--quiet', '--detach', '.worktrees/next', 'HEAD']);
  const { answer } = await one.init();
  assert.deepEqual(answer.gitignore?.lines, []);
  const note = one
    .shown()
    .split('\n')
    .find((line) => line.includes('.worktrees/'));
  assert.ok(note);
  assert.match(note, /git worktree list/u);
  assert.doesNotMatch(note, /add it|delete it/iu);
});

test('setup names a folder that hides itself but adds no line for an unknown tool', async (t) => {
  const one = project(t, { ...go, 'api/main.go': '', '.gitignore': 'covered/\n' });
  const hidden = ['.toolcache', 'api/cache privé'];
  leave(one, ...hidden, '.pytest_cache', 'covered', '.bundle', 'vendor', 'vendor/bundle');
  mkdirSync(join(one.folder, 'empty'));
  mkdirSync(join(one.folder, 'work'));
  writeFileSync(join(one.folder, 'work', '.gitignore'), '.gitignore\n');
  writeFileSync(join(one.folder, 'work', 'draft'), '');
  git(one.folder, ['worktree', 'add', '--quiet', '--detach', 'linked', 'HEAD']);
  writeFileSync(join(one.folder, 'linked', '.gitignore'), '*\n');

  const { exit, answer } = await one.init();
  assert.equal(exit, EXIT.passed);
  assert.deepEqual(answer.gitignore, {
    lines: ['.pytest_cache/', '/.bundle/'],
    written: true,
    open: [
      ...['vendor', ...hidden].map((name) => ({
        folder: name + '/',
        reason: 'it hides itself with a .gitignore of its own',
      })),
    ],
  });
  assert.equal(rules(one), 'covered/\n.pytest_cache/\n/.bundle/\n');
  const warning = one
    .shown()
    .split('\n')
    .filter((line) => line.includes('hides itself'));
  assert.deepEqual(warning, [
    'A verification stops at vendor/, .toolcache/, api/cache privé/. Such a folder hides itself with a .gitignore of its own, so git status does not show it. Check what it holds first, including any worktrees listed by git worktree list.',
  ]);
  const listed = await beside(one);
  for (const name of ['vendor', ...hidden]) assert.ok(listed.includes(name + '/'));
});

test('a parent of nothing but folders that the commit ignores is a stop only with an ignore file of its own', async (t) => {
  const rule = 'vendor/bundle/\n';
  for (const own of [false, true]) {
    const one = project(t, { ...go, '.gitignore': rule });
    leave(one, 'vendor/bundle');
    if (own) writeFileSync(join(one.folder, 'vendor', '.gitignore'), '*\n');
    const { exit, answer } = await one.init();
    assert.equal(exit, EXIT.passed);
    const open = [{ folder: 'vendor/', reason: 'it hides itself with a .gitignore of its own' }];
    assert.deepEqual(answer.gitignore?.open, own ? open : undefined);
    assert.equal(rules(one), rule);
    // Verification itself names the same.
    assert.deepEqual(
      (await beside(one)).filter((entry) => entry.startsWith('vendor')),
      own ? ['vendor/'] : [],
    );
  }
});

test('setup and the run after it say the same about such a parent', async (t) => {
  for (const own of [false, true]) {
    const { root, host, lines } = makeHost(t);
    const folder = join(root, 'project');
    mkdirSync(folder);
    git(folder, ['init', '--quiet', '--initial-branch', 'main']);
    commitAll(folder, { ...PROJECT, '.gitignore': 'vendor/bundle/\n' });
    mkdirSync(join(folder, 'vendor', 'bundle'), { recursive: true });
    writeFileSync(join(folder, 'vendor', 'bundle', '.gitignore'), '*\n');
    if (own) writeFileSync(join(folder, 'vendor', '.gitignore'), '*\n');
    const terminal = () => ({ show: () => {}, ask: async () => '' });
    const setup = await run(['init', '--repository', folder], { ...host, terminal });
    assert.equal(setup, EXIT.passed, lines.at(-1));
    const open = [{ folder: 'vendor/', reason: 'it hides itself with a .gitignore of its own' }];
    assert.deepEqual(JSON.parse(lines.at(-1)!).gitignore?.open, own ? open : undefined);
    commitAll(folder, {});
    const base = git(folder, ['rev-parse', 'HEAD']);
    commitAll(folder, { 'notes.txt': 'x\n' });
    const verify = ['verify', 'run', '--repository', folder, '--base', base];
    const exit = await run([...verify, '--git', gitPath()], host);
    const { reason, hint } = JSON.parse(lines.at(-1)!);
    if (own)
      assert.deepEqual(
        [exit, reason, hint],
        [EXIT.domainBlocked, 'dirty_tree', cures.untracked(['vendor/'], () => 'hidden')],
      );
    else assert.equal(exit, EXIT.passed, lines.at(-1));
  }
});
