import assert from 'node:assert/strict';
import { existsSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import test from 'node:test';
import type { Execution } from '@temrax/supervisor/execution';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { project, RED, told } from './support/verify-at-once.ts';
import { gitPath } from './support/world.ts';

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

test('a second verification of one checkout stops at once and leaves the first one alone', async (t) => {
  const p = project(t);
  const { folder } = p.worktree('only');
  const first = p.verifyApart(folder).ended;
  await p.until(() => p.begun('only'), 'the first test begins');
  const link = join(p.root, 'link');
  symlinkSync(folder, link, 'junction');
  // Whatever it would do, and by whatever name. Nothing of it starts.
  const execution = () => assert.fail('started a job beside the first one');
  for (const [operation, at, more] of [
    ['run', link, []],
    ['run', folder, []],
    ['run', join(folder, 'test'), []],
    ['plan', folder, []],
    ['recheck', folder, ['--green', 'a'.repeat(64)]],
  ] as const) {
    const { exit, answer } = await p.verifyOn({ execution }, at, operation, ...more);
    assert.deepEqual([exit, answer.refusal], [EXIT.refused, 'checkout_busy'], operation);
    assert.equal(
      answer.message,
      'Another Temrax verification is running in this checkout. Start again when it has ended.',
    );
  }
  // The job of a merge queue asks for the checkout before it reads its plan.
  const lines: string[] = [];
  const queue = ['verify', 'queue-run', '--repository', folder, '--git', gitPath()];
  const folders = ['--plan', p.home, '--out', p.home, '--attempt', '1'];
  const host = { ...p.host, execution, write: (line: string) => void lines.push(line) };
  assert.equal(await run([...queue, ...folders], host), EXIT.refused);
  assert.equal(JSON.parse(lines.at(-1)!).refusal, 'checkout_busy');
  p.letGo();
  const own = told(await first);
  assert.equal(own.outcome, 'passed');
  assert.equal(p.witness().length, 2);
  // Alone it says the same.
  assert.deepEqual(told(await p.verify(folder)), own);

  // Nobody knows who owns a checkout when the record of the owners cannot be read.
  const owners = join(placesOf(p.home).state, 'verify', 'jobs', 'owners', 'state.json');
  writeFileSync(owners, '{}');
  const { exit, answer } = await p.verifyOn({ execution }, folder);
  assert.deepEqual([exit, answer.refusal], [EXIT.refused, 'state_unreadable']);
});
