import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commands, isCondaPythonEnv } from '../src/presets/python.ts';

const tests = {
  'tests/unit/test_sum.py': 'def test_sum(): pass\n',
  'tests/slow/test_tax.py': 'def test_tax(): pass\n',
};

function select(files: Record<string, string>) {
  const result = commands({
    paths: Object.keys(files).sort(),
    read: (path) => files[path] ?? null,
  });
  assert.ok(typeof result !== 'string', String(result));
  return result;
}

function suite(settings: string, args = 'tests/unit') {
  return select({
    ...tests,
    'manual/en/intro.md': '>>> 2 + 2\n4\n',
    'pytest.ini': '[pytest]\naddopts = --doctest-glob=*.md' + settings,
    Makefile: `test:\n\tpytest ${args}\n`,
  });
}

test('command paths replace testpaths and report omitted tests and doctests', () => {
  const result = suite('\ntestpaths = tests manual');
  assert.equal(result.testFiles, 1);
  assert.ok(result.commands[0]?.args?.includes('tests/unit'));
  assert.deepEqual(
    result.notRun?.map(({ folder, file }) => [folder, file]),
    [
      ['tests/slow', 'Makefile'],
      ['.', 'pytest.ini'],
    ],
  );
  assert.match(result.notRun![1]!.reason, /doctest/u);
});

test('pytest tests/unit keeps both tests and manual doctests selected by addopts', () => {
  const result = suite(' tests manual');
  assert.equal(result.testFiles, 2);
  assert.equal(result.notRun, undefined);
  assert.ok(!result.commands[0]?.args?.includes('tests/unit'));
});

test('an explicit ignore still excludes a suite selected through addopts', () => {
  const result = suite(' tests manual', 'tests/unit --ignore=tests/slow');
  assert.equal(result.testFiles, 1);
  assert.ok(result.commands[0]?.args?.includes('--ignore=tests/slow'));
  assert.deepEqual(
    result.notRun?.map((entry) => entry.folder),
    ['tests/slow'],
  );
  assert.match(result.notRun![0]!.reason, /--ignore/u);
});

for (const [items, direct] of [
  ['\n  - python:\n      - wheel', false],
  ['\n  - python :\n      - wheel', false],
  [' [pip, python=3.12]', true],
  [' [\n  pip,\n  python=3.12,\n]', true],
  [' [\n  pip,\n  {pip: [wheel, python]}\n]', false],
] as const) {
  test(`Conda direct dependency detection for ${JSON.stringify(items)}`, () => {
    const environment = 'dependencies:' + items;
    const result = select({
      'environment.yml': environment,
      'test_sum.py': 'def test_sum(): pass',
    });
    assert.deepEqual(
      [isCondaPythonEnv(environment), result.commands.length],
      [direct, direct ? 1 : 0],
    );
  });
}

for (const option of ['--junit-prefix=demo', '--junitprefix demo', '--junit-prefix demo']) {
  test(`addopts = ${option} leaves both test files selected`, () => {
    const result = select({ ...tests, 'pytest.ini': `[pytest]\naddopts = ${option}\n` });
    assert.equal(result.testFiles, 2);
    assert.equal(result.notRun, undefined);
  });
}
