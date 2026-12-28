import assert from 'node:assert/strict';
import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { executePlan, worktreeCaseCheck } from '../src/index.ts';
import { ends, executionWorld, toyAdapter } from './support/execution.ts';
import { executed, green, red, reasonOf, withReuse } from './support/reuse.ts';
import { testStep, toyRepository } from './support/world.ts';

test('a listed member with zero cases permits an own pass, but a foreign failure cannot be retried or reused', async (t) => {
  const own = 'toy/test/alpha.test.ts';
  const peer = 'toy-build-output/linked/' + own;
  const world = await executionWorld(t, {
    groups: [
      {
        group: 'toy-alpha',
        steps: [testStep(own, { members: [peer, own], inputs: 'repository' })],
      },
    ],
  });
  const toy = world.world.toy;
  toy.run('worktree', 'add', '--quiet', '--detach', 'toy-build-output/linked', 'HEAD');
  const proof = (foreign: number) =>
    toyAdapter(toy.repository, (step) => ({
      outcome: 'answered',
      output: {
        step: step.id,
        cases: { total: 3, passed: 3 - foreign, failed: foreign, skipped: 0 },
        files: [
          { path: peer, testKind: 'unit', cases: foreign, failed: foreign },
          { path: own, testKind: 'unit', cases: 3 - foreign, failed: 0 },
        ],
        images: [],
        fingerprint: null,
      },
    }));
  const first = executed(
    await executePlan(withReuse(world, { alpha: ends(0, green) }, 1, { adapter: proof(0) })),
  );
  assert.equal(first.verdict, 'passed');
  const second = executed(
    await executePlan(
      withReuse(world, { alpha: [ends(1, red), ends(0, green)] }, 2, { adapter: proof(1) }),
    ),
  );
  assert.equal(second.reuse.state, 'granted');
  assert.equal(reasonOf(second, world, 'alpha'), 'inputs_changed');
  assert.equal(second.verdict, 'blocked');
  assert.partialDeepStrictEqual(second.obligations[0], {
    outcome: 'blocked',
    reason: 'other_worktree',
  });
  assert.equal(world.witnessed.length, 2);
});

test('the worktree check respects the command folder, siblings, boundaries and the selected Git', (t) => {
  const toy = toyRepository(t, { 'one.test.ts': '// example\n' });
  const root = toy.repository;
  toy.run('worktree', 'add', '--quiet', '--detach', 'peer tree', 'HEAD');
  const check = worktreeCaseCheck(toy);
  assert.ok(typeof check === 'function');
  assert.equal(check(join(root, 'sub'), ['../peer tree/one.test.ts']), true);
  assert.equal(check(root, [join(root, 'peer tree', 'one.test.ts')]), true);
  symlinkSync(
    join(root, 'peer tree'),
    join(root, 'alias'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  assert.equal(check(root, ['alias/one.test.ts']), true);
  assert.equal(check(root, ['peer tree 2/one.test.ts', 'one.test.ts', 'peer tree']), false);
  assert.equal(worktreeCaseCheck({ git: toy.git, repository: join(root, 'peer tree') }), null);
  assert.equal(
    worktreeCaseCheck({ git: join(root, 'missing-git'), repository: root }),
    'unreadable',
  );
});
