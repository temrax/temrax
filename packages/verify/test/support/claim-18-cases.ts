// Helpers shared by claim-18.test.ts and claim-18-2.test.ts. It registers no test.
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { executePlan, type ExecutionRun } from '../../src/index.ts';
import { ends, executionWorld, toyReport, type ExecutionWorld, type Script } from './execution.ts';

export const green = toyReport({ passed: 3, failed: 0 });
export const allGreen = { build: ends(0), alpha: ends(0, green), beta: ends(0, green) };

export function executed(run: ExecutionRun) {
  assert.equal(run.outcome, 'executed');
  return run as Extract<ExecutionRun, { outcome: 'executed' }>;
}
export const resultOf = (run: ReturnType<typeof executed>, world: ExecutionWorld, member: string) =>
  run.obligations.find((entry) => entry.step === world.stepOf(member).id)!;

export async function betaWith(t: TestContext, script: Script) {
  const world = await executionWorld(t);
  const run = executed(await executePlan(world.input({ ...allGreen, beta: script })));
  return { world, run, beta: resultOf(run, world, 'beta') };
}
