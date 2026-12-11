// A toy world for whole verification runs: inventory answers of a toy stack adapter, approvals of
// the scaffold those answers give, and `runVerification` over the scripted slots of the execution
// world. Reports, counts and names are invented.
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { StackResult } from '@temrax/core/evidence';
import type {
  BasePlan,
  PlanApproval,
  PlanApprovalV1,
  PlanScaffold,
  StepBody,
} from '@temrax/schema/verify';
import {
  countCases,
  inventorySteps,
  planBinding,
  planScaffold,
  recordDigest,
  runVerification,
  type ExecutionInput,
  type Verification,
  type GrowthHistory,
} from '../../src/index.ts';
import type { WorldOptions } from './approved.ts';
import { ends, executionWorld, toyReport, type ExecutionWorld, type Script } from './execution.ts';
import { toyLayout } from './world.ts';

export type Listing = number | 'not_listable' | 'failed';

/** The toy member of a test step: `alpha` for `toy/test/alpha.test.ts`. */
export const memberName = (step: StepBody) =>
  step.members[0]!.split('/')
    .at(-1)!
    .replace(/\.test\.ts$/u, '');

/** A toy inventory answer: per member the listed cases (3 by default) or its outcome. */
export function inventoryAnswer(
  plan: BasePlan,
  listing: Readonly<Record<string, Listing>> = {},
): StackResult<'inventory'> {
  return {
    outcome: 'answered',
    output: {
      steps: inventorySteps(plan).map((step) => {
        const value = listing[memberName(step)] ?? 3;
        return typeof value === 'number'
          ? {
              step: step.id,
              outcome: 'listed' as const,
              files: [{ path: step.members[0]!, testKind: step.testKind!, cases: value }],
            }
          : { step: step.id, outcome: value, files: null };
      }),
    },
  };
}

/** Scripts where every test reports `cases` passed cases (3 by default) and the build passes. */
export function passing(cases: Readonly<Record<string, number>> = {}): Record<string, Script> {
  return {
    build: ends(0),
    alpha: ends(0, toyReport({ passed: cases.alpha ?? 3, failed: 0 })),
    beta: ends(0, toyReport({ passed: cases.beta ?? 3, failed: 0 })),
  };
}

export interface CountedApproval {
  readonly digest: string;
  readonly scaffold: PlanScaffold;
  readonly scaffoldDigest: string;
}
export interface VerificationWorld extends ExecutionWorld {
  /** Stores an approval of the scaffold that `answer` gives at the checkout's head. */
  approveCounted(
    answer: StackResult<'inventory'>,
    overrides?: Partial<PlanApprovalV1>,
    plan?: BasePlan,
  ): Promise<CountedApproval>;
  /** Runs one verification of the checkout's head under `approval` with a new run ID. */
  verify(
    answer: StackResult<'inventory'>,
    approval: string,
    scripts: Readonly<Record<string, Script | readonly Script[]>>,
    plan?: BasePlan,
    run?: string,
    /** More execution input: reuse, records. */
    extra?: Partial<ExecutionInput>,
    /** The server's growth history, in place of the approval store and the journal (row M7.6b). */
    history?: GrowthHistory,
  ): Promise<Verification>;
}

export const newRun = () => randomBytes(16).toString('hex');

export async function verificationWorld(
  context: TestContext,
  options: WorldOptions & { readonly environment?: Readonly<Record<string, string>> } = {},
): Promise<VerificationWorld> {
  const execution = await executionWorld(context, options);
  const { world } = execution;
  const approveCounted: VerificationWorld['approveCounted'] = async (
    answer,
    overrides = {},
    plan = world.plan,
  ) => {
    const count = countCases(plan, answer);
    if (count.outcome !== 'counted') throw new Error('toy inventory missing');
    const binding = planBinding({
      head: world.toy.run('rev-parse', 'HEAD'),
      tree: world.toy.run('rev-parse', 'HEAD^{tree}'),
      base: plan.base,
      contract: world.contract,
      profile: execution.admission.binding.profile,
      basePlan: plan,
    });
    const scaffold = planScaffold({ binding, basePlan: plan, inventory: count.inventory });
    const digest = await world.approve(overrides, scaffold, plan);
    return { digest, scaffold, scaffoldDigest: recordDigest(scaffold) };
  };
  const verify: VerificationWorld['verify'] = (
    answer,
    approval,
    scripts,
    plan = world.plan,
    run = newRun(),
    extra = {},
    history,
  ) => {
    // Each run starts on a clean checkout: the reports of the run before go.
    rmSync(join(world.toy.repository, '.toy-reports'), { recursive: true, force: true });
    const { admission: _admission, ...input } = execution.input(scripts, { run, ...extra });
    const { inventory: _inventory, ...admit } = world.admission({
      approval,
      basePlan: plan,
      layout: toyLayout(plan.changed),
    });
    return runVerification({
      admission: admit,
      inventory: answer,
      execution: { ...input, obligations: execution.obligations() },
      ...(history === undefined ? {} : { history }),
    });
  };
  return { ...execution, approveCounted, verify };
}
