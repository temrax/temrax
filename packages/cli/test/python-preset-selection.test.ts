import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accountForRepositoryTests } from '../src/presets/account.ts';
import { commands, refusedTestFiles } from '../src/presets/python.ts';

const body = 'def test_total(): pass\n';

function project(settings: string, entries: Record<string, string>) {
  const files: Record<string, string> = { 'pytest.ini': '[pytest]\n' + settings, ...entries };
  return { paths: Object.keys(files).sort(), read: (path: string) => files[path] ?? null };
}

function select(settings: string, entries: Record<string, string>) {
  const input = project(settings, entries);
  const result = commands(input);
  assert.ok(typeof result !== 'string', String(result));
  // Check command coverage independently, before preset notices can mask a mismatch.
  const uncovered = accountForRepositoryTests({
    ...input,
    observed: [{ folder: '.', technology: 'Python', commands: result.commands, withoutTests: [] }],
    notRun: [],
  });
  return { ...result, uncovered: uncovered.map((entry) => entry.file) };
}

test('the count for a refusal respects configured filenames, scope and ignored paths', () => {
  const files = {
    'tests/unit/check_sum.py': body,
    'tests/integration/check_api.py': body,
    'tests/fixtures/check_demo.py': body,
    'tests/unit/test_other.py': body,
    'tests/unit/check_sum.txt': '',
    'external/check_other.py': body,
  };
  const config = 'python_files = check_*\ntestpaths = tests';
  assert.equal(refusedTestFiles(project(config, files)), 2);
  assert.equal(
    refusedTestFiles(project(config + '\naddopts = --ignore tests/integration', files)),
    1,
  );
});

test('a custom pattern must account for a default suffix outside test folders', () => {
  const files = { 'lib/test_sum.py': body, 'lib/rates_test.py': body };
  const limited = select('python_files = test_*.py', files);
  assert.equal(limited.testFiles, 1);
  assert.deepEqual(
    limited.notRun?.map((entry) => entry.file),
    ['lib/rates_test.py'],
  );
  assert.deepEqual(limited.uncovered, ['lib/rates_test.py']);

  const both = select('python_files = test_*.py *_test.py', files);
  assert.equal(both.testFiles, 2);
  assert.equal(both.notRun, undefined);
  assert.deepEqual(both.uncovered, []);
});

test('positional addopts replace testpaths and leave option values alone', () => {
  const files = { 'tests/fast/test_sum.py': body, 'tests/slow/test_tax.py': body };
  const flags = '--tb short -o cache_dir=tmp';
  const fast = select('addopts = tests/fast', files);
  assert.equal(fast.testFiles, 1);
  assert.deepEqual(fast.uncovered, ['tests/slow/test_tax.py']);
  const limited = select('testpaths = tests/slow\naddopts = ' + flags + ' ./tests/fast/', files);
  assert.equal(limited.testFiles, 1);
  assert.equal(limited.notRun?.[0]?.folder, 'tests/slow');
  assert.match(limited.notRun[0]!.reason, /addopts/u);
  assert.deepEqual(limited.uncovered, ['tests/slow/test_tax.py']);

  for (const args of [flags, flags + ' tests/fast tests/slow']) {
    const both = select('addopts = ' + args, files);
    assert.equal(both.testFiles, 2);
    assert.equal(both.notRun, undefined);
    assert.deepEqual(both.uncovered, []);
  }
});

test('a custom suffix collects tests without turning support files into missed tests', () => {
  const result = select('python_files = *_check.py', {
    'lib/rates_check.py': body,
    'lib/tests/factory.py': 'def build(): pass',
  });
  assert.equal(result.testFiles, 1);
  assert.equal(result.notRun, undefined);
  assert.deepEqual(result.uncovered, []);
});

test('a nested command resolves positional files and exclusions from its working directory', () => {
  const files = {
    'api/uv.lock': '',
    'api/pytest.ini': '[pytest]\naddopts = tests --ignore=tests/old\n',
    'api/tests/test_now.py': body,
    'api/tests/old/test_then.py': body,
    'api/tools/test_sum.py': body,
  };
  const result = select('', files);
  assert.equal(result.testFiles, 1);
  assert.deepEqual(result.uncovered, ['api/tests/old/test_then.py', 'api/tools/test_sum.py']);
  assert.deepEqual(
    result.notRun?.map((entry) => entry.folder),
    ['api/tests/old', 'api/tools'],
  );
});

test('a matched directory covers descendants except ignored paths', () => {
  const files = { 'lib/core/tests/unit/test_sum.py': body, 'lib/core/tests/old/test_tax.py': body };
  const paths = 'testpaths = lib/**/tests';
  for (const exclusion of [
    '--ignore lib/core/tests/old',
    '--ignore-glob=**/tests/old',
    '--ignore-glob *tax.py',
  ]) {
    const limited = select(paths + '\naddopts = ' + exclusion, files);
    assert.equal(limited.testFiles, 1);
    assert.deepEqual(limited.uncovered, ['lib/core/tests/old/test_tax.py']);
    assert.match(limited.notRun![0]!.reason, /--ignore/u);
  }
  assert.deepEqual(select(paths, files).uncovered, []);
});

test('a parent glob does not authorize combining separate unit and integration suites', () => {
  const files = { 'lib/a/tests/unit/test_a.py': body, 'lib/a/tests/integration/test_b.py': body };
  assert.match(String(commands(project('testpaths = lib/*/tests', files))), /keep suites apart/u);
  const both = select('testpaths = lib/*/tests/*', files);
  assert.equal(both.testFiles, 2);
  assert.deepEqual(both.uncovered, []);
});

test('a narrower suite reports only doctests within the original collection', () => {
  const files = {
    Makefile: 'test:\n\tpytest tests/unit\n',
    'tests/unit/test_sum.py': body,
    'tests/slow/test_tax.py': body,
    'manual/en/intro.md': '>>> 2 + 2\n4\n',
  };
  const notices = (settings: string) => {
    const result = select('addopts = --doctest-glob=*.md' + settings, files);
    assert.ok(result.commands[0]!.args?.includes('tests/unit'));
    return result.notRun?.filter((entry) => entry.reason.includes('doctest')).length;
  };
  assert.equal(notices(''), 1);
  assert.equal(notices('\ntestpaths = tests manual'), 1);
  assert.equal(notices('\ntestpaths = tests manual/*'), 1);
  assert.equal(notices('\ntestpaths = tests'), 0);
  assert.equal(notices(' --ignore=manual\ntestpaths = tests manual'), 0);
  assert.equal(notices(' --ignore-glob=manual/*\ntestpaths = tests manual'), 0);
});
