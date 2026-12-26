// Earlier runs of a project, put on disk without running anything: each stored a plan of its own and
// started that plan's first step. Digests are invented. Plan `n` names adapter version `n`, also in
// the label of its first step, so a plan or a step taken for the wrong run shows.
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { EvidenceStore } from '@temrax/core/evidence';
import type { BasePlan, Dispatch } from '@temrax/schema/verify';
import { addToStore } from '../../src/digest-store.ts';
import {
  approvalStoreMessage,
  canonicalJson,
  canonicalText,
  createJournal,
  localEvidenceStore,
  recordDigest,
} from '../../src/index.ts';
import type { ToyWorld } from './approved.ts';
import { temporaryFolder } from './world.ts';

export interface EarlierRun {
  readonly run: string;
  readonly plan: BasePlan;
  /** The digest its dispatch names as its base plan. */
  readonly named: string;
}

export const earlierRunId = (n: number) => n.toString(16).padStart(32, '0');

/** Stores plans that differ in the adapter's version and that label: `from`, `from + 1` and so on. */
export async function storePlans(world: ToyWorld, from: number, count: number) {
  const plans = Array.from({ length: count }, (_, index) => ({
    ...world.plan,
    adapter: { ...world.plan.adapter, version: from + index },
    steps: world.plan.steps.map((step, at) =>
      at === 0 ? { ...step, label: `plan-${from + index}` } : step,
    ),
  }));
  await addToStore(world.store, {
    texts: plans.map((plan) => canonicalText(plan)),
    message: approvalStoreMessage,
    broken: 'approval_store_broken',
  });
  return plans;
}

/** Journals run `n` as one that started `step` under the plan `named` and never ended it. */
export async function openRun(
  { world, evidence, journal }: { world: ToyWorld; evidence: EvidenceStore; journal: string },
  n: number,
  plan: BasePlan,
  { named = recordDigest(plan), step = plan.steps[0]!.id } = {},
): Promise<EarlierRun> {
  const run = earlierRunId(n);
  const dispatch: Dispatch = {
    schemaVersion: 1,
    kind: 'dispatch',
    run,
    sequence: 1,
    step,
    attempt: 1,
    binding: { ...world.scaffold.binding, basePlan: named },
    approval: null,
    effective: {
      inputs: 'a'.repeat(64),
      environment: 'b'.repeat(64),
      tool: 'c'.repeat(64),
    },
    acquisition: null,
    startedAt: '2026-12-04T11:00:00.000Z',
  };
  const digest = await evidence.put(Buffer.from(canonicalJson(dispatch)));
  const writer = createJournal(journal, run);
  writer.append({ entry: 'start', sequence: 1, dispatch: digest });
  writer.close();
  return { run, plan, named };
}

export async function earlierRuns(context: TestContext, world: ToyWorld, count: number) {
  const evidence = localEvidenceStore(temporaryFolder(context, 'evidence'));
  const journal = join(temporaryFolder(context, 'journal'), 'runs');
  const place = { world, evidence, journal };
  const plans = await storePlans(world, 1, count);
  const runs: EarlierRun[] = [];
  for (const [index, plan] of plans.entries()) runs.push(await openRun(place, index + 1, plan));
  return { ...place, runs };
}
