import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { NAME, PULL } from './support/gate-world.ts';
import { deviation, major, setup } from './support/qa-world.ts';
import { gitPath } from './support/world.ts';

test(
  'delivery tells the user how to get QA, then advances exactly once',
  compiledToyOptions(),
  async (t) => {
    const w = await setup(t);
    w.row.draft = false;
    const first = await w.invoke('deliver');
    assert.notEqual(first.exit, 0);
    assert.match(JSON.stringify(first.line), /temrax qa/u);
    assert.deepEqual(w.service.advances(), []);
    await w.finish();
    const second = await w.invoke('deliver');
    assert.equal(second.exit, 0, JSON.stringify(second.line));
    assert.equal(second.line.outcome, 'merged');
    assert.deepEqual(
      w.service.advances().map((x) => [x.variables.base, x.variables.head]),
      [[w.row.base, w.row.head]],
    );
  },
);

test(
  'the bare adapter cannot borrow GitHub access for a QA order',
  compiledToyOptions(),
  async (t) => {
    const w = await setup(t);
    const { line } = await w.invoke(
      'gate',
      '--preliminary',
      '--vcs',
      'local',
      '--repository',
      w.bare,
      '--repository-name',
      NAME,
      '--pull-request',
      String(PULL),
      '--git',
      gitPath(),
    );
    assert.equal(w.platformCalls(), 0);
    assert.deepEqual(
      line.reasons
        ?.filter((entry: { role: string }) => entry.role === 'qa')
        .map((entry: { code: string }) => entry.code),
      ['qa_order_unreadable'],
      JSON.stringify(line),
    );
  },
);

for (const paths of [null, ['unrelated/']])
  test(
    'review adds no QA instructions ' + (paths ? 'outside protected paths' : 'without a policy'),
    compiledToyOptions(),
    async (t) => {
      const w = await setup(t, false, 2, paths);
      const text = await w.review('Assess the implementation.');
      for (const phrase of [major, deviation, 'No current QA plan.', 'QA plan for qa'])
        assert.ok(!text.includes(phrase), phrase);
    },
  );

test(
  'a conflicting QA sequence cannot supply the review plan or open the gate',
  compiledToyOptions(),
  async (t) => {
    const w = await setup(t);
    await w.finish();
    const current = (await w.records())[0]!;
    await w.store.add({ ...current, state: 'blocked' });
    const gate = await w.invoke('gate', '--preliminary', ...w.common);
    assert.notEqual(gate.exit, 0);
    assert.match(JSON.stringify(gate.line), /store_refused|round_conflict/u);
    const text = await w.review('Assess the implementation.');
    assert.ok(text.includes('No current QA plan.'));
    assert.ok(!text.includes('PLAN-MARK'));
  },
);
