// G's admission of job V's records in the queue run (stage 1b, row M7.6a; the M7.6 design note,
// section 3): V runs candidate code, so G takes V's green record, step records and dispatches only
// from V's artifact of G's own run and attempt, bound by its manifest to the run, the workflow, the
// subject, the pin, the plan P made, and the full expected set of obligations. The checks run in a
// fixed order and the first that fails names the refusal; a refusal is a reason of G's decision.
// Pure: G's collection lists and reads the artifacts and hands them here.
import { createHash } from 'node:crypto';
import {
  CiRecordRefusal,
  parseCiRecord,
  type CiCaseInventory,
  type CiVerifyPlan,
  type CiVerifyRun,
} from '@temrax/schema/ci';
import {
  parseVerifyRecord,
  VerifyRecordRefusal,
  type BasePlan,
  type Dispatch,
  type GreenRecord,
  type Confirmation,
  type PlanBinding,
  type PlanScaffold,
  type StepClass,
  type StepRecord,
} from '@temrax/schema/verify';
import {
  canonicalJson,
  chooseBasis,
  isConfirmation,
  correspondence,
  growthAfterRun,
  growthBeforeStart,
  growthHistory,
  planScaffold,
  recordDigest,
  serverApproval,
  transferConfirmation,
  VerifyRefusal,
  type Confirmed,
  type History,
} from '@temrax/verify';
import type { EffectiveConfig } from '@temrax/core/config';
import type { VerifyInput } from './types.ts';

/** What G knows of its own run before it reads V's artifact. */
export interface RunContext {
  readonly repository: string;
  readonly run: { readonly id: string; readonly attempt: number };
  readonly workflow: { readonly ref: string; readonly sha: string };
  /** B, H, Q, T and the pull request. */
  readonly subject: CiVerifyRun['subject'];
  readonly pin: { readonly tag: string; readonly commit: string };
}

/** The plan P made for the run, as G holds it: the digests V must name and the expected set. */
export interface ExpectedPlan {
  readonly basePlan: string;
  readonly confirmation: string;
  readonly contract: string;
  readonly profile: string;
  /** The package the server binding names. */
  readonly package: string;
  /** The step identities V must run, sorted. */
  readonly obligations: readonly string[];
  /** The class each obligation has in P's base plan. */
  readonly classes: ReadonlyMap<string, StepClass>;
  /**
   * The scaffold G rebuilds from P's base plan and binding with V's case inventory, and the server
   * approval derived from it (`serverApproval` of `@temrax/verify`): their digests.
   */
  derive(inventory: CiCaseInventory): {
    readonly scaffold: string;
    readonly serverApproval: string;
  };
}

/** One artifact of G's own run, as the collection read it, or `unreadable` for a broken archive. */
export interface RunArtifact {
  readonly name: string;
  readonly content:
    { readonly manifest: string; readonly files: ReadonlyMap<string, Uint8Array> } | 'unreadable';
}

export type VerifyRunRefusalCode =
  | 'artifact_missing'
  | 'artifact_ambiguous'
  | 'artifact_unreadable'
  | 'manifest_unreadable'
  | 'artifact_foreign_run'
  | 'artifact_foreign_attempt'
  | 'artifact_foreign_workflow'
  | 'artifact_subject_mismatch'
  | 'artifact_pin_mismatch'
  | 'artifact_plan_mismatch'
  | 'obligations_incomplete'
  | 'evidence_unbound'
  | 'receipt_unbound'
  | 'green_unbound';

export type VerifyRunAdmission =
  | {
      readonly status: 'admitted';
      readonly manifest: CiVerifyRun;
      readonly green: GreenRecord;
      readonly steps: readonly StepRecord[];
      /** The record files of exactly the artifact admitted, by digest. */
      readonly files: ReadonlyMap<string, Uint8Array>;
    }
  /** The artifact is bound, but V wrote no green record: a step failed or did not run. */
  | { readonly status: 'failed'; readonly manifest: CiVerifyRun }
  | { readonly status: 'refused'; readonly code: VerifyRunRefusalCode };

/** The name of V's artifact for one attempt of the run. */
export const verifyArtifactName = (attempt: number) => `temrax-verify-${attempt}`;

class Refused extends Error {
  readonly code: VerifyRunRefusalCode;
  constructor(code: VerifyRunRefusalCode) {
    super(code);
    this.code = code;
  }
}
const refuse = (code: VerifyRunRefusalCode): never => {
  throw new Refused(code);
};
// Key order is no fact: a manifest is compared by its canonical form.
const same = (left: unknown, right: unknown) => canonicalJson(left) === canonicalJson(right);
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const exactUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** A record file the manifest names, read by its exact reader; `code` when it is not one. */
function recordOf<K extends 'green-record' | 'step-record' | 'dispatch'>(
  files: ReadonlyMap<string, Uint8Array>,
  digest: string,
  kind: K,
  code: VerifyRunRefusalCode,
) {
  const bytes = files.get(digest);
  if (bytes === undefined) return refuse(code);
  try {
    return parseVerifyRecord(exactUtf8.decode(bytes), kind);
  } catch (error) {
    if (error instanceof VerifyRecordRefusal || error instanceof TypeError) return refuse(code);
    throw error;
  }
}

/**
 * Admits V's records for the run in `context` under the plan `plan`, from the artifacts of the
 * run's own listing. The order of the checks is the order of the refusal codes above.
 */
export function admitVerifyRun(
  context: RunContext,
  plan: ExpectedPlan,
  artifacts: readonly RunArtifact[],
): VerifyRunAdmission {
  try {
    const named = artifacts.filter(
      (artifact) => artifact.name === verifyArtifactName(context.run.attempt),
    );
    if (named.length === 0) refuse('artifact_missing');
    if (named.length > 1) refuse('artifact_ambiguous');
    const content = named[0]!.content;
    if (content === 'unreadable') return refuse('artifact_unreadable');
    let manifest: CiVerifyRun;
    try {
      manifest = parseCiRecord(content.manifest, 'ci-verify-run');
    } catch (error) {
      if (error instanceof CiRecordRefusal) return refuse('manifest_unreadable');
      throw error;
    }
    if (manifest.repository !== context.repository || manifest.run.id !== context.run.id)
      refuse('artifact_foreign_run');
    if (manifest.run.attempt !== context.run.attempt) refuse('artifact_foreign_attempt');
    if (!same(manifest.workflow, context.workflow)) refuse('artifact_foreign_workflow');
    if (!same(manifest.subject, context.subject)) refuse('artifact_subject_mismatch');
    if (!same(manifest.pin, context.pin)) refuse('artifact_pin_mismatch');
    const { basePlan, confirmation, contract, profile } = plan;
    const { scaffold, serverApproval } = plan.derive(manifest.inventory);
    if (!same(manifest.plan, { basePlan, serverApproval, confirmation, contract, profile }))
      refuse('artifact_plan_mismatch');
    if (!same(manifest.obligations, plan.obligations)) refuse('obligations_incomplete');
    // Every file is a record the manifest names, under the digest of its own bytes, and every
    // named record is there.
    const { files } = content;
    if (
      files.size !== manifest.records.length ||
      manifest.records.some((digest) => {
        const bytes = files.get(digest);
        return bytes === undefined || sha256(bytes) !== digest;
      })
    )
      refuse('evidence_unbound');
    if (manifest.green === null) return { status: 'failed', manifest };
    const green = recordOf(files, manifest.green, 'green-record', 'green_unbound');
    const expectedBinding: PlanBinding = {
      head: context.subject.group,
      tree: context.subject.tree,
      base: context.subject.base,
      package: plan.package,
      contract,
      profile,
      basePlan,
    };
    if (
      !same(green.binding, expectedBinding) ||
      green.scaffold !== scaffold ||
      green.approval !== serverApproval
    )
      refuse('green_unbound');
    if (
      !same(
        green.steps.map((entry) => entry.step),
        plan.obligations,
      )
    )
      refuse('obligations_incomplete');
    // Each step's record is of the green record's verify run, of the class P planned for the step,
    // fresh and passed, and its receipt names a dispatch of that step in the same run under the
    // green record's binding and the server approval.
    const steps: StepRecord[] = [];
    for (const entry of green.steps) {
      const step = recordOf(files, entry.record, 'step-record', 'receipt_unbound');
      if (
        step.step !== entry.step ||
        step.run !== green.run ||
        step.class !== plan.classes.get(entry.step) ||
        step.outcome !== 'passed' ||
        step.origin !== 'fresh' ||
        step.receipt === null
      )
        refuse('receipt_unbound');
      const dispatch: Dispatch = recordOf(
        files,
        step.receipt!.dispatch,
        'dispatch',
        'receipt_unbound',
      );
      if (
        dispatch.step !== entry.step ||
        dispatch.run !== green.run ||
        dispatch.attempt !== step.attempt ||
        !same(dispatch.binding, green.binding) ||
        dispatch.approval !== serverApproval
      )
        refuse('receipt_unbound');
      steps.push(step);
    }
    return { status: 'admitted', manifest, green, steps, files: content.files };
  } catch (error) {
    if (error instanceof Refused) return { status: 'refused', code: error.code };
    throw error;
  }
}

/** The records P's artifact carries, by digest, as their texts. */
export type PlanRecords = ReadonlyMap<string, string>;

export type VerifyRunJudgement =
  | {
      readonly status: 'verified';
      /** The green record's digest, as V's manifest names it and its file is stored. */
      readonly digest: string;
      readonly green: GreenRecord;
      readonly steps: readonly StepRecord[];
      /** The server approval G derived and V ran under. */
      readonly serverApproval: Confirmation;
      /** The scaffold G derived from V's inventory, and the base plan it binds. */
      readonly scaffold: PlanScaffold;
      readonly basePlan: BasePlan;
      /** The record files of the admitted artifact, the one of this attempt, by digest. */
      readonly files: ReadonlyMap<string, Uint8Array>;
    }
  | { readonly status: 'failed' }
  | {
      readonly status: 'refused';
      readonly code: VerifyRunRefusalCode | 'plan_missing' | 'plan_unreadable' | 'plan_foreign';
    }
  | {
      readonly status: 'confirmation_stale';
      readonly detail: string;
    }
  /** V's artifact is bound, but G's own growth check does not pass: G's decision is binding. */
  | {
      readonly status: 'growth_blocked';
      readonly reason: 'inventory_missing' | 'growth_unapproved';
    };

/**
 * What G judges growth with (stage 1b, row M7.6b): the history of its own donor (`null` without
 * one) and the growth threshold of the base's configuration.
 */
export interface ServerGrowth {
  readonly config?: EffectiveConfig;
  readonly history: History | null;
  readonly threshold: number;
}

/** A record P's artifact carries, read by its exact reader; `plan_unreadable` otherwise. */
function planRecord<K extends 'base-plan' | 'plan-approval' | 'plan-scaffold'>(
  records: PlanRecords,
  digest: string,
  kind: K,
) {
  const text = records.get(digest);
  if (text === undefined) throw new PlanUnreadable();
  try {
    return parseVerifyRecord(text, kind);
  } catch (error) {
    if (error instanceof VerifyRecordRefusal) throw new PlanUnreadable();
    throw error;
  }
}
class PlanUnreadable extends Error {}

/**
 * G's judgement of V in the queue run: P's plan and the records it carries, V's artifacts of G's own
 * run, and the confirmation applied once more with V's inventory. The scaffold and the server
 * approval are derived from P's plan and V's inventory (V counts the cases: the stated residual);
 * V's artifact is admitted only bound to them; then the confirmation must still correspond (the
 * confirmed tree) or transfer (another tree) with the scaffold as V's inventory makes it.
 */
export function judgeVerifyRun(
  context: RunContext,
  plan: CiVerifyPlan,
  records: PlanRecords,
  artifacts: readonly RunArtifact[],
  growth: ServerGrowth,
): VerifyRunJudgement {
  let basePlan: BasePlan;
  let confirmation: Confirmation;
  let confirmed: Confirmed;
  try {
    basePlan = planRecord(records, plan.binding.basePlan, 'base-plan');
    const approval = planRecord(records, plan.confirmation, 'plan-approval');
    if (!isConfirmation(approval, growth.config)) throw new PlanUnreadable();
    confirmation = approval;
    confirmed = {
      approval,
      scaffold: planRecord(records, approval.scaffold, 'plan-scaffold'),
      basePlan: planRecord(records, approval.binding.basePlan, 'base-plan'),
    };
  } catch (error) {
    if (error instanceof PlanUnreadable) return { status: 'refused', code: 'plan_unreadable' };
    throw error;
  }
  const binding: PlanBinding = plan.binding;
  // The growth basis by package, from G's own donor: P chose it from the same history, so another
  // basis in V's approval is `artifact_plan_mismatch`.
  const basis = chooseBasis(growth.history, binding.package, plan.plannedAt);
  let derived: { scaffold: PlanScaffold; approval: Confirmation } | null = null;
  const expected: ExpectedPlan = {
    basePlan: binding.basePlan,
    confirmation: plan.confirmation,
    contract: binding.contract,
    profile: binding.profile,
    package: binding.package,
    obligations: plan.obligations,
    classes: new Map(basePlan.steps.map((step) => [step.id, step.class])),
    derive(inventory) {
      try {
        const scaffold = planScaffold({ binding, basePlan, inventory });
        const approval = serverApproval(confirmation, scaffold, {
          head: context.subject.head,
          plannedAt: plan.plannedAt,
          basis,
        });
        derived = { scaffold, approval };
        return { scaffold: recordDigest(scaffold), serverApproval: recordDigest(approval) };
      } catch (error) {
        if (!(error instanceof VerifyRefusal)) throw error;
        // An inventory that makes no scaffold binds nothing V could name.
        return { scaffold: '', serverApproval: '' };
      }
    },
  };
  const admission = admitVerifyRun(context, expected, artifacts);
  if (admission.status === 'refused') return admission;
  if (admission.status === 'failed') return { status: 'failed' };
  const { scaffold, approval } = derived!;
  const server = { scaffold, basePlan };
  if (plan.path === 'correspondence') {
    const answer = correspondence(confirmed, server, context.subject.head);
    if (answer.outcome !== 'corresponds')
      return { status: 'confirmation_stale', detail: answer.field };
  } else {
    const answer = transferConfirmation(confirmed, server);
    if (answer.outcome !== 'transfers')
      return {
        status: 'confirmation_stale',
        detail: answer.outcome === 'configuration_changed' ? answer.outcome : answer.condition,
      };
  }
  // G's own growth check, the binding one (V is untrusted, residual H-9): before the start on the
  // inventory V reported, then after the run on the cases V's step records show, for every test
  // step V ran, against the basis from G's own donor.
  const grown = growthHistory(growth.history, basis);
  const before = growthBeforeStart(approval, scaffold, grown.basis, growth.threshold);
  if (before.outcome === 'blocked') return { status: 'growth_blocked', reason: before.reason };
  const ranTests = admission.steps
    .filter((step) => step.class === 'test' && step.receipt !== null)
    .map((step) => step.step);
  const cases = new Map(
    admission.steps
      .filter((step) => step.receipt !== null && step.receipt.cases !== null)
      .map((step) => [step.step, step.receipt!.cases!.total]),
  );
  const after = growthAfterRun(approval, basePlan, ranTests, cases, grown.runs, growth.threshold);
  if (after.outcome === 'blocked') return { status: 'growth_blocked', reason: after.reason };
  return {
    status: 'verified',
    digest: admission.manifest.green!,
    green: admission.green,
    steps: admission.steps,
    serverApproval: approval,
    scaffold,
    basePlan,
    files: admission.files,
  };
}

/** The name of P's plan artifact for one attempt of the run. */
export const planArtifactName = (attempt: number) => `temrax-plan-${attempt}`;

/**
 * G's judgement of V in the queue run, from the artifacts of G's own run. P's plan is the artifact
 * whose manifest bytes have the digest `planDigest`, which P's job output names: V can upload an
 * artifact under P's prefix in the same run, but not P's manifest with other records, since the
 * manifest names each record by the digest of its bytes. Every artifact with that manifest must
 * carry exactly those records; a plan of another run or subject is foreign. Then `judgeVerifyRun`.
 */
export function judgeServerVerify(
  context: RunContext,
  planDigest: string,
  plans: readonly RunArtifact[],
  artifacts: readonly RunArtifact[],
  growth: ServerGrowth,
): VerifyRunJudgement {
  const refused = (code: 'plan_missing' | 'plan_unreadable' | 'plan_foreign') =>
    ({ status: 'refused', code }) as const;
  const encoder = new TextEncoder();
  let chosen: { plan: CiVerifyPlan; records: Map<string, string> } | null = null;
  for (const artifact of plans) {
    const { content } = artifact;
    if (content === 'unreadable' || sha256(encoder.encode(content.manifest)) !== planDigest)
      continue;
    let plan: CiVerifyPlan;
    try {
      plan = parseCiRecord(content.manifest, 'ci-verify-plan');
    } catch (error) {
      if (error instanceof CiRecordRefusal) return refused('plan_unreadable');
      throw error;
    }
    if (!same([...content.files.keys()].sort(), plan.records)) return refused('plan_unreadable');
    const records = new Map<string, string>();
    for (const [digest, bytes] of content.files) {
      if (sha256(bytes) !== digest) return refused('plan_unreadable');
      try {
        records.set(digest, exactUtf8.decode(bytes));
      } catch {
        return refused('plan_unreadable');
      }
    }
    chosen ??= { plan, records };
  }
  if (chosen === null) return refused('plan_missing');
  const { plan, records } = chosen;
  if (
    plan.repository !== context.repository ||
    plan.run.id !== context.run.id ||
    !same(plan.workflow, context.workflow) ||
    !same(plan.subject, context.subject) ||
    !same(plan.pin, context.pin)
  )
    return refused('plan_foreign');
  return judgeVerifyRun(context, plan, records, artifacts, growth);
}

/**
 * The gate's verify input from G's judgement of V: V's green record when it is verified, with the
 * judgement in place of the recheck (G bound it to Q, T, B, the plan and the server approval);
 * `null` otherwise, which the gate judges as `verify_missing`.
 */
export function verifyInputOf(judgement: VerifyRunJudgement): VerifyInput | null {
  if (judgement.status !== 'verified') return null;
  return {
    digest: judgement.digest,
    mode: judgement.green.mode,
    contract: judgement.green.binding.contract,
    recheck: { outcome: 'holds' },
  };
}
