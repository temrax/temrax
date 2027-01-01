import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { GENERAL_COMMAND_HINT, unknownProject } from '../src/init-advice.ts';
import { project } from './support/init-project.ts';
import { asksForOne } from './support/ready-line.ts';

test('init treats a Python filename as a clue, including a standalone tool', async (t) => {
  for (const [path, content] of [
    ['ci/test_image.py', 'raise SystemExit("standalone tool")\n'],
    ['checks/math_test.py', 'def test_sum():\n    assert 1 + 1 == 2\n'],
  ] as const) {
    const p = project(t, { [path]: content });
    const { answer } = await p.init();
    assert.equal(answer.refusal, 'stack_unknown');
    assert.ok(answer.message.includes(JSON.stringify(path)));
    assert.match(
      answer.message,
      /If pytest collects your tests.*--test-command.*pytest.*--test-reports/u,
    );
    assert.doesNotMatch(answer.message, /It has a Python test/u);
    assert.equal(existsSync(join(p.folder, 'temrax.config.json')), false);
  }
});

test('init points to a possible shell test without scheduling it or claiming report support', async (t) => {
  const p = project(t, { 'checks with spaces/test-ä.sh': 'exit 99\n' });
  const { answer } = await p.init();
  assert.equal(answer.refusal, 'stack_unknown');
  assert.match(answer.message, /"checks with spaces\/test-ä\.sh"/u);
  assert.ok(answer.message.includes(GENERAL_COMMAND_HINT));
  assert.doesNotMatch(answer.message, /--test-command.*test-ä/u);
  assert.equal(existsSync(join(p.folder, 'temrax.config.json')), false);
});

test('script clues require a test name and ask for one command when both occur', () => {
  for (const path of ['test.sh', 'scripts/check_test.sh', 'tests/run.sh', 'tools/cli.test.sh']) {
    assert.ok(unknownProject([path]).message.includes(JSON.stringify(path)), path);
  }
  const plain = unknownProject([]).message;
  for (const path of ['contest.sh', 'test.sh.md', 'tests/helper.sh', 'mytest.py', 'test.sh/doc']) {
    assert.equal(unknownProject([path]).message, plain);
  }
  const both = unknownProject(['test.sh', 'test_math.py']).message;
  assert.match(both, /"test_math\.py" and "test\.sh"/u);
  asksForOne(both);
});
