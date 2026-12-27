import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { recognizedCommands } from '../src/commands/setup.ts';
import { init } from '../src/init.ts';
import { findProjects, notingNotRun, type TestsNotRun } from '../src/presets/index.ts';
import { git } from './support/gate-world.ts';
import { commitAll, writeFiles, type Files } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

function project(t: TestContext, files: Files) {
  const world = makeHost(t);
  const root = join(world.root, 'project');
  mkdirSync(root);
  writeFiles(root, files);
  return {
    root,
    put: (extra: Files) => writeFiles(root, extra),
    select() {
      const paths = Object.keys(files).sort();
      const skipped: TestsNotRun[] = [];
      const projects = notingNotRun(findProjects(paths), skipped);
      const result = recognizedCommands(root, paths, null, projects);
      return { ...result, skipped };
    },
    async setup() {
      if (!existsSync(join(root, '.git')))
        git(root, ['init', '--quiet', '--initial-branch', 'main']);
      commitAll(root, {});
      const notes: string[] = [];
      await init(['--repository', root], {
        ...world.host,
        terminal: () => ({
          show: (line) => notes.push(line),
          ask: async () => assert.fail('unexpected prompt'),
        }),
      });
      return {
        result: JSON.parse(world.lines.at(-1)!),
        notes: notes.join('\n'),
        config: readFileSync(join(root, 'temrax.config.json'), 'utf8'),
      };
    },
  };
}

const python = {
  'pyproject.toml': '[project]\nname = "sums"\nversion = "1"\n',
  'test_sum.py': 'def test_sum(): pass',
};
const lock = { 'uv.lock': 'version = 1' };

test('retaining Python after adding uv reports RSpec and other suites once each', async (t) => {
  const files = {
    ...python,
    'pyproject.toml': python['pyproject.toml'] + 'dependencies = ["pytest"]',
    'go.mod': 'module sums\n',
    'sum_test.go': 'package sums\nimport "testing"\nfunc TestSum(t *testing.T) {}',
    Gemfile: 'gem "rspec"',
    'spec/sum_spec.rb': 'RSpec.describe "Sum" do\nend',
  };
  const repo = project(t, python);
  const original = await repo.setup();
  repo.put({ ...files, ...lock });
  const fresh = await project(t, { ...files, ...lock }).setup();
  assert.equal(fresh.result.commands.length, 3);
  assert.equal(fresh.result.commands[2].name, 'rspec');
  const kept = await repo.setup();
  assert.equal(kept.config, original.config);
  assert.deepEqual(kept.result.notCovered, [
    { technology: 'Go', folder: '.' },
    { technology: 'Ruby', folder: '.' },
  ]);
  assert.match(kept.notes, /rspec/u);
  assert.doesNotMatch(kept.notes, /uv sync/u);
});

test('only a newly configured unittest command gets a script and commit advice', async (t) => {
  const files = {
    ...python,
    'test_sum.py': 'import unittest\nclass Sum(unittest.TestCase):\n    def test_sum(self): pass',
    Makefile: 'test:\n\tpython -m unittest',
  };
  const repo = project(t, files);
  const original = await repo.setup();
  repo.put(lock);
  const fresh = project(t, { ...files, ...lock });
  const helper = '.config/temrax-unittest.py';
  assert.match((await fresh.setup()).notes, /temrax-unittest\.py starts/u);
  assert.ok(existsSync(join(fresh.root, helper)));
  const kept = await repo.setup();
  assert.equal(kept.config, original.config);
  assert.ok(!existsSync(join(repo.root, helper)));
  assert.doesNotMatch(kept.notes, /temrax-unittest\.py|uv sync/u);
  assert.match(kept.notes, /unittest/u);
});

const rails = {
  Gemfile: 'gem "rails"\ngem "minitest-junit"',
  'bin/rails': '',
  'test/models/sum_test.rb': '',
};
const lockedPytest = {
  ...python,
  ...lock,
  'pyproject.toml': python['pyproject.toml'] + 'dependencies = ["pytest"]',
};

for (const [name, suite] of [
  ['rspec', { Gemfile: 'gem "rspec"', 'spec/a_spec.rb': 'RSpec.describe "a" do\nend' }],
  ['minitest', rails],
] as const) {
  test(`saved commands name a new ${name} suite without rewriting settings`, async (t) => {
    const repo = project(t, lockedPytest);
    const initial = await repo.setup();
    assert.doesNotMatch((await repo.setup()).notes, /unconfigured/u);
    repo.put(suite);
    const kept = await repo.setup();
    assert.equal(kept.config, initial.config);
    assert.ok(kept.notes.includes(`"${name}" (bundle) in "."`), kept.notes);
    assert.doesNotMatch(kept.notes, /"pytest"/u);
    assert.equal((await repo.setup()).notes, kept.notes);
  });
}

test('saved commands report a changed unittest selection', async (t) => {
  const body = 'import unittest\nclass Sum(unittest.TestCase):\n    def test_sum(self): pass';
  const repo = project(t, {
    ...python,
    ...lock,
    'test_sum.py': body,
    Makefile: 'test:\n\tpython -m unittest test_sum\n',
  });
  const initial = await repo.setup();
  assert.match(initial.config, /"test_sum"/u);
  assert.doesNotMatch((await repo.setup()).notes, /unconfigured/u);
  repo.put({
    'test_more.py': body.replace('pass', 'self.fail()'),
    Makefile: 'test:\n\tpython -m unittest discover\n',
  });
  const kept = await repo.setup();
  assert.match(kept.notes, /"unittest" \(uv\) in "\."/u);
  assert.equal(kept.config, initial.config);
});

test('saved commands allow renamed checks and extra owner commands', async (t) => {
  const repo = project(t, lockedPytest);
  const settings = JSON.parse((await repo.setup()).config);
  const commands = settings.evidence.stack.commands;
  commands[0].name = 'checks';
  commands.unshift({ ...commands[0], name: 'extra', args: [...commands[0].args, 'tests/unit'] });
  const original = JSON.stringify(settings, null, 4).replaceAll('\n', '\r\n');
  repo.put({ 'temrax.config.json': original });
  const kept = await repo.setup();
  assert.equal(kept.config, original);
  assert.doesNotMatch(kept.notes, /unconfigured/u);
});

const system = { 'test/system/login_test.rb': '' };
const second = { 'test/models/user_test.rb': '' };

test('one Ruby folder can lose both commands while system tests remain separately named', async (t) => {
  const repo = project(t, python);
  await repo.setup();
  repo.put({
    ...lock,
    'pyproject.toml': python['pyproject.toml'] + 'dependencies = ["pytest"]',
    'web/Gemfile': rails.Gemfile + '\ngem "rspec"',
    'web/bin/rails': '',
    'web/spec/sum_spec.rb': '',
    'web/test/models/sum_test.rb': '',
    'web/test/system/login_test.rb': '',
  });
  const kept = await repo.setup();
  assert.deepEqual(kept.result.notCovered, [{ technology: 'Ruby', folder: 'web' }]);
  assert.equal(kept.result.notRun[0].folder, 'web/test/system');
  assert.match(kept.notes, /rspec.*web.*minitest.*web/u);
});

test('retaining root Python names each nested command directory', async (t) => {
  const repo = project(t, { 'pyproject.toml': python['pyproject.toml'] });
  await repo.setup();
  for (const folder of ['api', 'worker']) {
    repo.put({
      [`${folder}/uv.lock`]: lock['uv.lock'],
      [`${folder}/test_sum.py`]: python['test_sum.py'],
    });
  }
  const kept = await repo.setup();
  assert.deepEqual(kept.result.notCovered, [
    { technology: 'Python', folder: 'api' },
    { technology: 'Python', folder: 'worker' },
  ]);
});

for (const pattern of ['test_*.py', 'check_*.py']) {
  test(`a refused Python suite counts files matching ${pattern}`, (t) => {
    const mixed = {
      ...rails,
      'api/pytest.ini': '[pytest]\npython_files = ' + pattern,
      ['api/tests/unit/' + pattern.replace('*', 'sum')]: 'def test_sum(): pass',
      ['api/tests/integration/' + pattern.replace('*', 'user')]: 'def test_user(): pass',
    };
    assert.throws(project(t, mixed).select, /suites apart/u);
    const tie = project(t, { ...mixed, ...second }).select();
    assert.deepEqual(
      tie.notRun?.map((item) => item.folder),
      ['api'],
    );
  });
}

test('a skipped Rails system test cannot outweigh a refused Python suite', (t) => {
  const mixed = {
    ...rails,
    'api/pytest.ini': '[pytest]',
    'api/tests/unit/test_sum.py': 'def test_sum(): pass',
    'api/tests/integration/test_user.py': 'def test_user(): pass',
  };
  assert.throws(project(t, mixed).select, /suites apart/u);
  assert.throws(project(t, { ...mixed, ...system }).select, /suites apart/u);
  const tie = project(t, { ...mixed, ...system, ...second }).select();
  assert.deepEqual(
    tie.skipped.map((entry) => entry.folder),
    ['test/system'],
  );
  assert.deepEqual(
    tie.notRun?.map((entry) => entry.folder),
    ['api'],
  );
});

test('refused Django tests.py files count once per app, with ties still accepted', (t) => {
  const django =
    'from django.test import TestCase\nclass Sum(TestCase):\n    def test_sum(self): pass';
  const mixed = { ...rails, 'api/manage.py': '', 'api/a/tests.py': django };
  assert.equal(project(t, mixed).select().notRun?.[0]?.folder, 'api');
  const both = { ...mixed, 'api/b/tests.py': django };
  assert.throws(project(t, both).select, /Django/u);
  assert.equal(project(t, { ...both, ...second }).select().notRun?.[0]?.folder, 'api');
  assert.throws(project(t, { ...mixed, 'api/b/test_sum.py': django }).select, /Django/u);
  // Refused suites are counted by filename, even when a module has no definitions yet.
  assert.throws(project(t, { ...mixed, 'api/b/tests.py': '# Empty' }).select, /Django/u);
  const ignored = { 'api/fixtures/tests.py': django };
  assert.equal(project(t, { ...mixed, ...ignored }).select().notRun?.[0]?.folder, 'api');
  const spec = { Gemfile: rails.Gemfile + '\ngem "rspec"', 'spec/other_spec.rb': '' };
  assert.deepEqual(
    project(t, { ...both, ...spec })
      .select()
      .setup?.commands.map((cmd) => cmd.name),
    ['rspec', 'minitest'],
  );
});

test('Django and markerless tests both count against a Go suite', (t) => {
  const go = 'package sums\nimport "testing"\nfunc TestSum(t *testing.T) {}';
  const mixed = {
    'go.mod': 'module sums\n',
    'sum_test.go': go,
    'service/manage.py': '',
    'service/app/tests.py': 'def test_login(): pass',
    'tools/test_user.py': 'def test_user(): pass',
  };
  assert.throws(project(t, mixed).select, {
    code: 'stack_unsupported',
    message: /Django.*tools\/test_user\.py/u,
  });
  const tie = project(t, { ...mixed, 'user_test.go': go }).select();
  assert.deepEqual(
    tie.notRun?.map((item) => item.folder),
    ['service', 'tools'],
  );
});
