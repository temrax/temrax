import test from 'node:test';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { dependency } from './support/review-content.ts';
import { checkSurvivingCredit, neighbourPath } from './support/plan-rows-609.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

for (const [policy, file] of [
  ['repository', dependency],
  ['repository', neighbourPath],
] as const)
  test(`${policy} QA and review survive ${file}`, compiledToyOptions(), (t) =>
    checkSurvivingCredit(t, policy, file),
  );
