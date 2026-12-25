import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import test from 'node:test';
import type { Execution } from '@temrax/supervisor/execution';
import { EXIT } from '../src/outcome.ts';
import { project, RED, told } from './support/verify-at-once.ts';

test('a verification held at its adapter disturbs no other worktree, and each gets its own answer', async (t) => {
  const p = project(t);
  p.letGo();
  const left = p.worktree('left');
  const right = p.worktree('right', RED);
  // A job of the left one works where its adapter does, until the right one is through.
  const [held, release] = [join(p.root, 'held'), join(p.root, 'release')];
  const hold = `
    const { existsSync, writeFileSync } = require('node:fs');
    writeFileSync(${JSON.stringify(held)}, '');
    const look = setInterval(() => existsSync(${JSON.stringify(release)}) && clearInterval(look), 50);`;
  const execution = (slot: string): Execution => {
    const real = p.host.execution(slot);
    if (basename(slot) !== 'adapter') return real;
    return async (request) => {
      if (!existsSync(held)) await real({ ...request, args: ['--eval', hold], input: '' });
      return real(request);
    };
  };
  const waiting = p.verifyOn({ execution }, left.folder);
  await p.until(() => existsSync(held), 'the job of the left one works');
  const red = await p.verify(right.folder);
  writeFileSync(release, '');
  const green = await waiting;
  assert.partialDeepStrictEqual(told(green), { exit: EXIT.passed, outcome: 'passed', failed: [] });
  assert.partialDeepStrictEqual(told(red), {
    ...{ exit: EXIT.domainBlocked, reason: 'red_evidence' },
    failed: [['red']],
  });
  // Alone each of them says the same.
  assert.deepEqual(told(await p.verify(left.folder)), told(green));
  assert.deepEqual(told(await p.verify(right.folder)), told(red));
  assert.deepEqual(p.jobs(), ['owners']);
});
