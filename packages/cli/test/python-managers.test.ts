import assert from 'node:assert/strict';
import { posix } from 'node:path';
import { test } from 'node:test';
import { commandWords } from '../src/commands/command-line.ts';
import { COMMAND_OPTIONS, namedCommands } from '../src/commands/setup.ts';
import { parseOptions } from '../src/options.ts';
import { findProjects, notingNotRun } from '../src/presets/index.ts';
import { commands, isCondaPythonEnv } from '../src/presets/python.ts';

type Files = Readonly<Record<string, string>>;
const select = (files: Files) =>
  commands({ paths: Object.keys(files).sort(), read: (path) => files[path] ?? null });
const unit = 'from unittest import TestCase\nclass Math(TestCase):\n    def test_sum(self): pass\n';
const simple = 'def test_sum(): pass\n';

for (const manager of ['uv', 'poetry']) {
  for (const prefix of ['', 'api/']) {
    test(`${manager} discovers unittest modules in ${prefix || '.'} independently of pytest`, () => {
      for (const file of ['tests.py', 'testMath.py']) {
        const files = {
          'pyproject.toml': '',
          [prefix + manager + '.lock']: '',
          [prefix + file]: unit,
        };
        const run = (pattern: string) =>
          select({ ...files, [prefix + 'README.md']: 'python -m unittest discover' + pattern });
        assert.match(String(run(' -p other*.py')), /without pytest declared/u);
        const answer = run('');
        assert.ok(typeof answer !== 'string', String(answer));
        const [command] = answer.commands;
        assert.equal(command?.name, 'unittest');
        assert.equal(command.tool, manager);
        assert.equal(command.cwd ?? '.', prefix ? 'api' : '.');
        assert.equal(answer.testFiles, 1);
        assert.equal(answer.notRun, undefined);
      }
    });
  }
}

test('unittest counts only loaded modules and pytest keeps its own patterns', () => {
  const files = {
    'uv.lock': '',
    'test_sum.py': unit,
    'testMath.py': unit,
    'tests.py': unit,
    'README.md': 'python -m unittest discover -p testM*.py',
  };
  const answer = select(files);
  assert.ok(typeof answer !== 'string');
  assert.equal(answer.testFiles, 1);
  assert.deepEqual(
    answer.notRun?.map(({ file }) => file),
    ['test_sum.py'],
  );
  const declared = select({ ...files, 'pytest.ini': '[pytest]' });
  assert.ok(typeof declared !== 'string');
  assert.equal(declared.commands[0]?.name, 'pytest');
  assert.equal(declared.testFiles, 1);
  assert.deepEqual(
    declared.notRun?.map(({ file }) => file),
    ['testMath.py', 'tests.py'],
  );
});

function refusal(files: Files): string {
  const paths = Object.keys(files).sort();
  const projects = notingNotRun(findProjects(paths), []);
  assert.equal(projects.length, 1);
  const { folder, preset } = projects[0]!;
  const message = preset.commands({
    paths: paths.map((path) => posix.relative(folder, path)),
    read: (path) => files[posix.join(folder, path)] ?? null,
  });
  assert.equal(typeof message, 'string');
  return String(message);
}

function copyExample(files: Files) {
  const message = refusal(files);
  const example = /--test-command .*?(?=\.$)/u.exec(message)?.[0];
  assert.ok(example, message);
  const words = commandWords(example);
  assert.ok(words, example);
  const setup = namedCommands(parseOptions(words, COMMAND_OPTIONS), {
    committed: true,
    paths: Object.keys(files).sort(),
  });
  assert.ok(setup?.commands[0]);
  return setup.commands[0];
}

test('a copied pytest suite keeps the complete path as one argument', () => {
  const command = copyExample({
    'pyproject.toml': '',
    'my app/tests/unit/test_sum.py': simple,
    'my app/tests/integration/test_sum.py': simple,
  });
  assert.equal(command.cwd, undefined);
  assert.deepEqual(command.args!.slice(command.args!.indexOf('pytest') + 1, -3), [
    'my app/tests/unit',
  ]);
});

for (const manager of ['uv', 'poetry']) {
  test(`a copied ${manager} suite path is relative to the project folder`, () => {
    const command = copyExample({
      [`my api/${manager}.lock`]: '',
      'my api/pyproject.toml': '[project]\ndependencies = ["pytest"]',
      "my api/app's tests/tests/unit/test_sum.py": simple,
      "my api/app's tests/tests/integration/test_db.py": simple,
    });
    assert.equal(command.tool, manager);
    assert.equal(command.cwd, 'my api');
    assert.equal(command.args![command.args!.indexOf('pytest') + 1], "app's tests/tests/unit");
  });

  test(`a ${manager} tox refusal names both runs and prints no command for one of them`, () => {
    const files = {
      'my api/pyproject.toml': '[project]\ndependencies = ["pytest"]',
      [`my api/${manager}.lock`]: '',
      'my api/test_sum.py': simple,
      'my api/tox.ini':
        '[testenv]\ncommands =\n    a: pytest --ds=one --ignore="slow tests"\n    b: pytest --ds=two',
    };
    for (const project of [files, { ...files, 'pyproject.toml': '' }]) {
      const message = refusal(project);
      assert.match(message, /a: --ds=one --ignore=slow tests; b: --ds=two/u);
      assert.match(message, /Name one command that runs them all/u);
      assert.doesNotMatch(message, /--test-command "/u);
    }
  });
}

test('Conda needs a direct Python dependency', () => {
  for (const items of [
    '\n  - pip:\n      - wheel',
    '\n  - pip:\n      - python',
    '\n- backend:\n  - python',
    ' [pip, {pip: [wheel, python]}]',
  ]) {
    assert.equal(isCondaPythonEnv('dependencies:' + items), false, items);
  }
  for (const items of [
    '\n  - pip:\n      - wheel\n  - conda-forge::python=3.12',
    '\n- "python >=3.10"',
    ' [pip, python=3.12]',
  ]) {
    assert.equal(isCondaPythonEnv('dependencies:' + items), true, items);
  }
});

test('Hatch passes -B to Python and explains how to prepare pytest', () => {
  const files = {
    'pyproject.toml': '[tool.hatch.envs.default]\ndependencies = ["pytest"]\n',
    'test_sum.py': simple,
  };
  const answer = select(files);
  assert.ok(typeof answer !== 'string');
  const [command] = answer.commands;
  assert.equal(command?.tool, 'hatch');
  assert.deepEqual(command.args!.slice(0, 5), ['run', 'python', '-B', '-m', 'pytest']);
  assert.match(answer.notes?.join(' ') ?? '', /hatch.*pytest/iu);
  const example = copyExample({
    ...files,
    'tests/integration/test_db.py': simple,
    'tests/unit/test_sum.py': simple,
  });
  assert.deepEqual(example.args!.slice(0, 5), command.args!.slice(0, 5));
  const backend = select({
    ...files,
    'pyproject.toml': '[build-system]\nbuild-backend = "hatchling.build"',
  });
  assert.ok(typeof backend !== 'string');
  assert.equal(backend.keepAdapter, true);
  assert.equal(backend.notes, undefined);
});
