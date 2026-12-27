import assert from 'node:assert/strict';
import { test } from 'node:test';
import { project } from './support/init-project.ts';

test('setup.cfg alone enables the same python_files selection as pytest.ini', async (t) => {
  const plans = [];
  for (const [name, text] of [
    ['setup.cfg', '[tool:pytest]\npython_files = check_*.py\n'],
    ['pytest.ini', '[pytest]\npython_files = check_*.py\n'],
    ['pyproject.toml', '[tool.pytest.ini_options]\npython_files = ["check_*.py"]\n'],
  ] as const) {
    const p = project(t, { [name]: text, 'check_sum.py': '' });
    const { exit, answer } = await p.init();
    assert.equal(exit, 0, JSON.stringify(answer));
    assert.equal(answer.commands[0].tool, 'python');
    assert.ok(answer.commands[0].args.includes('pytest'));
    assert.match(p.shown(), /python_files/u);
    assert.match(JSON.stringify(answer), /python_files/u);
    plans.push(answer.commands);
  }
  assert.deepEqual(plans[0], plans[1]);
  assert.deepEqual(plans[1], plans[2]);
  const unrelated = project(t, {
    'setup.cfg': '[other]\npython_files = check_*.py\n',
    'check_sum.py': '',
  });
  assert.equal((await unrelated.init()).exit, 3);
});
