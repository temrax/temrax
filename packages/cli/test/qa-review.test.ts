import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { pairViews } from '../src/gate-views.ts';
import { placesOf } from '../src/places.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { NAME, PULL } from './support/gate-world.ts';
import { gitPath } from './support/world.ts';
import { answer, major, deviation, setup } from './support/qa-world.ts';

test(
  'ready QA recovers a malformed draft answer even with one review round',
  compiledToyOptions(),
  async (t) => {
    const w = await setup(t, false, 1);
    w.respond('owner needed\nfinished');
    const { exit, line } = await w.invoke('qa');
    assert.notEqual(exit, 0);
    assert.match(JSON.stringify(line), /blocked/u);
    assert.deepEqual(
      (await w.records()).map((r) => [r.operation, r.state]),
      [['qa', 'blocked']],
    );
    await w.judge('result_blocked');
    w.row.draft = false;
    w.respond('finished\nPLAN-MARK');
    await w.finish();
    assert.equal(w.calls().length, 2);
    await w.judge();
    const status = () =>
      w.invoke('review', 'status', ...w.common, '--role', 'qa', '--operation', 'role');
    const unused = await status();
    assert.equal(unused.exit, 0, JSON.stringify(unused.line));
    assert.deepEqual(unused.line.records, []);
    assert.equal(unused.line.plan.round, 1);
    // The role may use sequence one even when a QA result has that number.
    // Use the role's actual base/head view. The base-only QA view cannot
    // establish the history of a role, even under the same assignment name.
    const first = (await w.records()).find((r) => r.binding.assignment.round === 1)!;
    const { base, head } = w.row;
    const { sha256, paths } = await pairViews(w.host, placesOf(w.world.home), {
      repository: w.work,
      git: gitPath(),
    })(
      { base, head, operation: 'role', provider: first.profile.used.provider },
      resolveConfig({ project: w.local('show', base + ':temrax.config.json') }),
    );
    await w.store.add({
      ...first,
      operation: 'role',
      binding: { ...first.binding, base, head, view: { sha256, paths } },
    });
    const used = await status();
    assert.equal(used.exit, 0, JSON.stringify(used.line));
    assert.equal(used.line.records.length, 1, JSON.stringify(used.line));
    assert.equal(used.line.records[0].round, 1);
    await w.judge();
  },
);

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

for (const stale of [false, true])
  test(
    'review includes the QA instructions and ' +
      (stale ? 'the missing-plan line' : 'the exact report'),
    compiledToyOptions(),
    async (t) => {
      const w = await setup(t);
      const body = stale ? answer : answer + '\n' + major;
      w.respond(body);
      await w.finish();
      if (stale) w.order.body += ' edited';
      const text = await w.review(
        stale ? 'Check the implementation.' : 'Check the implementation. ' + major,
      );
      assert.equal(text.split(major).length - 1, stale ? 1 : 3);
      assert.equal(text.split(deviation).length - 1, 1);
      assert.equal(text.split('No current QA plan.').length - 1, stale ? 1 : 0);
      if (stale) assert.ok(!text.includes('PLAN-MARK'));
      else assert.ok(text.includes(body));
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
