import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { inspectPythonSuiteSplit } from '../src/presets/python-suites.ts';
import { commands } from '../src/presets/ruby.ts';

const project = (files: Readonly<Record<string, string>>) => ({
  paths: Object.keys(files).sort(),
  read: (path: string) => files[path] ?? null,
});

const rails = {
  Gemfile: 'gem "rails"\ngem "minitest-junit"\n',
  'bin/rails': '',
  'test/models/order_test.rb': '',
};

test('Ruby comments cannot select RSpec or Minitest', () => {
  const spec = { 'spec/order_spec.rb': '' };
  for (const Gemfile of [
    '# gem "rspec"',
    '=begin\ngem "rspec-rails"\n=end',
    'gem "rails", group: "rspec"',
    'gem "rspec-mocks" # rspec',
  ]) {
    const answer = commands(project({ Gemfile, ...spec }));
    assert.ok(typeof answer === 'string', Gemfile);
    assert.match(answer, /does not declare RSpec/u);
    assert.doesNotMatch(answer, /bundle exec rspec/u);
  }
  const declarations: Record<string, string>[] = [
    { Gemfile: 'gem("rspec-rails") # test' },
    { Gemfile: 'gem(\n  "rspec", "~> 3"\n)' },
    { Gemfile: 'gemspec', 'app.gemspec': 's.add_development_dependency "rspec"' },
    { Gemfile: '', 'Gemfile.lock': 'GEM\n  specs:\n    rspec-core (3.13.0)' },
  ];
  for (const declaration of declarations) {
    const answer = commands(project({ ...declaration, ...spec }));
    assert.ok(typeof answer !== 'string');
    assert.equal(answer.commands[0]?.name, 'rspec');
  }
  const answer = commands(
    project({
      ...spec,
      Gemfile: 'gem "rspec" # gem "minitest"',
      'checks/custom.rb': 'require "minitest/autorun"',
    }),
  );
  assert.ok(typeof answer !== 'string');
  assert.equal(answer.commands[0]?.name, 'rspec');
  assert.deepEqual(
    commands(project({ ...rails, 'test/models/order_test.rb': '# require "test/unit"' })),
    commands(project(rails)),
  );
});

test('Rails names the extra Minitest suite beside default tests', () => {
  const extra = 'zz/checks.rb';
  for (const body of ['require "minitest/autorun"', "require('minitest')"]) {
    const answer = commands(project({ ...rails, [extra]: body }));
    assert.ok(typeof answer === 'string');
    assert.ok(answer.includes(extra));
    assert.match(answer, /--test-command/u);
    assert.doesNotMatch(answer, /bundle exec rails test|add the gem/u);
  }
  const locked = {
    ...rails,
    Gemfile: 'gem "rails"',
    'Gemfile.lock': 'GEM\n  specs:\n    minitest-junit (0.5.0)',
  };
  for (const body of ['require "minitest/autorun"', 'class TaxTest < Minitest::Test; end']) {
    const answer = commands(project({ ...locked, [extra]: body }));
    assert.ok(typeof answer === 'string' && answer.includes(extra));
  }
  const normal = commands(
    project({
      ...rails,
      'test/test_helper.rb': 'require "minitest/autorun"',
      'spec/helper.rb': 'require "minitest"',
      [extra]: '# require "minitest/autorun"',
    }),
  );
  assert.deepEqual(normal, commands(project(rails)));
});

test('Ruby guide shows the automatic Rails command and its system test limit', () => {
  const guide = readFileSync(
    new URL('../../../docs/technologies/ruby.md', import.meta.url),
    'utf8',
  );
  const answer = commands(project(rails));
  assert.ok(typeof answer !== 'string');
  const command = answer.commands[0]!;
  assert.ok(guide.includes([command.tool, ...command.args!].join(' ')));
  assert.match(guide, /test:system/u);
  assert.doesNotMatch(guide, /is not auto-configured/u);
});

const tests = ['tests/fast/test_a.py', 'tests/slow/test_b.py'];

function split(files: Record<string, string>, around = false, collectedTests = tests) {
  const local = project({
    ...Object.fromEntries(collectedTests.map((path) => [path, ''])),
    ...(around ? {} : files),
  });
  const root = project({
    ...files,
    ...Object.fromEntries(local.paths.map((path) => [`api/${path}`, ''])),
    'api/pyproject.toml': '',
  });
  return inspectPythonSuiteSplit({
    ...local,
    ownPaths: local.paths,
    tracked: new Set(local.paths),
    manager: 'pip',
    collectedTests,
    testpaths: [],
    addoptsFilters: [],
    doctestGlobs: [],
    configFile: null,
    ...(around ? { around: { ...root, folder: 'api' } } : {}),
  });
}

const workflow = (run: string) => ({
  '.github/workflows/ci.yml': `jobs:\n  test:\n    steps:\n      - run: ${run}\n`,
});

function checkFast(files: Record<string, string>, around = false) {
  const result = split(files, around);
  assert.equal(result.kind, 'narrow', JSON.stringify(files));
  assert.deepEqual(result.extraArgs, ['tests/fast']);
  assert.equal(result.notRun[0]?.file, (around ? '../' : '') + Object.keys(files)[0]);
}

test('quoted workflow runs keep the shell arguments', () => {
  checkFast(workflow('"pytest tests/fast" # quick'));
  checkFast(workflow("'pytest tests/fast'"));
  const marked = split(workflow('"pytest -m \\"not slow\\""'));
  assert.equal(marked.kind, 'narrow');
  assert.deepEqual(marked.extraArgs, ['-m', 'not slow']);
});

test('folded workflow runs keep continuation arguments', () => {
  for (const mark of ['>', '>-', '>+'])
    checkFast(workflow(`${mark}\n          pytest\n          tests/fast`));
  assert.equal(split(workflow('|\n          pytest\n          echo tests/fast')).kind, 'plain');
});

test('standalone just recipes keep pytest selectors', () => {
  checkFast({ justfile: 'test:\n    pytest tests/fast' });
  checkFast({ justfile: '@quick:\n    pytest tests/fast' });
  checkFast({
    ...workflow('just quick'),
    justfile: 'test:\n    pytest\nquick:\n    pytest tests/fast',
  });
  checkFast({ Justfile: 'test-unit:\n    cd api && pytest tests/fast' }, true);
  checkFast(
    {
      justfile: 'test:\n    cd api && pytest tests/fast',
      ...workflow('pytest other/tests'),
    },
    true,
  );
  assert.equal(split({ justfile: 'test:\n    pytest' }).kind, 'plain');
});

test('surrounding tox and nox declarations belong to the folder they run in', () => {
  checkFast({ 'tox.ini': '[testenv]\nchangedir = api\ncommands = pytest tests/fast' }, true);
  checkFast(
    {
      'noxfile.py':
        'def tests(session):\n    session.chdir("api")\n    session.run("pytest", "tests/fast")',
    },
    true,
  );
  checkFast({ 'tox.ini': '[testenv]\ncommands = pytest api/tests/fast' }, true);
  assert.equal(
    split({ 'tox.ini': '[testenv]\ncommands = pytest other/tests' }, true).kind,
    'plain',
  );
});

test('top-level unit and integration need a suite choice unless run together', () => {
  const paths = ['unit/test_a.py', 'integration/test_b.py'];
  const result = split({}, false, paths);
  assert.equal(result.kind, 'refuse');
  assert.match(result.message, /integration.*unit/u);
  assert.doesNotMatch(result.message, /-m pytest/u);
  assert.equal(split(workflow('pytest unit integration'), false, paths).kind, 'plain');
  assert.equal(split({ Makefile: 'test:\n\tpytest unit integration' }, false, paths).kind, 'plain');
});

test('pytest deselection cannot silently become a full run', () => {
  for (const flag of [
    '--deselect=tests/fast/test_a.py::test_one',
    '--deselect tests/slow',
    '--ignore-glob="*slow*"',
  ]) {
    for (const files of [workflow(`pytest ${flag}`), { Makefile: `test:\n\tpytest ${flag}` }]) {
      const result = split(files);
      assert.equal(result.kind, 'refuse');
      assert.match(result.message, /--deselect|--ignore-glob/u);
      assert.match(result.message, /--test-command/u);
    }
  }
});
