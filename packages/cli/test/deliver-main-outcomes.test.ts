import assert from 'node:assert/strict';
import test from 'node:test';
import { EXIT } from '../src/outcome.ts';
import { example } from './support/deliver-main.ts';
import { git } from './support/gate-world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('a failing combined tree stays local', async (t) => {
  const { world, run, current, pushes, service } = await example(t, { 'docs/guide.md': 'wrong\n' });
  assert.equal(await run(), EXIT.domainBlocked);
  assert.notEqual(current(), world.head);
  assert.match(world.last().hint, /push any unpublished work/u);
  assert.deepEqual(pushes, []);
  assert.deepEqual(service.advances(), []);
});

test('a second advance during verification prevents the push and landing', async (t) => {
  const { world, run, current, onRead, row, pushes, service } = await example(t);
  onRead(() => {
    if (current() !== world.head) row.base = 'a'.repeat(40);
  });
  await assert.rejects(run(), { code: 'base_changed' });
  assert.notEqual(current(), world.head);
  assert.deepEqual(pushes, []);
  assert.deepEqual(service.advances(), []);
});

for (const push of ['refuse', 'unconfirmed'] as const)
  test('no landing after a branch push with outcome ' + push, async (t) => {
    const { world, row, current, ref, run, pushes, service } = await example(t);
    if (push === 'unconfirmed') {
      // The first stale read consumes the entire confirmation budget.
      const now = performance.now.bind(performance);
      let elapsed = 0;
      t.mock.method(performance, 'now', () => now() + elapsed);
      Object.defineProperty(row, 'head', {
        get() {
          if (pushes.length) elapsed = 60_001;
          return world.head;
        },
      });
    }
    await assert.rejects(run(push), {
      code: push === 'refuse' ? 'base_changed' : 'update_unconfirmed',
    });
    assert.deepEqual(pushes, [current()]);
    assert.equal(world.tip(ref), push === 'refuse' ? world.head : current());
    assert.deepEqual(service.advances(), []);
  });

test('after a confirmed push and a refused landing, a second call needs no branch update', async (t) => {
  const { world, run, remote, current, ref, pushes, service } = await example(t);
  remote.rules = {
    rules: {
      totalCount: 1,
      nodes: [{ type: 'REQUIRED_STATUS_CHECKS', parameters: { requiredStatusChecks: null } }],
    },
  };
  assert.equal(await run(), EXIT.jobBlocked);
  const merged = current();
  assert.equal(world.tip(ref), merged);
  assert.deepEqual(service.advances(), []);
  delete remote.rules;
  assert.equal(await run(), EXIT.passed);
  assert.equal(world.last().outcome, 'merged');
  assert.equal(current(), merged);
  assert.deepEqual(pushes, [merged]);
  assert.equal(service.advances().length, 1);
});

test('a neutral docs edit with an old opening base uses the verified branch update', async (t) => {
  const { world, row, remote, tip, current, run, pushes, service } = await example(
    t,
    undefined,
    false,
    undefined,
    'neutral-docs',
  );
  row.base = world.base;
  remote.tip = tip;
  assert.equal(await run(), EXIT.passed);
  assert.equal(world.last().outcome, 'merged');
  assert.equal(git(world.work, ['show', '-s', '--format=%P', 'HEAD']), world.head + ' ' + tip);
  assert.deepEqual(pushes, [current()]);
  assert.deepEqual(
    service.advances().map(({ variables }) => [variables.base, variables.head]),
    [[tip, current()]],
  );
});

test('a PR base from another line of history cannot start the update', async (t) => {
  const { world, row, remote, tip, current, pushes, run, service } = await example(
    t,
    undefined,
    false,
    undefined,
    'neutral-docs',
  );
  remote.tip = tip;
  row.base = world.commitOn(world.base, { 'docs/guide.md': 'another change\n' }, 'Other branch');
  git(world.work, ['checkout', '--quiet', row.branch]);
  await assert.rejects(run(), { code: 'base_changed', message: /not a known ancestor/u });
  assert.equal(current(), world.head);
  assert.deepEqual(pushes, []);
  assert.deepEqual(service.advances(), []);
});
