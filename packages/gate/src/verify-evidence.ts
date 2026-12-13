// The same run, receipt and growth checks apply to a single job and to the join.
import { createHash } from 'node:crypto';
import { CiRecordRefusal, parseCiRecord, type CiVerifyRun } from '@temrax/schema/ci';
import {
  parseVerifyRecord,
  VerifyRecordRefusal,
  type Dispatch,
  type PlanBinding,
  type StepClass,
  type Confirmation,
  type PlanScaffold,
  type StepRecord,
  type BasePlan,
} from '@temrax/schema/verify';
import {
  canonicalJson,
  growthAfterRun,
  growthBeforeStart,
  growthHistory,
  type ServerBasis,
} from '@temrax/verify';
import type { RunArtifact, RunContext, VerifyRunRefusalCode, ServerGrowth } from './verify-run.ts';

export class Refused extends Error {
  readonly code: VerifyRunRefusalCode;
  constructor(code: VerifyRunRefusalCode) {
    super(code);
    this.code = code;
  }
}
export const refuse = (code: VerifyRunRefusalCode): never => {
  throw new Refused(code);
};
// Key order is no fact: a manifest is compared by its canonical form.
export const same = (left: unknown, right: unknown) => canonicalJson(left) === canonicalJson(right);
export const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
export const exactUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** A record file the manifest names, read by its exact reader; `code` when it is not one. */
export function recordOf<K extends 'green-record' | 'step-record' | 'dispatch'>(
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

export function boundManifest(content: RunArtifact['content'], context: RunContext) {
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
  return { manifest, content };
}

export function checkFiles(
  manifest: CiVerifyRun,
  content: Exclude<RunArtifact['content'], 'unreadable'>,
) {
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
}

export function passedStep(
  files: ReadonlyMap<string, Uint8Array>,
  entry: { step: string; record: string },
  expected: {
    run: string;
    binding: PlanBinding;
    approval: string;
    stepClass: StepClass | undefined;
  },
) {
  const step = recordOf(files, entry.record, 'step-record', 'receipt_unbound');
  if (
    step.step !== entry.step ||
    step.run !== expected.run ||
    step.class !== expected.stepClass ||
    step.outcome !== 'passed' ||
    step.origin !== 'fresh' ||
    step.receipt === null
  )
    refuse('receipt_unbound');
  const dispatch: Dispatch = recordOf(files, step.receipt!.dispatch, 'dispatch', 'receipt_unbound');
  if (
    dispatch.step !== entry.step ||
    dispatch.run !== expected.run ||
    dispatch.attempt !== step.attempt ||
    !same(dispatch.binding, expected.binding) ||
    dispatch.approval !== expected.approval
  )
    refuse('receipt_unbound');

  return step;
}

export function blockedGrowth(
  growth: ServerGrowth,
  basis: ServerBasis,
  approval: Confirmation,
  scaffold: PlanScaffold,
  basePlan: BasePlan,
  steps: readonly StepRecord[] | null,
) {
  const grown = growthHistory(growth.history, basis);
  const before = growthBeforeStart(approval, scaffold, grown.basis, growth.threshold);
  if (before.outcome === 'blocked') return before.reason;
  if (steps === null) return null;
  const ranTests = steps
    .filter((step) => step.class === 'test' && step.receipt !== null)
    .map((step) => step.step);
  const cases = new Map(
    steps
      .filter((step) => step.receipt !== null && step.receipt.cases !== null)
      .map((step) => [step.step, step.receipt!.cases!.total]),
  );
  const after = growthAfterRun(approval, basePlan, ranTests, cases, grown.runs, growth.threshold);
  if (after.outcome === 'blocked') return after.reason;
  return null;
}
