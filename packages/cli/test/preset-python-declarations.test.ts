import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandWords } from '../src/commands/command-line.ts';
import { commands, pytestPathFilter } from '../src/presets/python.ts';

function project(files: Record<string, string>) {
  return { paths: Object.keys(files).sort(), read: (path: string) => files[path] ?? null };
}

function runner(file: string, declaration: string) {
  const answer = commands(
    project({
      'uv.lock': 'version = 1',
      'pyproject.toml': `[project]\nname="calc"\nversion="1"\n${declaration}\n`,
      Makefile: 'test:\n\tpython -m unittest discover\n',
      [file]: 'import unittest\nclass Calc(unittest.TestCase):\n    def test_ok(self): pass\n',
    }),
  );
  assert.ok(typeof answer !== 'string', String(answer));
  return answer.commands.map((command) => command.name);
}

for (const file of ['tests.py', 'testMath.py', 'test_math.py']) {
  test(`a pytest comment leaves unittest discovery in charge of ${file}`, () => {
    assert.deepEqual(runner(file, ''), ['unittest']);
    assert.deepEqual(runner(file, '# pytest'), ['unittest']);
    assert.deepEqual(runner(file, 'dependencies = [] # pytest'), ['unittest']);
  });
}

test('a pytest dependency after a quoted hash still selects pytest', () => {
  assert.deepEqual(
    runner('test_math.py', 'dependencies = ["other @ file:other#egg=other", "pytest"]'),
    ['pytest'],
  );
});

for (const folder of ['myapp', 'my app']) {
  test(`TOML testpaths selects the whole directory "${folder}/tests"`, () => {
    const file = `${folder}/tests/test_ok.py`;
    const input = project({
      'pyproject.toml': `[tool.pytest.ini_options]\ntestpaths=["${folder}/tests"]\n`,
      [file]: 'def test_ok(): pass\n',
    });
    const answer = commands(input);
    assert.ok(typeof answer !== 'string', String(answer));
    assert.equal(answer.testFiles, 1);
    const includes = pytestPathFilter(new Set(input.paths), input.read, '.');
    assert.equal(includes(file), true);
    assert.equal(includes('my/test_other.py'), false);
    assert.equal(includes('app/tests/test_other.py'), false);
  });
}

function toxRefusal(first: string, second = '--ds=two.settings') {
  const input = project({
    'pyproject.toml': '[project]\nname="calc"\nversion="1"\ndependencies=["pytest"]\n',
    'poetry.lock': '',
    'test_ok.py': 'def test_ok(): pass\n',
    'one/settings.py': '',
    'two/settings.py': '',
    'tox.ini': `[tox]
envlist=a,b
[settings]
django=one.settings
[testenv]
deps=pytest-django
commands =
    a: pytest ${first}
    b: pytest ${second}
`,
  });
  const answer = commands({
    ...input,
    repository: {
      folder: 'api',
      paths: input.paths.map((path) => `api/${path}`),
      read: (path) => input.read(path.slice(4)),
    },
  });
  assert.ok(typeof answer === 'string');
  return answer;
}

test('the nested Poetry example retains the literal settings and ignore path together', () => {
  const message = toxRefusal('--ds=one.settings --ignore=tests/slow');
  const example = message.match(/--test-command .*?(?=\.$)/u)?.[0];
  assert.ok(example, message);
  const options = commandWords(example);
  assert.ok(options);
  assert.deepEqual(options.slice(-2), ['--test-folder', 'api']);
  assert.deepEqual(commandWords(options[1]!)?.slice(0, 8), [
    'poetry',
    'run',
    'python',
    '-B',
    '-m',
    'pytest',
    '--ds=one.settings',
    '--ignore=tests/slow',
  ]);
});

test('an unresolved tox factor prevents a command example even beside a literal factor', () => {
  for (const message of [
    toxRefusal('--ds={[settings]django}'),
    toxRefusal('--ds=one.settings', '--ds two.settings --ignore {env:SLOW}'),
  ]) {
    assert.match(message, /tox\.ini/u);
    assert.doesNotMatch(message, /--test-command/u);
    assert.match(message, /substitution/u);
  }
});
