import assert from 'node:assert/strict';
import test from 'node:test';
import { project } from './support/init-project.ts';

test('a text-only runner needs a reporter before the printed example applies', async (t) => {
  const p = project(t, { Makefile: 'test:\n\techo passed\n' });
  const { answer } = await p.init();
  assert.equal(answer.refusal, 'stack_unknown');
  assert.match(answer.message, /CI.*JUnit XML/u);
  assert.match(answer.message, /plain text.*test case/u);
  assert.match(answer.message, /If .*make test.*writes.*results\.xml/u);
  assert.ok(
    answer.message.includes('temrax init --test-command "make test" --test-reports "results.xml"'),
  );
  const explicit = await p.init('--test-command', 'make test', '--test-reports', 'results.xml');
  assert.equal(explicit.exit, 0, JSON.stringify(explicit.answer));
  assert.equal(p.commands()[0]?.tool, 'make');
});

test('custom JavaScript launchers and unknown tasks point to the actual reporter', async (t) => {
  for (const script of ['node tests/run-all-tests.js', 'wireit']) {
    const p = project(t, {
      'package.json': JSON.stringify({ scripts: { test: script } }),
      'tests/run-all-tests.js': 'throw Error("never run")\n',
    });
    const { answer } = await p.init();
    assert.equal(answer.refusal, 'stack_unsupported');
    assert.match(answer.message, /package\.json.*runner.*JUnit XML/u);
    assert.match(answer.message, /If it writes JUnit XML.*--test-reports "results\.xml"/u);
    assert.doesNotMatch(answer.message, /npx --no-install|--test-command "/u);
  }
});

test('a unittest suite can use the pytest example only if pytest collects it', async (t) => {
  const p = project(t, {
    'tests/test_sum.py':
      'import unittest\nclass Sum(unittest.TestCase):\n    def test_sum(self): pass\n',
  });
  const { answer } = await p.init();
  assert.equal(answer.refusal, 'stack_unknown');
  assert.match(answer.message, /unittest\.TestCase.*If pytest collects your tests.*--junitxml/u);
});

test('CTest registration names the executable target and keeps the alternative', async (t) => {
  const p = project(t, {
    'CMakeLists.txt':
      'cmake_minimum_required(VERSION 3.21)\nproject(shop CXX)\nadd_executable(checkout cart_test.cpp)\n',
    'cart_test.cpp': 'int main(){return 0;}\n',
  });
  const { answer } = await p.init();
  assert.equal(answer.refusal, 'stack_unsupported');
  assert.match(
    answer.message,
    /add_executable.*include\(CTest\).*add_test\(NAME checks COMMAND checks\).*gtest_discover_tests/u,
  );
  assert.match(answer.message, /--test-command.*--test-reports/u);
});

test('the dotnet test example depends on discovery and a TRX writer', async (t) => {
  const p = project(t, {
    'Store.csproj': '<Project Sdk="Microsoft.NET.Sdk"/>\n',
    'Store.cs': 'class Store {}\n',
  });
  const { answer } = await p.init();
  assert.equal(answer.refusal, 'stack_unknown');
  assert.match(
    answer.message,
    /[Ii]f .*dotnet test.*discovers.*TRX.*--logger trx.*--test-format trx/u,
  );
  assert.match(answer.message, /standalone.*JUnit XML/u);
});
