// One verification run end to end (REQ-VERIFY-016, REQ-VERIFY-022): the case count, admission,
// case growth before the start, execution, case growth after the run, the green record and the
// verify result. The effect level decides only whether the result blocks; observing and required
// runs are the same run with the same verdict, and both record their result.
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeSync,
  type Stats,
  lstatSync,
} from 'node:fs';
import { join } from 'node:path';
import type { CiVerifyPlanV2 } from '@temrax/schema/ci';
import { ConfigRefusal } from '@temrax/core/config';
import {
  EvidenceRefusal,
  readEvidence,
  type EvidenceStore,
  type StackResult,
} from '@temrax/core/evidence';
import type { BasePlan, GreenRecord, PlanApproval, PlanScaffold } from '@temrax/schema/verify';
import {
  parseVerifyResult,
  type BlockedReason,
  type VerifyResult,
} from '@temrax/schema/verify-result';
import { admitPlan, type Admission, type AdmissionInput } from './admission.ts';
import { readApproval, readStoredRecord } from './approval-store.ts';
import {
  canonicalJson,
  checkedRecord,
  readCanonicalRecord,
  recordDigest,
  sha256,
} from './canonical.ts';
import {
  executePlan,
  type ExecutionInput,
  type ExecutionRun,
  type ObligationResult,
  type Obligation,
} from './execution.ts';
import {
  countCases,
  growthAfterRun,
  growthBasis,
  growthBeforeStart,
  type BasisRun,
  type GrowthCheck,
  type RunCases,
} from './growth.ts';
import { resolveCommit, treeOf } from './git.ts';
import type { GrowthHistory } from './history.ts';
import { checkGreenRecord, readGreenRecord } from './green-record.ts';
import { JournalRefusal } from './journal.ts';
import { baseConfiguration } from './provenance.ts';
import { VerifyRefusal } from './refusal.ts';

export interface VerificationInput {
  /** Everything admission needs but the case inventory, which is counted here. */
  readonly admission: Omit<AdmissionInput, 'inventory'>;
  /** The stack adapter's `inventory` answer for the base plan's test steps (`inventorySteps`). */
  readonly inventory: StackResult<'inventory'>;
  /**
   * Everything execution needs but the admitted plan; `obligations` names every step of the base
   * plan, and the run takes those of the admitted steps.
   */
  readonly execution: Omit<ExecutionInput, 'admission' | 'obligations'> & {
    readonly obligations: readonly Obligation[];
  };
  /**
   * The growth basis and its green runs from the merge queue run's history (stage 1b, row M7.6b),
   * in place of the approval store and the journal, which on the server hold no earlier run.
   */
  readonly history?: GrowthHistory;
}
/** Where the run stopped when it did not reach a verdict of its own. */
export type VerificationStage =
  'configuration' | 'inventory' | 'admission' | 'growth' | 'execution' | 'recording';
export interface Verification {
  readonly result: VerifyResult;
  /** SHA-256 of the result's canonical text in the evidence store; `null` when it refused it. */
  readonly recorded: string | null;
  /** Whether the result stops the delivery: only a required run that did not pass. */
  readonly blocks: boolean;
  /** The green record's digest, written only for a passed run whose growth passed. */
  readonly green: string | null;
  readonly admission: Admission | null;
  readonly execution: ExecutionRun | null;
  readonly growth: GrowthCheck | null;
  /** Where a blocked run stopped before its own verdict, or `null`. */
  readonly stopped: VerificationStage | null;
}

const staleReasons: ReadonlySet<string> = new Set([
  'stale_plan',
  'dirty_tree',
  'base_not_ancestor',
]);
const refusals = [VerifyRefusal, ConfigRefusal, JournalRefusal, EvidenceRefusal];
type Refusal = InstanceType<(typeof refusals)[number]>;
const isRefusal = (error: unknown): error is Refusal =>
  refusals.some((kind) => error instanceof kind);

function admissionReason(admission: Exclude<Admission, { outcome: 'admitted' }>): BlockedReason {
  if (admission.reason === 'selection_unknown') return 'selection_unknown';
  return staleReasons.has(admission.reason) ? 'stale_plan' : 'unbound_plan';
}
function executionReason(run: Extract<ExecutionRun, { outcome: 'refused' }>): BlockedReason {
  return run.reason === 'tree_changed' || run.reason === 'profile_mismatch'
    ? 'stale_plan'
    : 'unbound_plan';
}

/** The cases each passed or failed test obligation's report showed, by step identity. */
export function casesOf(results: readonly ObligationResult[]): Map<string, number> {
  const cases = new Map<string, number>();
  for (const result of results)
    if ((result.outcome === 'passed' || result.outcome === 'failed') && result.cases !== null)
      cases.set(result.step, result.cases.total);
  return cases;
}

/** Stores `text`; `null` when the store refuses it or answers another digest than its own. */
async function storeText(store: EvidenceStore, text: string): Promise<string | null> {
  const bytes = Buffer.from(text, 'utf8');
  try {
    const digest = await store.put(bytes);
    return digest === sha256(bytes) ? digest : null;
  } catch {
    return null;
  }
}

const runFolder = /^[0-9a-f]{32}$/u;
const pointerForm = /^\{"green":"([0-9a-f]{64})"\}\n$/u;

/** Writes the green pointer of `run`: its one canonical line, new, flushed. */
function writeGreenPointer(journal: string, run: string, digest: string): void {
  const folder = join(journal, run);
  mkdirSync(folder, { recursive: true });
  const line = Buffer.from(canonicalJson({ green: digest }) + '\n', 'utf8');
  const file = join(folder, 'green');
  const descriptor = openSync(file, 'wx');
  let whole = false;
  try {
    if (writeSync(descriptor, line) !== line.length) throw new JournalRefusal('invalid_journal');
    fsyncSync(descriptor);
    whole = true;
  } finally {
    closeSync(descriptor);
    // A pointer this call created but could not write whole goes again: it is no pointer.
    if (!whole) rmSync(file, { force: true });
  }
}

/**
 * The green record digest a run's pointer names, `null` when the run has none; a pointer that is not
 * exactly one canonical line naming a digest, or not a regular file, refuses `invalid_journal`.
 */
export function readGreenPointer(journal: string, run: string): string | null {
  const file = join(journal, run, 'green');
  let stats: Stats;
  try {
    stats = lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new JournalRefusal('invalid_journal');
  }
  if (!stats.isFile() || stats.size > 1024) throw new JournalRefusal('invalid_journal');
  const match = pointerForm.exec(readFileSync(file, 'latin1'));
  if (match === null) throw new JournalRefusal('invalid_journal');
  return match[1]!;
}

/** The cases of a green run's test steps, from its step records (a reuse from its original's). */
export async function greenRunCases(
  store: EvidenceStore,
  green: GreenRecord,
  plan: BasePlan,
): Promise<RunCases> {
  const tests = new Set(plan.steps.filter((step) => step.class === 'test').map((step) => step.id));
  const cases = new Map<string, number>();
  const stepRecord = async (digest: string) => {
    const bytes = await readEvidence(store, digest);
    if (bytes === null) throw new VerifyRefusal('forged_record');
    return readCanonicalRecord(
      new TextDecoder('utf-8', { fatal: true }).decode(bytes),
      'step-record',
    );
  };
  for (const entry of green.steps) {
    if (!tests.has(entry.step)) continue;
    let record = await stepRecord(entry.record);
    if (record.origin === 'reused') record = await stepRecord(record.original.record);
    if (record.origin !== 'fresh' || record.step !== entry.step || record.receipt.cases === null)
      throw new VerifyRefusal('forged_record');
    cases.set(entry.step, record.receipt.cases.total);
  }
  return cases;
}

/**
 * The newest green run of the plan whose scaffold is `scaffold`, among the runs of the journal
 * folder, with its base plan from the approval store; `null` when there is none. A pointer that
 * cannot be read refuses, so a hidden run is never passed over.
 */
export async function basisRun(
  journal: string,
  store: EvidenceStore,
  approvals: AdmissionInput['store'],
  scaffold: string,
): Promise<BasisRun | null> {
  const runs = readdirSync(journal, { withFileTypes: true }).filter(
    (entry) => entry.isDirectory() && runFolder.test(entry.name),
  );
  // Every pointer's record is checked before its scaffold or time is trusted: only a green record the
  // run wrote, every receipt of it journalled and complete, is a basis, and a record or pointer that
  // cannot stand refuses. It never lends its counts, and it never hides a basis by naming another
  // scaffold.
  let newest: { record: GreenRecord; plan: BasePlan; digest: string } | null = null;
  for (const run of runs) {
    const digest = readGreenPointer(journal, run.name);
    if (digest === null) continue;
    const checked = await checkGreenRecord({ store: approvals, evidence: store, journal }, digest);
    if (checked.outcome !== 'valid' || checked.green.run !== run.name)
      throw new JournalRefusal('invalid_journal');
    const record = checked.green;
    if (record.scaffold !== scaffold) continue;
    if (
      newest === null ||
      record.finishedAt > newest.record.finishedAt ||
      (record.finishedAt === newest.record.finishedAt && digest > newest.digest)
    )
      newest = { record, plan: checked.plan, digest };
  }
  if (newest === null) return null;
  return { plan: newest.plan, cases: await greenRunCases(store, newest.record, newest.plan) };
}

type PartRefusal = {
  readonly outcome: 'refused';
  readonly reason:
    | 'plan_mismatch'
    | 'history_missing'
    | 'case_count_failed'
    | 'unbound_obligations'
    | 'unbound_records'
    | Exclude<Admission, { outcome: 'admitted' }>['reason']
    | Extract<GrowthCheck, { outcome: 'blocked' }>['reason']
    | Refusal['code'];
};

/** A matrix job admits the whole plan and runs only its assigned steps. Nothing here
 * records a verify result or a green pointer. G alone sees the cases of the entire run. */
export async function runVerificationPart(
  input: VerificationInput,
  plan: CiVerifyPlanV2,
  index: number,
): Promise<ExecutionRun | PartRefusal> {
  const { admission: admit, execution, history } = input;
  const part = plan.parts[index - 1];
  if (!part || plan.parts.length < 2 || recordDigest(admit.basePlan) !== plan.executionPlan)
    return { outcome: 'refused', reason: 'plan_mismatch' };
  if (!history) return { outcome: 'refused', reason: 'history_missing' };
  const count = countCases(admit.basePlan, input.inventory);
  if (count.outcome !== 'counted') return { outcome: 'refused', reason: 'case_count_failed' };
  if (count.notListable.length !== plan.parts.length)
    return { outcome: 'refused', reason: 'plan_mismatch' };
  try {
    const admission = await admitPlan({ ...admit, inventory: count.inventory });
    if (admission.outcome !== 'admitted') return { outcome: 'refused', reason: admission.reason };
    const expected = plan.parts.flatMap((entry) => entry.obligations).sort();
    if (canonicalJson(admission.steps.map((step) => step.id).sort()) !== canonicalJson(expected))
      return { outcome: 'refused', reason: 'unbound_obligations' };
    const approval = await readApproval(admit.store, admission.approval);
    const scaffold = await readStoredRecord(admit.store, admission.scaffold, 'plan-scaffold');
    if (!approval || !scaffold) return { outcome: 'refused', reason: 'unbound_records' };
    const base = await baseConfiguration(admit.candidate, admit.basePlan.base);
    const before = growthBeforeStart(
      approval,
      scaffold,
      history.basis,
      base.settings.verify.growthApproval,
    );
    if (before.outcome === 'blocked') return { outcome: 'refused', reason: before.reason };
    const assigned = new Set(part.obligations);
    return await executePlan({
      ...execution,
      admission: { ...admission, steps: admission.steps.filter((step) => assigned.has(step.id)) },
      obligations: execution.obligations.filter((entry) => assigned.has(entry.step.id)),
    });
  } catch (error) {
    if (isRefusal(error)) return { outcome: 'refused', reason: error.code };
    throw error;
  }
}

interface Outcome {
  readonly verdict: VerifyResult['verdict'];
  readonly reason: VerifyResult['reason'];
  readonly bound: boolean;
}

/**
 * Runs one verification: the base's configuration, the case count, admission, growth before the
 * start, execution, growth after the run, the green record and the recorded result.
 */
export async function runVerification(input: VerificationInput): Promise<Verification> {
  const { admission: admit, execution } = input;
  const now = execution.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const candidate = admit.candidate;
  let mode: VerifyResult['mode'] = 'required';
  let threshold = 0;
  let admission: Admission | null = null;
  let run: ExecutionRun | null = null;
  let growth: GrowthCheck | null = null;
  let green: string | null = null;
  let scaffold: PlanScaffold | null = null;
  let stopped: VerificationStage | null = null;
  let outcome: Outcome;
  let cases: number | null = null;
  // What the result names before a binding exists: the checkout's head and tree, else the base.
  let head = admit.basePlan.base;
  let tree = admit.basePlan.base;
  try {
    const resolved = await resolveCommit(candidate, 'HEAD');
    if (resolved !== null && resolved.length === head.length) {
      tree = await treeOf(candidate, resolved);
      head = resolved;
    }
  } catch (error) {
    if (!isRefusal(error)) throw error;
  }

  const resultOf = (): VerifyResult => {
    const counted = run?.outcome === 'executed' ? run.obligations : [];
    const passed = counted.filter((result) => result.outcome === 'passed').length;
    const failed = counted.filter((result) => result.outcome === 'failed').length;
    const result = checkedResult({
      schemaVersion: 1,
      kind: 'verify-result',
      run: sha256(execution.run),
      verdict: outcome.verdict,
      reason: outcome.reason,
      mode,
      gateValid: mode === 'observing' ? null : outcome.verdict === 'passed',
      candidate: admission?.outcome === 'admitted' ? admission.binding.head : head,
      tree: admission?.outcome === 'admitted' ? admission.binding.tree : tree,
      base: admit.basePlan.base,
      timing: { startedAt, endedAt: now().toISOString() },
      counts: {
        obligations: counted.length,
        fresh: counted.filter(
          (result) =>
            'attempts' in result &&
            result.attempts.length > 0 &&
            !(result.outcome === 'passed' && result.reused !== null),
        ).length,
        reused: counted.filter((result) => result.outcome === 'passed' && result.reused !== null)
          .length,
        passed,
        failed,
        blocked: counted.length - passed - failed,
        cases,
      },
      plan: {
        basePlan: recordDigest(admit.basePlan),
        scaffold: admission?.outcome === 'admitted' ? admission.scaffold : null,
        approval: admission?.outcome === 'admitted' ? admission.approval : null,
        bound: outcome.bound,
      },
    } as VerifyResult);
    return result;
  };
  const finish = async (): Promise<Verification> => {
    let result = resultOf();
    let recorded = await storeText(execution.store, canonicalJson(result));
    if (recorded === null && outcome.verdict !== 'blocked') {
      // A result that cannot be recorded is no result: the run is interrupted.
      stopped = 'recording';
      outcome = { verdict: 'blocked', reason: 'interrupted', bound: outcome.bound };
      result = resultOf();
      recorded = await storeText(execution.store, canonicalJson(result));
    }
    return {
      result,
      recorded,
      blocks: mode === 'required' && result.verdict !== 'passed',
      green,
      admission,
      execution: run,
      growth,
      stopped,
    };
  };
  const block = (stage: VerificationStage, reason: BlockedReason, bound = false) => {
    stopped = stage;
    outcome = { verdict: 'blocked', reason, bound };
    return finish();
  };

  // The rules come from the base, read from Git, never from the candidate.
  try {
    const base = await baseConfiguration(candidate, admit.basePlan.base);
    mode = base.settings.verify.effectLevel;
    threshold = base.settings.verify.growthApproval;
  } catch (error) {
    if (!isRefusal(error)) throw error;
    return block('configuration', 'unbound_plan');
  }
  const count = countCases(admit.basePlan, input.inventory);
  if (count.outcome === 'missing') return block('inventory', 'inventory_missing');

  let approval: PlanApproval | null;
  try {
    admission = await admitPlan({ ...admit, inventory: count.inventory });
    if (admission.outcome !== 'admitted') return block('admission', admissionReason(admission));
    approval = await readApproval(admit.store, admission.approval);
    scaffold = await readStoredRecord(admit.store, admission.scaffold, 'plan-scaffold');
    if (approval === null || scaffold === null) return block('admission', 'unbound_plan');
    // Growth before the start, on the listed cases (REQ-VERIFY-016).
    growth = growthBeforeStart(
      approval,
      scaffold,
      input.history?.basis ?? (await growthBasis(admit.store, approval)),
      threshold,
    );
    if (growth.outcome === 'blocked') return block('growth', growth.reason, true);
  } catch (error) {
    if (!isRefusal(error)) throw error;
    return block('admission', 'unbound_plan');
  }

  const admitted = new Set(admission.steps.map((step) => step.id));
  try {
    run = await executePlan({
      ...execution,
      ...(execution.knownFailing
        ? { knownFailing: { ...execution.knownFailing, inventory: input.inventory } }
        : {}),
      admission,
      obligations: execution.obligations.filter((entry) => admitted.has(entry.step.id)),
    });
  } catch (error) {
    if (!isRefusal(error)) throw error;
    return block('execution', 'interrupted', true);
  }
  if (run.outcome === 'refused') return block('execution', executionReason(run));
  const ran = casesOf(run.obligations);
  cases = ran.size === 0 ? null : [...ran.values()].reduce((sum, value) => sum + value, 0);
  if (run.verdict !== 'passed') {
    outcome = { verdict: run.verdict, reason: run.reason, bound: true } as Outcome;
    return finish();
  }

  // Growth after the run, before any green result, for steps without a list mode.
  try {
    const basis: (BasisRun | null)[] = [];
    if (count.notListable.length > 0 && approval.growth.decision === 'within' && input.history)
      basis.push(...input.history.runs);
    else if (count.notListable.length > 0 && approval.growth.decision === 'within')
      for (const digest of new Set(
        [approval.growth.initial, approval.growth.previous].filter(
          (entry): entry is string => entry !== null,
        ),
      )) {
        // The plan's own scaffold is compared with its own earlier green run; only its first run
        // has none (it sets the basis). Any other basis plan must have one.
        const found = await basisRun(execution.journal, execution.store, admit.store, digest);
        if (found !== null || digest !== admission.scaffold) basis.push(found);
      }
    growth = growthAfterRun(approval, admit.basePlan, count.notListable, ran, basis, threshold);
  } catch (error) {
    if (!isRefusal(error)) throw error;
    return block('growth', 'inventory_missing', true);
  }
  if (growth.outcome === 'blocked') return block('growth', growth.reason, true);

  const record: GreenRecord = {
    schemaVersion: 1,
    kind: 'green-record',
    binding: admission.binding,
    scaffold: admission.scaffold,
    approval: admission.approval,
    run: execution.run,
    mode,
    steps: run.obligations
      .flatMap((result) => {
        if (result.outcome !== 'passed') return [];
        const record =
          result.reused?.record ?? result.attempts[result.attempts.length - 1]?.record ?? null;
        return record === null ? [] : [{ step: result.step, record }];
      })
      .sort((one, other) => (one.step < other.step ? -1 : 1)),
    finishedAt: now().toISOString(),
  };
  const written = await storeText(
    execution.store,
    canonicalJson(checkedRecord(record, 'green-record')),
  );
  if (written === null) return block('recording', 'interrupted', true);
  outcome = { verdict: 'passed', reason: null, bound: true };
  const passed = resultOf();
  const recorded = await storeText(execution.store, canonicalJson(passed));
  if (recorded === null) return block('recording', 'interrupted', true);
  // The pointer last: only a green run whose record and result are stored is a basis.
  try {
    writeGreenPointer(execution.journal, execution.run, written);
  } catch {
    return block('recording', 'interrupted', true);
  }
  green = written;
  return {
    result: passed,
    recorded,
    blocks: false,
    green,
    admission,
    execution: run,
    growth,
    stopped,
  };
}

function checkedResult(result: VerifyResult): VerifyResult {
  // Nothing is recorded that the result reader would refuse (claim 8 at the writing side).
  return parseVerifyResult(canonicalJson(result));
}
