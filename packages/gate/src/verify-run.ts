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
  type CiVerifyRun,
} from '@temrax/schema/ci';
import {
  parseVerifyRecord,
  VerifyRecordRefusal,
  type Dispatch,
  type GreenRecord,
  type PlanBinding,
  type StepRecord,
} from '@temrax/schema/verify';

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
  /** The step identities V must run, sorted. */
  readonly obligations: readonly string[];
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
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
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
    const expectedBinding: Omit<PlanBinding, 'package'> = {
      head: context.subject.group,
      tree: context.subject.tree,
      base: context.subject.base,
      contract,
      profile,
      basePlan,
    };
    const { package: _package, ...bound } = green.binding;
    if (
      !same(bound, expectedBinding) ||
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
    // Each step's record is fresh, passed, and its receipt names a dispatch of that step under the
    // green record's binding and the server approval.
    const steps: StepRecord[] = [];
    for (const entry of green.steps) {
      const step = recordOf(files, entry.record, 'step-record', 'receipt_unbound');
      if (
        step.step !== entry.step ||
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
        dispatch.attempt !== step.attempt ||
        !same(dispatch.binding, green.binding) ||
        dispatch.approval !== serverApproval
      )
        refuse('receipt_unbound');
      steps.push(step);
    }
    return { status: 'admitted', manifest, green, steps };
  } catch (error) {
    if (error instanceof Refused) return { status: 'refused', code: error.code };
    throw error;
  }
}
