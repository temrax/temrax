// `temrax verify run` beside another one, at the command itself: worktrees and clones of one
// repository at the same time. The tests of the projects write a witness when they begin and end,
// so no case rests on a guessed time. Every name is invented; no network, no port.
import assert from 'node:assert/strict';
import test from 'node:test';
import { EXIT } from '../src/outcome.ts';
import { project, RED, told } from './support/verify-at-once.ts';

for (const kind of ['worktree', 'clone'] as const)
  test(`two ${kind}s of one repository verify at the same moment, each with its own result`, async (t) => {
    const p = project(t);
    const [left, right] = [p[kind]('left'), p[kind]('right', RED)];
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
