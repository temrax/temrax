import assert from 'node:assert/strict';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import { verifyWorld } from './support/verify.ts';

for (const [pattern, foreign] of [
  ['**/*.test.mjs', true],
  ['test/*.test.mjs', false],
] as const) {
  test(`native Node counts ${foreign ? 'both worktrees and must stop' : 'only the project and can pass'}`, async (t) => {
    const world = verifyWorld(
      t,
      {
        schemaVersion: 7,
        operation: { mode: 'single-user' },
        evidence: { verify: { effectLevel: 'required' } },
      },
      {
        '.gitignore': 'scratch/\n',
        'package.json': JSON.stringify({ scripts: { test: `node --test "${pattern}"` } }),
        'test/own.test.mjs': "import test from 'node:test'; test('own',()=>{});\n",
      },
    );
    git(world.repository, ['worktree', 'add', '--detach', 'scratch/nested', 'HEAD']);
    const exit = await run(['verify', 'run', ...world.shared()], world.host);
    const line = world.line();
    if (foreign) {
      assert.equal(exit, EXIT.domainBlocked, JSON.stringify(line));
      assert.equal(line.reason, 'no_results', JSON.stringify(line));
      assert.equal(line.green, null);
      assert.equal(line.obligations[0].cases, null);
      assert.match(line.hint, /another worktree/u);
    } else {
      assert.equal(exit, EXIT.passed, JSON.stringify(line));
      assert.deepEqual(line.obligations[0].cases, { total: 1, passed: 1, failed: 0, skipped: 0 });
    }
  });
}
