import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findProjects, notingNotRun, type TestsNotRun } from '../src/presets/index.ts';
import { unittestScripts } from '../src/presets/python-unittest.ts';

function account(files: Readonly<Record<string, string>>) {
  const paths = Object.keys(files).sort();
  const read = (path: string) => files[path] ?? null;
  const notRun: TestsNotRun[] = [];
  const projects = notingNotRun(findProjects(paths, read), notRun);
  assert.equal(projects.length, 1);
  assert.equal(projects[0]!.folder, '.');
  const answer = projects[0]!.preset.commands({ paths, read });
  return { answer, notRun };
}

type Files = Readonly<Record<string, string>>;
const CASE =
  'import unittest\n\nclass Sum(unittest.TestCase):\n    def test_sum(self):\n        pass\n';
const uv: Files = {
  'pyproject.toml': '[project]\nname = "sums"\n',
  'uv.lock': 'version = 1\n',
  'tests/__init__.py': '',
  'tests/test_sum.py': CASE,
};
const workflow = (...calls: string[]): Files => ({
  '.github/workflows/test.yml': `on: push\njobs:\n  test:\n    steps:\n${calls.map((call) => `      - run: ${call}\n`).join('')}`,
});

function select(files: Files) {
  return account(files).answer;
}

test('plain pip leaves incomplete TOML addopts to pytest and keeps simple options', () => {
  for (const [options, keep] of [
    ['"""\n--cov=example\n--doctest-modules\n-k fast\n"""', false],
    ["'''\n-k fast\n'''", false],
    ['["-q",', false],
    ['["-ra", "--strict-markers"]', true],
    ['"-q --strict-markers"', true],
  ] as const) {
    const answer = select({
      'pyproject.toml': '[tool.pytest.ini_options]\naddopts = ' + options + '\n',
      'tests/test_sum.py': 'def test_fast(): pass\n',
    });
    assert.ok(typeof answer !== 'string');
    assert.equal(answer.keepAdapter, keep, options);
    if (!keep) assert.ok(answer.commands[0]?.args?.includes('--junitxml={reports}/pytest.xml'));
  }
});

test('plain pip keeps importlib mode in a triple-quoted value closed on one line', () => {
  const answer = select({
    'pyproject.toml': '[tool.pytest.ini_options]\naddopts = """--import-mode=importlib"""\n',
    'tests/a/test_x.py': 'def test_a(): pass\n',
    'tests/b/test_x.py': 'def test_b(): pass\n',
  });
  assert.ok(typeof answer !== 'string', String(answer));
  assert.equal(answer.testFiles, 2);
  assert.equal(answer.commands.length, 1);
});

test('plain pip names a filter in a triple-quoted value closed on one line', () => {
  const answer = select({
    'pyproject.toml': '[tool.pytest.ini_options]\naddopts = """-k fast"""\n',
    'tests/test_sum.py': 'def test_fast(): pass\n',
  });
  assert.ok(typeof answer !== 'string');
  assert.equal(answer.keepAdapter, false);
  assert.deepEqual(answer.notRun, [
    { folder: '.', file: 'pyproject.toml', reason: 'filters tests through addopts (-k "fast")' },
  ]);
});

test('plain pip keeps only pytest selections that the built-in listing can read', () => {
  for (const [options, keep] of [
    ['-ra --strict-markers', true],
    ['-m "not slow"', true],
    ['-k fast', false],
    ['-m "slow or fast"', false],
    ['--doctest-modules', false],
    ['--doctest-glob=*.md', false],
    ['--cov', false],
    ['--cov=example', false],
    ['--cov-report=term', true],
  ] as const) {
    const answer = select({
      'pytest.ini': `[pytest]\naddopts = ${options}\n`,
      'tests/test_sum.py': 'def test_fast(): pass\n',
    });
    assert.ok(typeof answer !== 'string', options);
    assert.equal(answer.keepAdapter, keep, options);
  }

  const mixed = select({
    'pyproject.toml': '[project]\nname = "sample"\n',
    'pytest.ini': '[pytest]\naddopts = -m "not slow"\n',
    'tests/test_sum.py': 'def test_fast(): pass\n',
  });
  assert.ok(typeof mixed !== 'string');
  assert.equal(mixed.keepAdapter, false);
});

test('unittest accounts for nested locked projects before returning', () => {
  const files = {
    ...uv,
    ...workflow('uv run python -m unittest'),
    'api/poetry.lock': '',
    'api/tests/test_more.py': CASE,
  };
  const answer = select(files);
  assert.ok(typeof answer !== 'string');
  assert.equal(answer.commands[0]!.name, 'unittest');
  assert.deepEqual(
    answer.notRun?.map(({ folder, file }) => [folder, file]),
    [['api', 'api/poetry.lock']],
  );
  assert.equal(answer.testFiles, 1);
  const separate = select({ ...files, 'api/manage.py': '', 'api/tests/conftest.py': '' });
  assert.deepEqual(separate, answer);
  const empty = select({ ...uv, ...workflow('uv run python -m unittest'), 'api/uv.lock': '' });
  assert.ok(typeof empty !== 'string');
  assert.equal(empty.notRun, undefined);
});

test('unittest reports selection within a module', () => {
  const files = {
    ...uv,
    'tests/test_sum.py': CASE + '    def test_other(self): self.fail()\n\nclass Other(Sum): pass\n',
  };
  for (const name of ['tests.test_sum.Sum', 'tests.test_sum.Sum.test_sum']) {
    const answer = select({ ...files, ...workflow('python -m unittest ' + name) });
    assert.ok(typeof answer !== 'string');
    assert.equal(answer.commands[0]!.args!.at(-1), name);
    assert.equal(answer.notRun?.[0]?.file, 'tests/test_sum.py');
    assert.ok(answer.notRun[0]!.reason.includes(name));
    const whole = select({
      ...files,
      ...workflow('python -m unittest ' + name + ' tests.test_sum'),
    });
    assert.ok(typeof whole !== 'string');
    assert.equal(whole.notRun, undefined);
  }
});

test('unittest discovery skips non-module filenames even when the glob matches', () => {
  const files = { ...uv, 'tests/test_bad-name.py': CASE };
  const answer = select({ ...files, ...workflow('python -m unittest discover -s tests') });
  assert.ok(typeof answer !== 'string');
  assert.equal(answer.testFiles, 1);
  assert.equal(answer.notRun?.[0]?.file, 'tests/test_bad-name.py');
  const named = select({
    ...files,
    ...workflow('python -m unittest tests/test_bad-name.py tests.test_sum'),
  });
  assert.ok(typeof named !== 'string');
  assert.equal(named.notRun, undefined);
});

test('unittest refuses a changed Makefile or tox working directory', () => {
  const call = 'python -m unittest';
  const changed: Files[] = [
    { Makefile: 'test:\n\tcd tests && ' + call + '\n' },
    { Makefile: '.ONESHELL:\ntest:\n\tcd tests\n\t' + call + '\n' },
    { 'tox.ini': '[testenv]\ncommands = ' + call + '\nchangedir = tests\n' },
    { 'tox.ini': '[testenv]\ncommands = ' + call + '\n[testenv:py]\nchangedir = tests\n' },
    {
      'tox.ini':
        '[testenv]\nchange_dir = {tox_root}/tests\n[testenv:py]\ncommands = ' + call + '\n',
    },
  ];
  for (const file of changed) {
    const answer = select({ ...uv, ...file });
    assert.equal(typeof answer, 'string');
    assert.match(String(answer), /working directory.*--test-command/u);
  }
  const original = select({ ...uv, Makefile: 'test:\n\t' + call + '\n' });
  assert.ok(typeof original !== 'string');
  const unchanged: Files[] = [
    { Makefile: 'test:\n\tcd . && ' + call + '\n' },
    { Makefile: 'test:\n\tcd tests\n\t' + call + '\n' },
    { 'tox.ini': '[testenv]\nchangedir = {toxinidir}\ncommands = ' + call + '\n' },
    { 'tox.ini': '[testenv]\ncommands = ' + call + '\n[other]\nchangedir = tests\n' },
  ];
  for (const file of unchanged) {
    const answer = select({ ...uv, ...file });
    assert.ok(typeof answer !== 'string');
    assert.deepEqual(answer.commands, original.commands);
  }
});

test('nested locks use the declared unittest call and refuse unsupported runners', () => {
  for (const tool of ['uv', 'poetry']) {
    const files = {
      'pyproject.toml': '[project]\nname = "outer"\n',
      ['api/' + tool + '.lock']: '',
      'api/pyproject.toml': '[project]\nname = "api"\n',
      'api/tests/test_sum.py': CASE,
    };
    const { answer } = account({
      ...files,
      'api/Makefile': 'test:\n\tpython -m unittest discover -s tests\n',
    });
    assert.ok(typeof answer !== 'string');
    assert.deepEqual(
      answer.commands.map(({ name, tool, cwd }) => [name, tool, cwd]),
      [['unittest', tool, 'api']],
    );
    assert.deepEqual(answer.commands[0]!.args!.slice(-3), ['discover', '-s', 'tests']);
    assert.ok(answer.notes?.some((note) => note.includes('api/.config/temrax-unittest.py')));
    assert.match(String(account(files).answer), /api.*without pytest declared/u);
    assert.match(String(account({ ...files, 'api/manage.py': '' }).answer), /api.*Django/u);
    const declared = account({ ...files, 'api/pytest.ini': '[pytest]\n' }).answer;
    assert.ok(typeof declared !== 'string');
    assert.equal(declared.commands[0]!.name, 'pytest');
  }
});

test('nested commands keep the workflow path across multiple locks', () => {
  const answer = select({
    'pyproject.toml': '',
    'service/uv.lock': '',
    'service/api/poetry.lock': '',
    'service/api/test_sum.py': CASE,
    ...workflow('cd service/api && python -m unittest -k sum'),
  });
  assert.ok(typeof answer !== 'string');
  assert.equal(answer.commands[0]!.cwd, 'service/api');
  assert.equal(answer.notRun?.[0]?.folder, 'service/api');
  assert.equal(answer.notRun?.[0]?.file, '.github/workflows/test.yml');
});

test('nested pytest reports testpaths and addopts exclusions like the root', () => {
  const files = {
    'uv.lock': '',
    'pytest.ini': '[pytest]\ntestpaths = tests\naddopts = -k fast\n',
    'tests/test_fast.py': 'def test_fast(): pass\n',
    'other/test_slow.py': 'def test_slow(): pass\n',
  };
  const root = account(files).answer;
  assert.ok(typeof root !== 'string');
  assert.equal(root.notRun?.length, 2);
  const nested = account({
    'pyproject.toml': '',
    ...Object.fromEntries(Object.entries(files).map(([path, text]) => ['api/' + path, text])),
  }).answer;
  assert.ok(typeof nested !== 'string');
  assert.deepEqual(
    nested.notRun,
    root.notRun.map(({ folder, file, reason }) => ({
      folder: folder === '.' ? 'api' : 'api/' + folder,
      file: 'api/' + file,
      reason,
    })),
  );
  assert.equal(nested.testFiles, 1);
  assert.deepEqual(nested.commands, [{ ...root.commands[0], cwd: 'api' }]);
});

test('pytest reports addopts --ignore relative to the nested command', () => {
  const select = (option: string) =>
    account({
      'pytest.ini': '[pytest]\n',
      'sub/uv.lock': 'version = 1\n',
      'sub/pytest.ini': `[pytest]\naddopts = ${option}\n`,
      'sub/tests/slow/test_a.py': 'def test_a(): pass\n',
      'sub/tests/slow/test_b.py': 'def test_b(): pass\n',
      'sub/tests/slower/test_c.py': 'def test_c(): pass\n',
    });
  const all = select('');
  assert.ok(typeof all.answer !== 'string');
  assert.deepEqual(all.notRun, []);
  for (const option of ['--ignore=tests/slow', '--ignore ./tests/slow/']) {
    const { answer, notRun } = select(option);
    assert.ok(typeof answer !== 'string');
    assert.equal(answer.testFiles, 1);
    assert.deepEqual(answer.commands, all.answer.commands);
    assert.deepEqual(notRun, [
      {
        technology: 'Python',
        folder: 'sub/tests/slow',
        file: 'sub/pytest.ini',
        reason: 'excludes this folder through --ignore in addopts',
      },
    ]);
  }
});

test('pytest reports a single ignored file without excluding its siblings', () => {
  const { answer, notRun } = account({
    'pyproject.toml': '[tool.pytest.ini_options]\naddopts = ["--ignore", "tests/test_slow.py"]\n',
    'tests/test_slow.py': 'def test_slow(): pass\n',
    'tests/test_fast.py': 'def test_fast(): pass\n',
  });
  assert.ok(typeof answer !== 'string');
  assert.equal(answer.testFiles, 1);
  assert.equal(notRun.length, 1);
  assert.match(notRun[0]!.reason, /test_slow\.py.*--ignore/u);
});

test('pytest testpaths globs cover matching files and descendants of matching folders', () => {
  for (const pattern of ['tests/*', 'tests/**/test_?.py']) {
    const { answer, notRun } = account({
      'pyproject.toml': `[tool.pytest.ini_options]\ntestpaths = ["${pattern}"]\n`,
      'tests/one/test_a.py': 'def test_a(): pass\n',
      'tests/two/deep/test_b.py': 'def test_b(): pass\n',
      'other/test_c.py': 'def test_c(): pass\n',
    });
    assert.ok(typeof answer !== 'string');
    assert.equal(answer.testFiles, 2);
    assert.deepEqual(
      notRun.map((entry) => entry.folder),
      ['other'],
    );
  }
});

test('pytest treats glob-selected suites like explicitly listed directories', () => {
  for (const prefix of ['', 'sub/']) {
    const select = (paths: string) =>
      account({
        'pytest.ini': '[pytest]\n',
        [`${prefix}uv.lock`]: 'version = 1\n',
        [`${prefix}pytest.ini`]: `[pytest]\ntestpaths = ${paths}\n`,
        [`${prefix}tests/unit/test_a.py`]: 'def test_a(): pass\n',
        [`${prefix}tests/integration/test_b.py`]: 'def test_b(): pass\n',
      });
    const listed = select('tests/unit tests/integration');
    assert.ok(typeof listed.answer !== 'string');
    assert.equal(listed.answer.commands.length, 1);
    assert.deepEqual(listed.notRun, []);
    assert.deepEqual(select('tests/*'), listed);
    assert.match(String(select('tests').answer), /keep suites apart/u);
  }
});

test('generated unittest helper script links to the full Temrax documentation URL', () => {
  const answer = account({
    'pyproject.toml': '[project]\nname = "demo"\n',
    'uv.lock': 'version = 1\n',
    'README.md': 'Run `python -m unittest discover -s tests`.\n',
    'tests/test_demo.py': 'import unittest\n',
  });
  assert.ok(typeof answer.answer !== 'string');
  const script =
    unittestScripts(answer.answer.commands).find((file) => file.name.endsWith('temrax-unittest.py'))
      ?.text ?? '';
  assert.match(
    script,
    /https:\/\/github\.com\/temrax\/temrax\/blob\/main\/docs\/technologies\/python\.md/u,
  );
  assert.doesNotMatch(script, /\(docs\/technologies\/python\.md\)/u);
});
