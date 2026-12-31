// Invalidation, refused-request retries, and actionable next steps for image delivery.
import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './support/image-delivery.ts';
import { hero, requests } from './support/image-reports.ts';
import { jpeg } from '../../router/test/support/pictures.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('D2: a change of bytes, expectation or capture invalidates the judgement', async (t) => {
  const f = await fixture(t, requests());
  await f.deliver('image_check_required');
  await f.check('yes');
  for (const changed of [
    requests({}, jpeg),
    requests({ expectation: 'The link is red' }),
    requests({ capture: 'Dark' }),
  ]) {
    f.change(changed);
    await f.deliver('image_check_required');
  }
});

test('D3: retrying a refused request cannot pass on the saved test digest', async (t) => {
  const f = await fixture(t, { ...requests(), 'bad.json': '[]' });
  await f.invalid();
  await f.invalid();
});

test('Major 3: next steps are actionable when image_demand_missing or image-checker is unconfigured', async (t) => {
  const f = await fixture(t, {}, true, { assigned: false });
  const { id, picture, expectation } = hero;
  await f.plan('finished\nIMAGE ' + JSON.stringify({ id, picture, expectation }));
  const missing = await f.deliver('image_demand_missing');
  assert.notEqual(missing.next, 'temrax image check --from-tests');
  assert.match(missing.next, /temrax agents set --image on/u);

  const g = await fixture(t, {}, true, { assigned: true, attachments: true });
  await g.plan('finished\nIMAGE ' + JSON.stringify({ id, picture, expectation }));
  const missingConfigured = await g.deliver('image_demand_missing');
  assert.notEqual(missingConfigured.next, 'temrax image check --from-tests');
  assert.match(missingConfigured.next, /TEMRAX_IMAGE_REPORTS.*temrax verify run/u);
});
