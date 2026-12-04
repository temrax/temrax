// Shared parts of the claim 3 cases: the toy reports, the grant, run identities, result lookups,
// the execution input of a run with the plan's records and a reuse request, and a re-admission after
// a commit. Paths, digests and the grant are invented.
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { BasePlan } from '@temrax/schema/verify';
import {
  admitPlan,
  planBinding,
  planScaffold,
  type AdmittedPlan,
  type ExecutionInput,
  type ExecutionRun,
  type ReuseGrant,
} from '../../src/index.ts';
import { ends, toyReport, type ExecutionWorld } from './execution.ts';

export const green = toyReport({ passed: 3, failed: 0 });
export const red = toyReport({ passed: 2, failed: 1 });
export const allGreen = { build: ends(0), alpha: ends(0, green), beta: ends(0, green) };
// An invented grant: the toy adapter's name and version, a made-up evidence digest.
export const grant: ReuseGrant = { adapter: 'toy-stack', version: 1, evidence: 'f'.repeat(64) };
export const runId = (n: number) => n.toString(16).padStart(32, '0');

export function executed(run: ExecutionRun) {
  assert.equal(run.outcome, 'executed', JSON.stringify(run));
  return run as Extract<ExecutionRun, { outcome: 'executed' }>;
}
export const resultOf = (run: ReturnType<typeof executed>, world: ExecutionWorld, member: string) =>
  run.obligations.find((entry) => entry.step === world.stepOf(member).id)!;
export const reasonOf = (run: ReturnType<typeof executed>, world: ExecutionWorld, member: string) =>
  run.reuse.fresh.find((entry) => entry.step === world.stepOf(member).id)?.reason ?? null;
export const reusedOf = (
  run: ReturnType<typeof executed>,
  world: ExecutionWorld,
  member: string,
) => {
  const result = resultOf(run, world, member);
  return result.outcome === 'passed' ? result.reused : null;
};
export const callsOf = (world: ExecutionWorld, member: string) =>
  world.witnessed.filter((call) => call.member === member).length;

/** The execution input of run `n` with the plan's records and a reuse request. */
export function withReuse(
  world: ExecutionWorld,
  scripts: Parameters<ExecutionWorld['input']>[0],
  n: number,
  overrides: Partial<ExecutionInput> = {},
  plan: { admission: AdmittedPlan; basePlan: BasePlan } | null = null,
): ExecutionInput {
  // The reports of an earlier run are in the evidence store; a verify command clears its report
  // folder before the next run (a project ignores it), so the checkout starts clean.
  rmSync(join(world.world.toy.repository, '.toy-reports'), { recursive: true, force: true });
  return world.input(scripts, {
    run: runId(n),
    ...(plan === null ? {} : { admission: plan.admission }),
    records: {
      basePlan: plan?.basePlan ?? world.world.plan,
      contract: world.world.contract,
      approvals: world.world.store,
    },
    reuse: { grant, resume: null },
    ...overrides,
  });
}

/** Commits `files` on the candidate and admits the plan of the new head. */
export async function readmit(world: ExecutionWorld, files: Readonly<Record<string, string>>) {
  const toy = world.world.toy;
  // The earlier run's reports are not part of the change.
  rmSync(join(toy.repository, '.toy-reports'), { recursive: true, force: true });
  toy.commit(files, 'Toy follow-up');
  rmSync(join(world.world.toy.repository, '.toy-reports'), { recursive: true, force: true });
  const { plan, inventory } = await world.world.planNow();
  const binding = planBinding({
    head: toy.run('rev-parse', 'HEAD'),
    tree: toy.run('rev-parse', 'HEAD^{tree}'),
    base: world.world.base,
    contract: world.world.contract,
    profile: world.admission.binding.profile,
    basePlan: plan,
  });
  const scaffold = planScaffold({ binding, basePlan: plan, inventory });
  const approval = await world.world.approve({}, scaffold, plan);
  const admitted = await admitPlan(world.world.admission({ basePlan: plan, inventory, approval }));
  assert.equal(admitted.outcome, 'admitted');
  return { admission: admitted as AdmittedPlan, basePlan: plan };
}
