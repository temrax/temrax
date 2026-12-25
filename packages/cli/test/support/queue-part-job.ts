// Exercise the actual queue command, verifyQueueRun and runVerificationPart in one process.
// Supply the checkout, adapter, approval store, admission answer and dispatches at their
// module boundaries. No repository, helper, slot or candidate process is started.
import { registerHooks } from 'node:module';
import type { EffectiveConfig } from '@temrax/core/config';
import { evidenceSettings } from '@temrax/core/evidence';
import type { BasePlan, StepBody } from '@temrax/schema/verify';
import {
  canonicalJson,
  recordDigest,
  localEvidenceStore as evidenceStore,
  type AdmissionInput,
  type ApprovalRecords,
  type ExecutionInput,
  type ExecutionRun,
  type GitRepository,
  type ObligationResult,
  type VerificationInput,
} from '@temrax/verify';
import { inventoryAnswer } from '../../../verify/test/support/verification.ts';
import type { VerifyPlaces } from '../../src/verify-plan.ts';

export * from '@temrax/verify';
export {
  PlanStopped,
  knownEnvironment,
  verifyPlaces,
  countInventory,
} from '../../src/verify-plan.ts';
export {
  finishWindow,
  hostPseudonym,
  isMarkerOperation,
  MARKER_OPERATIONS,
  startWindow,
  verifyMarker,
} from '../../src/verify-marker.ts';

export let runVerificationPart: typeof import('@temrax/verify').runVerificationPart;

/** Only these three fresh module instances see the doubles, even in a shared test worker. */
export async function partCommand(): Promise<typeof import('../../src/verify.ts').verify> {
  const cli = import.meta.resolve('../../src/verify.ts?part-job');
  const queue = import.meta.resolve('../../src/verify-queue-run.ts?part-job');
  const verification = import.meta.resolve('../../../verify/src/verification.ts?part-job');
  const doubles = new Map([
    [cli, ['@temrax/verify', './verify-marker.ts', '@temrax/slots']],
    [queue, ['@temrax/verify', './verify-plan.ts']],
    [verification, ['./admission.ts', './approval-store.ts', './execution.ts', './provenance.ts']],
  ]);
  const hook = registerHooks({
    resolve(specifier, context, next) {
      const parent = context.parentURL;
      const source = specifier.replace(/\.js$/, '.ts');
      if (parent === cli && source === './verify-queue-run.ts')
        return { url: queue, shortCircuit: true };
      if (parent && doubles.get(parent)?.includes(source))
        return { url: import.meta.url, shortCircuit: true };
      return next(specifier, context);
    },
  });
  try {
    const runPart = (await import(verification)).runVerificationPart;
    runVerificationPart = (input, plan, index) => runPart(partInput(input), plan, index);
    return (await import(cli)).verify;
  } finally {
    hook.deregister();
  }
}

export type PartChange = 'refusedInventory' | 'listed';

function partInput(input: VerificationInput): VerificationInput {
  if (job.partChange === 'refusedInventory')
    return { ...input, inventory: { outcome: 'refused', reason: 'tool_failed' } };
  if (job.partChange === 'listed')
    return { ...input, inventory: inventoryAnswer(input.admission.basePlan) };
  return input;
}

interface Checkout {
  config: EffectiveConfig;
  group: string;
  tree: string;
  replan: BasePlan;
  incomplete: boolean;
  dirty: boolean;
  failedListing?: boolean;
  partChange?: PartChange;
  onDispatch(input: ExecutionInput): void;
}

interface Job extends Checkout {
  stored?: ApprovalRecords;
  submitted: readonly StepBody[];
  writes: string[];
}

let job: Job;
export function checkout(input: Checkout): Job {
  job = { ...input, submitted: [], writes: [] };
  return job;
}

export const resolveCommit = () => job.group;
export const journalFolder = (_candidate: GitRepository, _ref: string, places: VerifyPlaces) =>
  places.journal;
export function knownFailingFolder(): never {
  throw new Error('a server part names no known failures');
}
export const openSlots = () => ({});
export const slotJobRoot = (root: string) => root;
export function currentReceipts(): never {
  throw new Error('a server part must never look for a local delivery result');
}

export function runVerification(): never {
  throw Error('a part entered whole-plan verification');
}
export function baseConfiguration() {
  const { config } = job;
  return { config, settings: evidenceSettings(config), digest: job.replan.configuration };
}
export const readBase = baseConfiguration;

export function planCandidate({ candidate }: { candidate: GitRepository }) {
  const facts = new Map(
    job.replan.steps.map((step) => [
      step.id,
      { qualification: { outcome: 'qualified', reason: null }, report: null, listing: null },
    ]),
  );
  return {
    candidate,
    base: job.replan.base,
    basePlan: job.replan,
    facts,
    configuration: baseConfiguration(),
    adapter: {
      layout: () => ({ outcome: 'answered', output: { classes: [] } }),
      inventory: (tests: StepBody[]) => ({
        outcome: 'answered',
        output: {
          steps: tests.map((step) => ({
            step: step.id,
            outcome: job.failedListing ? 'failed' : 'not_listable',
            files: null,
          })),
        },
      }),
    },
  };
}

export function storeApproval(_store: unknown, records: ApprovalRecords) {
  job.stored = records;
  return recordDigest(records.approval);
}
export const readApproval = () => job.stored?.approval;
export const readStoredRecord = () => job.stored?.scaffold;

export function admitPlan(input: AdmissionInput) {
  const approval = job.stored?.approval;
  if (!approval && !input.fullSelection) throw new Error('No confirmation for the team job');
  const steps = input.basePlan.steps;
  job.submitted = steps;
  if (job.dirty) return { outcome: 'refused', reason: 'dirty_tree' };
  return {
    outcome: 'admitted',
    binding: approval?.binding ?? {
      head: job.group,
      tree: job.tree,
      base: input.base,
      package: input.contract.package,
      contract: recordDigest(input.contract),
      profile: input.profile,
      basePlan: recordDigest(input.basePlan),
    },
    approval: input.approval,
    scaffold: approval?.scaffold ?? input.approval,
    steps: job.incomplete ? steps.filter((step) => step.label !== 'format') : steps,
  };
}

export function localEvidenceStore(root: string) {
  const store = evidenceStore(root);
  return {
    ...store,
    put(bytes: Uint8Array) {
      job.writes.push(JSON.parse(Buffer.from(bytes).toString()).kind);
      return store.put(bytes);
    },
  };
}

/** Record what would actually start, independently of what V puts in its manifest. */
export async function executePlan(input: ExecutionInput): Promise<ExecutionRun> {
  job.onDispatch(input);
  const put = (item: unknown) => input.store.put(Buffer.from(canonicalJson(item)));
  const obligations: ObligationResult[] = [];
  for (const { step } of input.obligations) {
    const dispatch = await put({ kind: 'dispatch', run: input.run, step: step.id });
    const cases =
      step.class === 'test'
        ? { total: step.members.length, passed: step.members.length, failed: 0, skipped: 0 }
        : null;
    const record = await put({
      kind: 'step-record',
      schemaVersion: 1,
      run: input.run,
      step: step.id,
      class: step.class,
      attempt: 1,
      origin: 'fresh',
      original: null,
      outcome: 'passed',
      receipt: {
        dispatch,
        endedAt: '2026-12-11T12:01:00Z',
        exit: 0,
        report: cases ? dispatch : null,
        cases,
        outputs: null,
      },
    });
    const files = step.members.map((path) => ({ path, testKind: 'node', cases: 1, failed: 0 }));
    obligations.push({
      step: step.id,
      outcome: 'passed',
      reused: null,
      cases,
      evidence: cases ? { cases, files, fingerprint: null, images: [] } : null,
      attempts: [
        {
          attempt: 1,
          sequence: obligations.length,
          record,
          dispatch,
          execution: dispatch,
          outcome: 'ended',
        },
      ],
    });
  }
  return {
    outcome: 'executed',
    verdict: 'passed',
    reason: null,
    run: input.run,
    journal: input.journal,
    locked: [],
    releases: [],
    reuse: { state: 'not_requested', fresh: [] },
    obligations,
  };
}
