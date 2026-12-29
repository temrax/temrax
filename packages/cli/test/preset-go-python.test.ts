import assert from 'node:assert/strict';
import test from 'node:test';
import { goSetupNotes } from '../src/presets/go.ts';
import { project } from './support/init-project.ts';

const go = {
  'go.mod': 'module example.com/demo\ngo 1.22\n',
  'sum_test.go': 'package demo\nimport "testing"\nfunc TestSum(t *testing.T) {}\n',
};
const extra = {
  'tools/test_sum.py': 'def test_sum(cache):\n    assert cache.get("sum", 3) == 3\n',
};
const recipe = 'check-python:\n\tpython -m pytest tools/test_sum.py\n';
const requirements = { 'requirements-test.txt': 'pytest==9.2.0\n' };

test('a declared pytest suite already runs alongside Go without an extra command suggestion', async (t) => {
  const p = project(t, { ...go, ...extra, 'requirements.txt': 'pytest==9.2.0\n' });
  assert.equal((await p.init()).exit, 0);
  assert.deepEqual(
    p.commands().map((command) => command.tool),
    ['go', 'python'],
  );
  assert.doesNotMatch(p.shown(), /"name":"python-tests"/u);
});

test('a matching runner and dependency give an optional Python line without changing Go', async (t) => {
  const p = project(t, { ...go, ...extra, ...requirements, Makefile: recipe });
  const { exit, answer } = await p.init();
  assert.equal(exit, 0);
  assert.equal(answer.notRun[0].file, 'tools/test_sum.py');
  const shown = p.shown();
  assert.match(shown, /requirements-test\.txt/u);
  const line = shown.split('\n').find((text) => text.startsWith('{"name":"python-tests"'));
  assert.ok(line, shown);
  assert.deepEqual(JSON.parse(line), {
    name: 'python-tests',
    tool: 'python',
    args: [
      '-B',
      '-m',
      'pytest',
      '-o',
      'cache_dir={reports}/pytest-cache',
      'tools/test_sum.py',
      '--junitxml={reports}/python.xml',
    ],
    format: 'junit-xml',
    reports: [{ files: '{reports}/python.xml' }],
  });
  assert.deepEqual(p.commands(), [
    {
      name: 'go-1',
      tool: 'go',
      args: ['test', '-json', '-count=1', '-run=.', '-skip=', '-short=false', './...'],
      format: 'go-json',
      reports: 'stdout',
    },
  ]);
});

test('missing requirements, a different invocation or a possible helper leave a template only', async (t) => {
  const cases: readonly Readonly<Record<string, string>>[] = [
    { ...extra, Makefile: recipe },
    { ...extra, ...requirements, Makefile: recipe, 'tools/conftest.py': 'import custom_fixture\n' },
    { ...extra, ...requirements, Makefile: recipe.replace('test_sum.py', 'test_other.py') },
    { ...extra, ...requirements, Makefile: recipe.replace('test_sum.py', 'test_sum.py --custom') },
    { 'tests/generate-fixtures.py': 'print(1)\n' },
  ];
  for (const files of cases) {
    const p = project(t, { ...go, ...files });
    const { exit, answer } = await p.init();
    assert.equal(exit, 0);
    const shown = p.shown();
    assert.ok(shown.includes(answer.notRun[0].file));
    assert.match(shown, /evidence\.stack\.commands/u);
    assert.match(shown, /"tool":"<program>"/u);
    assert.doesNotMatch(shown, /"tool":"python"/u);
    assert.deepEqual(
      p.commands().map((command) => command.tool),
      ['go'],
    );
  }
});

test('Go advice ignores vendored tests and leaves custom Go programs alone', () => {
  const command = { name: 'go-1', tool: 'go', format: 'go-json', reports: 'stdout' } as const;
  const unread = () => assert.fail('no test configuration needed');
  assert.deepEqual(
    goSetupNotes([{ ...command, args: ['test', '-json'] }], ['vendor/test_sum.py'], unread),
    [],
  );
  assert.deepEqual(
    goSetupNotes([{ ...command, args: ['run', 'all.go'] }], ['tools/test_sum.py'], unread),
    [],
  );
});
