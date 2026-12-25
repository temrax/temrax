import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { pairViews } from '../src/gate-views.ts';
import { placesOf } from '../src/places.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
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
