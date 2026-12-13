// A matrix of V jobs has one verdict. Only the join can create a green record for it.
import type { CiVerifyPlanV2, CiPartStep } from '@temrax/schema/ci';
import {
  parseVerifyRecord,
  type BasePlan,
  type GreenRecord,
  type StepRecord,
  type StepBody,
} from '@temrax/schema/verify';
import {
  canonicalJson,
  chooseBasis,
  matchesParts,
  partRunId,
  planScaffold,
  planServerRun,
  recordDigest,
  serverApproval,
  unlistedInventory,
  type Confirmed,
} from '@temrax/verify';
import {
  blockedGrowth,
  boundManifest,
  checkFiles,
  passedStep,
  recordOf,
  refuse,
  same,
  sha256,
} from './verify-evidence.ts';
import type { RunArtifact, RunContext, ServerGrowth, VerifyRunJudgement } from './verify-run.ts';

interface Join {
  readonly context: RunContext;
  readonly matrix: NonNullable<RunContext['matrix']>;
  readonly plan: CiVerifyPlanV2;
  readonly planDigest: string;
  readonly confirmed: Confirmed;
  readonly original: BasePlan;
  readonly execution: BasePlan;
  readonly artifacts: readonly RunArtifact[];
  readonly growth: ServerGrowth;
}

const bytes = (text: string) => Buffer.from(text, 'utf8');

/** Take only earlier attempts out of the listing. Every other name must fill exactly one slot. */
function readParts({ context, plan, planDigest, artifacts, matrix }: Join) {
  const count = plan.parts.length;
  if (matrix.digests.length !== count) return refuse('artifact_missing');
  const slots = new Map<string, RunArtifact>();
  for (const artifact of artifacts) {
    const match = /^temrax-verify-([1-9][0-9]{0,3})(?:-[1-8]-of-[1-8])?$/u.exec(artifact.name);
    if (match && Number(match[1]) < context.run.attempt) continue;
    if (!match || slots.has(artifact.name)) return refuse('artifact_ambiguous');
    slots.set(artifact.name, artifact);
  }
  if (slots.size > count) return refuse('artifact_ambiguous');
  return plan.parts.map(({ index, obligations, ...part }) => {
    const name = 'temrax-verify-' + context.run.attempt + '-' + index + '-of-' + count;
    const artifact = slots.get(name);
    if (!artifact) return refuse('artifact_missing');
    const { manifest, content } = boundManifest(artifact.content, context);
    if (
      manifest.schemaVersion !== 2 ||
      manifest.manifest !== planDigest ||
      sha256(bytes(content.manifest)) !== matrix.digests[index - 1] ||
      !same(manifest.part, { ...part, index, count })
    )
      return refuse('artifact_plan_mismatch');
    if (!same(obligations, manifest.obligations)) return refuse('obligations_incomplete');
    checkFiles(manifest, content);
    return { manifest, files: content.files };
  });
}

/** File counts include skips, just as the runner's total does. A skipped case cannot stand
 * for a pass. The step record reader requires a passed case and zero failures. */
function checkCases(step: StepBody, record: StepRecord, row: CiPartStep): number {
  if (step.class !== 'test') {
    if (row.files.length) refuse('receipt_unbound');
    return 0;
  }
  const cases = record.receipt?.cases;
  const total = row.files.reduce((sum, file) => sum + file.cases, 0);
  if (
    !cases ||
    !Number.isSafeInteger(total) ||
    cases.total !== total ||
    !same(
      row.files.map((file) => file.path),
      step.members,
    )
  )
    refuse('receipt_unbound');
  return total;
}

export function judgeParts(join: Join): VerifyRunJudgement {
  const { context, matrix, plan, planDigest, confirmed, original, execution, growth } = join;
  const decision = planServerRun(confirmed, {
    binding: plan.binding,
    basePlan: original,
    head: context.subject.head,
  });
  if (decision.outcome !== 'run')
    return {
      status: 'confirmation_stale',
      detail: decision.outcome === 'configuration_changed' ? decision.outcome : decision.reason,
    };
  if (
    decision.path !== plan.path ||
    !same(decision.groups, plan.groups) ||
    !same(decision.obligations, plan.obligations) ||
    !matchesParts(plan, original, execution, matrix.rules)
  )
    return refuse('artifact_plan_mismatch');

  const parts = readParts(join);
  const multi = parts.length > 1;
  const inventory = multi ? unlistedInventory(execution) : parts[0]!.manifest.inventory;
  const binding = { ...plan.binding, basePlan: plan.executionPlan };
  const scaffold = planScaffold({ binding, basePlan: execution, inventory });
  const basis = chooseBasis(growth.history, binding.package, plan.plannedAt);
  const approval = serverApproval(confirmed.approval, scaffold, {
    head: context.subject.head,
    plannedAt: plan.plannedAt,
    basis,
  });
  const expected = {
    basePlan: binding.basePlan,
    profile: binding.profile,
    contract: binding.contract,
    confirmation: plan.confirmation,
    serverApproval: recordDigest(approval),
  };
  const run = partRunId(planDigest, context.run);
  const files = new Map<string, Uint8Array>();
  const steps: StepRecord[] = [];
  const references: { step: string; record: string }[] = [];
  const byId = new Map(execution.steps.map((step) => [step.id, step]));
  let total = 0;
  let failedPart: number | undefined;
  for (const part of parts) {
    const { manifest } = part;
    if (!same(manifest.inventory, inventory) || !same(manifest.plan, expected))
      return refuse('artifact_plan_mismatch');
    if (!manifest.complete) {
      failedPart ??= manifest.part.index;
      continue;
    }
    const named = new Set<string>();
    if (manifest.green) named.add(manifest.green);
    for (const row of manifest.steps) {
      const step = byId.get(row.step);
      if (!step) return refuse('obligations_incomplete');
      const record = passedStep(part.files, row, {
        run,
        binding,
        approval: expected.serverApproval,
        stepClass: step.class,
      });
      total += checkCases(step, record, row);
      if (!Number.isSafeInteger(total)) return refuse('receipt_unbound');
      named.add(row.record);
      named.add(record.receipt!.dispatch);
      references.push({ step: row.step, record: row.record });
      steps.push(record);
    }
    if (!same([...named].sort(), manifest.records)) return refuse('evidence_unbound');
    for (const [digest, content] of part.files) files.set(digest, content);
  }
  // Even a refusal before dispatch supplies the bound inventory. Never compare partial receipts.
  const reason = blockedGrowth(
    growth,
    basis,
    approval,
    scaffold,
    execution,
    failedPart === undefined ? steps : null,
  );
  if (reason) return { status: 'growth_blocked', reason };
  if (failedPart !== undefined) return { status: 'failed', part: failedPart };

  const fields = {
    schemaVersion: 1 as const,
    kind: 'green-record' as const,
    binding,
    scaffold: recordDigest(scaffold),
    approval: expected.serverApproval,
    run,
    mode: matrix.mode,
    steps: references.sort((a, b) => (a.step < b.step ? -1 : 1)),
  };
  let digest: string;
  let green: GreenRecord;
  if (multi) {
    const text = canonicalJson({ ...fields, finishedAt: matrix.now().toISOString() });
    green = parseVerifyRecord(text, 'green-record');
    digest = sha256(bytes(text));
    files.set(digest, bytes(text));
  } else {
    digest = parts[0]!.manifest.green!;
    green = recordOf(files, digest, 'green-record', 'green_unbound');
    if (!same(green, { ...fields, finishedAt: green.finishedAt })) return refuse('green_unbound');
  }
  return {
    status: 'verified',
    digest,
    green,
    steps,
    serverApproval: approval,
    scaffold,
    basePlan: execution,
    files,
  };
}
