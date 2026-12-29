import assert from 'node:assert/strict';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { commit, deliveries, stock } from './support/criteria.ts';
import { example } from './support/deliver-main.ts';
import { setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';
import { baseConfig, requests, tool } from './support/image-reports.ts';
import { launcher } from './support/verify-listing.ts';

test('a different value wins before an outstanding image request, a match reaches that request', async (t) => {
  const files = tool(requests());
  const at = await setup(t, 'command', false, {
    configText: JSON.stringify(baseConfig()),
    files,
  });
  const { work } = at.world;
  appendFileSync(
    join(work, 'tool.mjs'),
    "\nappendFileSync(process.env.TEMRAX_PROOF, 'units-after=' + (2 - 3) + '\\n');\n",
  );
  const { deliver, calls } = deliveries(at);
  commit(work, stock);
  const mismatch = await deliver();
  assert.equal(mismatch.answer.reason, 'result_differs', JSON.stringify(mismatch.answer));
  assert.equal(calls.requests, 0);
  commit(work, 'Criterion units-after: accept the shortage => -1');
  const match = await deliver();
  assert.equal(match.answer.reason, 'image_check_required', JSON.stringify(match.answer));
  assert.deepEqual(at.service.advances(), []);
  assert.equal(git(work, ['for-each-ref', 'refs/temrax/proofs']), '');
});

test('a different value on the locally refreshed tree blocks the branch push', async (t) => {
  const { world, row, ref, run, current, pushes, service } = await example(t);
  appendFileSync(join(world.work, 'src', 'view.test.mjs'), "\nexport const name='units-after';\n");
  const head = commit(world.work, stock);
  row.head = head;
  git(world.work, ['push', '--quiet', world.bare, head + ':' + ref]);
  // The fixture's Vitest launcher emits the observation on its one passing case.
  writeFileSync(
    join(world.work, 'node_modules', 'vitest', 'vitest.mjs'),
    launcher.replace(
      '</testcase>',
      '<properties><property name="units-after" value="-1"/></properties></testcase>',
    ),
  );
  assert.equal(await run(), 1, JSON.stringify(world.last()));
  assert.equal(world.last().reason, 'result_differs', JSON.stringify(world.last()));
  assert.notEqual(current(), head);
  assert.equal(world.tip(ref), head);
  assert.deepEqual(pushes, []);
  assert.deepEqual(service.advances(), []);
});

test('a result demonstrated only by a new line needs no test by that name', async (t) => {
  const at = await setup(t);
  const { work } = at.world;
  commit(
    work,
    'Criterion install-doc in ui/screen.ts: show the second version => export const screen = 2;',
  );
  const { exit, answer } = await deliveries(at).deliver();
  assert.equal(exit, 0, JSON.stringify(answer));
  assert.ok(
    answer.message.startsWith('Verified: 1 of 1 criterion, checked by a line in ui/screen.ts. '),
    answer.message,
  );
  assert.equal(answer.proof.criteria[0].by, 'file');
});
