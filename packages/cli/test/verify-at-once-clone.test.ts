// `temrax verify run` beside another one, at the command itself: clones of one repository at the
// same time. Worktrees are in verify-at-once.test.ts.
import assert from 'node:assert/strict';
import test from 'node:test';
import { EXIT } from '../src/outcome.ts';
import { project, RED, told } from './support/verify-at-once.ts';

test('two clones of one repository verify at the same moment, each with its own result', async (t) => {
  const p = project(t);
  const [left, right] = [p.clone('left'), p.clone('right', RED)];
  const alone = async (folder: string) => told(await p.verifyApart(folder).ended);
  const both = Promise.all([alone(left.folder), alone(right.folder)]);
  // Both tests have begun before either may end.
  await p.until(() => p.begun('left') && p.begun('right'), 'both tests begin');
  p.letGo();
  const [green, red] = await both;
  assert.partialDeepStrictEqual(green, { exit: EXIT.passed, outcome: 'passed', failed: [] });
  assert.partialDeepStrictEqual(red, { reason: 'red_evidence', failed: [['red']] });
  // Alone each of them says the same.
  assert.deepEqual(await alone(left.folder), green);
  assert.deepEqual(await alone(right.folder), red);
  // Nothing piles up: only the record of the owners stays.
  assert.deepEqual(p.jobs(), ['owners']);
});
