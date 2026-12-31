import assert from 'node:assert/strict';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { fixture } from './support/image-delivery.ts';
import { hero, requests } from './support/image-reports.ts';
import { jpeg } from '../../router/test/support/pictures.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('D1, Major 5, Minor 8: one retry after no merges and deliver shows both attempts with first reason and who answered', async (t) => {
  const f = await fixture(t, requests());
  const firstStop = await f.deliver('image_check_required');
  assert.equal(firstStop.picture, hero.picture);
  assert.equal(firstStop.next, 'temrax image check --from-tests');

  // 1st attempt says no.
  await f.check('no', 'The heading is cut off on the right.');
  await f.deliver('image_check_required');

  // A malformed answer does not consume the allowed retry.
  await f.check('malformed');
  await f.deliver('image_check_required');

  // 2nd valid answer says yes -> allowed!
  const { project } = await f.check('yes', 'The full heading fits cleanly.');
  const original = readFileSync(project);
  writeFileSync(
    project,
    JSON.stringify({ schemaVersion: 1, name: 'a'.repeat(64), folder: 'b'.repeat(64) }),
  );
  await f.deliver('image_check_required');
  writeFileSync(project, original);

  const merged = await f.deliver(null);
  assert.equal(f.starts(), 1);
  // Deliver shows both attempts, with the first attempt's reason and model/tokens/cost (Major 5 & Minor 8).
  assert.equal(merged.imageChecks.attempts.length, 2);
  assert.equal(merged.imageChecks.attempts[0].passed, false);
  assert.equal(
    merged.imageChecks.attempts[0].decisions[0].reason,
    'The heading is cut off on the right.',
  );
  assert.equal(merged.imageChecks.attempts[0].answer.model, 'gpt-6.1-sol');
  assert.equal(merged.imageChecks.attempts[1].passed, true);
  assert.equal(merged.imageChecks.attempts[1].answer.model, 'gpt-6.1-sol');
  assert.deepEqual(merged.imageChecks.attempts[1].answer.usage, {
    inputTokens: 1000,
    outputTokens: 200,
  });
});

test('Major 5: two no answers stand with zero further model calls until a picture or claim changes', async (t) => {
  const f = await fixture(t, requests());
  await f.deliver('image_check_required');
  const first = await f.check('no', 'First defect.');
  await f.check('no', 'Still defective.');
  assert.equal(f.checkCalls(), 2);

  // Even deleting the first failed result.json cannot reset the 2-failure limit.
  unlinkSync(first.result);

  // A 3rd check on the identical batch must NOT call the model and must refuse.
  const third = await f.check('yes', 'Trying again', 1);
  assert.equal(f.checkCalls(), 2);
  assert.equal(third.line.reason, 'image_retries_exhausted');
  assert.equal(third.line.reused, true);
  assert.equal(third.line.attempts.length, 2);

  // Delivery stays blocked with an actionable next step.
  const blocked = await f.deliver('image_retries_exhausted');
  assert.match(blocked.next, /Change the picture or claim.*temrax verify run/u);

  // Changing the picture or claim unlocks a fresh check and merges.
  f.change(requests({}, jpeg));
  await f.deliver('image_check_required');
  await f.check('yes', 'Fixed in new capture.');
  assert.equal(f.checkCalls(), 3);
  await f.deliver(null);
});
