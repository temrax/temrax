import assert from 'node:assert/strict';
import test from 'node:test';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { dependency } from './support/review-content.ts';
import {
  checkCredit,
  checkSurvivingCredit,
  finishPlan,
  providerJobs,
  readStatus,
  setupCaller,
} from './support/plan-rows-609.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test(`narrow QA and review survive ${dependency}`, compiledToyOptions(), (t) =>
  checkSurvivingCredit(t, 'narrow', dependency),
);

test(
  'aligned protection stales the original QA plan on both pairs',
  compiledToyOptions(),
  async (t) => {
    const w = await setupCaller(t, 'protected');
    const digest = await finishPlan(w);
    w.row.draft = false;
    await w.review('Check the caller.');
    const calls = providerJobs(w);
    w.move();
    for (const phase of ['pending', 'integrated']) {
      if (phase === 'integrated') w.integrate();
      await readStatus(w, true);
      await checkCredit(w, digest, true, []);
      assert.deepEqual(providerJobs(w), calls);
    }
  },
);
