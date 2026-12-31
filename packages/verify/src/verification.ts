// One verification run end to end (REQ-VERIFY-016, REQ-VERIFY-022): the case count, admission,
// execution, green record and result. The effect level only decides whether the result blocks. Both
// runs are the same run with the same verdict, and both record their result.
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeSync,
  type Stats,
  lstatSync,
} from 'node:fs';
import { join } from 'node:path';
import type { CiVerifyPlanV2 } from '@temrax/schema/ci';
import { ConfigRefusal } from '@temrax/core/config';
import { EvidenceRefusal, type EvidenceStore, type StackResult } from '@temrax/core/evidence';
import type { GreenRecord } from '@temrax/schema/verify';
import {
  parseVerifyResult,
  type BlockedReason,
  type VerifyResult,
} from '@temrax/schema/verify-result';
import { admitPlan, type Admission, type AdmissionInput } from './admission.ts';
import { readApproval, readStoredRecord } from './approval-store.ts';
import { canonicalJson, checkedRecord, recordDigest, sha256 } from './canonical.ts';
import {
  executePlan,
  currentReceipts,
  type ExecutionInput,
  type ExecutionRun,
  type ObligationResult,
  type Obligation,
} from './execution.ts';
import { deliveryReceiptsHold, readGreenRecord, readReceiptIndex } from './green-record.ts';
import { deliveryBinding } from './recheck.ts';
import { planBinding } from './binding.ts';
import { planScaffold } from './plan.ts';
import { deliveryHistory, indexJournals, matchingPlans } from './reuse.ts';
import { countCases, inventorySteps } from './growth.ts';
import { commitsAt } from './git.ts';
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
}
/** Where the run stopped when it did not reach a verdict of its own. */
export type VerificationStage =
  'configuration' | 'inventory' | 'admission' | 'execution' | 'recording';
export interface Verification {
  readonly result: VerifyResult;
  /** SHA-256 of the result's canonical text in the evidence store; `null` when it refused it. */
  readonly recorded: string | null;
  /** Whether the result stops the delivery: only a required run that did not pass. */
  readonly blocks: boolean;
  /** The digest of a passed run's green record. */
  readonly green: string | null;
  readonly admission: Admission | null;
  readonly execution: ExecutionRun | null;
  /** Where a blocked run stopped before its own verdict, or `null`. */
  readonly stopped: VerificationStage | null;
  /**
   * Whether a call of Git failed and ended the run. The result has no reason for that in its format and
   * says `interrupted`; whoever answers a user says what happened.
   */
  readonly gitFailed: boolean;
}

const staleReasons: ReadonlySet<string> = new Set(['stale_plan', 'base_not_ancestor']);
const refusals = [VerifyRefusal, ConfigRefusal, JournalRefusal, EvidenceRefusal];
type Refusal = InstanceType<(typeof refusals)[number]>;
const isRefusal = (error: unknown): error is Refusal =>
  refusals.some((kind) => error instanceof kind);

function admissionReason(admission: Exclude<Admission, { outcome: 'admitted' }>): BlockedReason {
  if (
    admission.reason === 'dirty_tree' ||
    admission.reason === 'dirty_tree_line_endings' ||
    admission.reason === 'selection_unknown'
  )
    return admission.reason;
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

/** An original digest only. No new green record, approval, inventory listing or dispatch. */
export async function deliveryGreen(
  input: Omit<VerificationInput, 'inventory'>,
): Promise<string | null> {
  const { admission, execution } = input;
  const { store, basePlan, candidate, profile, contract, base } = admission;
  const { journal, store: evidence } = execution;
  if (
    candidate.repository !== execution.checkout.repository ||
    candidate.git !== execution.checkout.git ||
    !admission.fullSelection ||
    admission.approval !== null ||
    execution.reuse ||
    execution.knownFailing ||
    !basePlan.steps.length
  )
    return null;
  try {
    const runs = readdirSync(journal, { withFileTypes: true });
    if (!runs.length || runs.some((run) => !run.isDirectory() || !runFolder.test(run.name)))
      return null;
    const [checkedOut] = await commitsAt(candidate, ['HEAD']);
    if (!checkedOut) return null;
    const { commit: head, tree } = checkedOut;
    const binding = planBinding({ head, tree, base, profile, contract, basePlan });
    const choices = [];
    for (const run of runs) {
      const digest = readGreenPointer(journal, run.name);
      if (!digest) continue;
      const green = await readGreenRecord(evidence, digest);
      if (
        !green ||
        green.run !== run.name ||
        green.mode !== 'required' ||
        green.approval !== green.scaffold
      )
        continue;
      const original = green.binding;
      if (
        original.tree !== tree ||
        original.profile !== profile ||
        original.contract !== binding.contract ||
        original.package !== binding.package
      )
        continue;
      choices.push({ green, digest });
    }
    if (!choices.length) return null;
    const matching = await matchingPlans(
      store,
      choices.map(({ green }) => green.binding.basePlan),
      basePlan,
    );
    const originals = choices.filter(({ green }) => matching.has(green.binding.basePlan));
    originals.sort((a, b) => Date.parse(b.green.finishedAt) - Date.parse(a.green.finishedAt));
    const sources = { journal, evidence, store };
    const history =
      originals.length > 1
        ? deliveryHistory(journal, evidence, store)
        : () => indexJournals(journal, '', evidence, store);
    for (const { digest } of originals) {
      const checked = await deliveryBinding({
        repository: candidate,
        ...sources,
        green: digest,
        candidate: head,
        base,
        adapter: execution.adapter,
        checkers: admission.checkers,
      });
      if (!checked) continue;
      const { inventory } = checked.scaffold;
      const approval = recordDigest(planScaffold({ binding, basePlan, inventory }));
      const current = await admitPlan({ ...admission, approval, inventory });
      // A pointer only proposes an original. Even another tree or a run without
      // a pointer can have a newer overlapping failure. Read all of them once,
      // after admission, and use that history for both receipt checks.
      const index = await readReceiptIndex(history);
      if (!index) return null;
      if (!(await deliveryReceiptsHold(sources, checked.green, checked.plan, index))) continue;
      if (current.outcome !== 'admitted' || current.binding.head !== head) return null;
      if (await currentReceipts(execution, current, checked.green.steps, index)) return digest;
    }
  } catch {
    // Discovery has no authority to waive fresh verification when an input is unknown.
  }
  return null;
}

type PartRefusal = {
  readonly outcome: 'refused';
  readonly reason:
    | 'plan_mismatch'
    | 'case_count_failed'
    | 'unbound_obligations'
    | 'unbound_records'
    | Exclude<Admission, { outcome: 'admitted' }>['reason']
    | Refusal['code'];
};

/** A matrix job admits the whole plan and runs only its assigned steps. Nothing here
 * records a verify result or a green pointer. G alone sees the cases of the entire run. */
export async function runVerificationPart(
  input: VerificationInput,
  plan: CiVerifyPlanV2,
  index: number,
): Promise<ExecutionRun | PartRefusal> {
  const { admission: admit, execution } = input;
  const part = plan.parts[index - 1];
  if (!part || plan.parts.length < 2 || recordDigest(admit.basePlan) !== plan.executionPlan)
    return { outcome: 'refused', reason: 'plan_mismatch' };
  const count = countCases(admit.basePlan, input.inventory);
  if (count.outcome !== 'counted') return { outcome: 'refused', reason: 'case_count_failed' };
  // A part can carry several Node commands. The join still expects every test to be unlisted.
  const unlisted = new Set(count.notListable);
  if (
    unlisted.size !== inventorySteps(admit.basePlan).length ||
    plan.parts.some((entry) => !entry.obligations.some((id) => unlisted.has(id)))
  )
    return { outcome: 'refused', reason: 'plan_mismatch' };
  try {
    const admission = await admitPlan({ ...admit, inventory: count.inventory });
    if (admission.outcome !== 'admitted') return { outcome: 'refused', reason: admission.reason };
    const expected = plan.parts.flatMap((entry) => entry.obligations).sort();
    if (canonicalJson(admission.steps.map((step) => step.id).sort()) !== canonicalJson(expected))
      return { outcome: 'refused', reason: 'unbound_obligations' };
    if (
      !admit.fullSelection &&
      !(await hasStoredPlan(admit.store, admission.approval, admission.scaffold))
    )
      return { outcome: 'refused', reason: 'unbound_records' };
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

async function hasStoredPlan(
  store: Parameters<typeof readApproval>[0],
  approval: string,
  scaffold: string,
) {
  return (
    Boolean(await readApproval(store, approval)) &&
    Boolean(await readStoredRecord(store, scaffold, 'plan-scaffold'))
  );
}

interface Outcome {
  readonly verdict: VerifyResult['verdict'];
  readonly reason: VerifyResult['reason'];
  readonly bound: boolean;
}

/**
 * Counts the current inventory, admits the plan and records the result of its obligations.
 */
export async function runVerification(input: VerificationInput): Promise<Verification> {
  const { admission: admit, execution } = input;
  const now = execution.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const candidate = admit.candidate;
  let mode: VerifyResult['mode'] = 'required';
  let admission: Admission | null = null;
  let run: ExecutionRun | null = null;
  let green: string | null = null;
  let stopped: VerificationStage | null = null;
  let gitFailed = false;
  let outcome: Outcome;
  let cases: number | null = null;
  // What the result names before a binding exists: the checkout's head and tree, else the base.
  let head = admit.basePlan.base;
  let tree = admit.basePlan.base;
  try {
    const [checkedOut] = await commitsAt(candidate, ['HEAD']);
    if (checkedOut?.commit.length === head.length) ({ commit: head, tree } = checkedOut);
  } catch (error) {
    if (!isRefusal(error)) throw error;
  }

  const resultOf = (): VerifyResult => {
    const counted = run?.outcome === 'executed' ? run.obligations : [];
    const passed = counted.filter((result) => result.outcome === 'passed').length;
    const failed = counted.filter((result) => result.outcome === 'failed').length;
    const result = checkedResult({
      schemaVersion:
        outcome.reason === 'dirty_tree' || outcome.reason === 'dirty_tree_line_endings' ? 2 : 1,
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
      stopped,
      gitFailed,
    };
  };
  /** A refusal of `error` at `stage`; `reason` for every one but a failed call of Git. */
  const refuse = (
    error: Refusal,
    stage: VerificationStage,
    reason: BlockedReason,
    bound = false,
  ) => {
    gitFailed = error.code === 'git_failed';
    return block(stage, gitFailed ? 'interrupted' : reason, bound);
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
  } catch (error) {
    if (!isRefusal(error)) throw error;
    return refuse(error, 'configuration', 'unbound_plan');
  }
  const count = countCases(admit.basePlan, input.inventory);
  if (count.outcome === 'missing') return block('inventory', 'inventory_missing');

  try {
    admission = await admitPlan({ ...admit, inventory: count.inventory });
    if (admission.outcome !== 'admitted') return block('admission', admissionReason(admission));
    if (
      !admit.fullSelection &&
      !(await hasStoredPlan(admit.store, admission.approval, admission.scaffold))
    )
      return block('admission', 'unbound_plan');
  } catch (error) {
    if (!isRefusal(error)) throw error;
    return refuse(error, 'admission', 'unbound_plan');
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
    return refuse(error, 'execution', 'interrupted', true);
  }
  if (run.outcome === 'refused') return block('execution', executionReason(run));
  const ran = casesOf(run.obligations);
  cases = ran.size === 0 ? null : [...ran.values()].reduce((sum, value) => sum + value, 0);
  if (run.verdict !== 'passed') {
    outcome = { verdict: run.verdict, reason: run.reason, bound: true } as Outcome;
    return finish();
  }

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
  // The pointer last: the run becomes visible once its record and result are stored.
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
    stopped,
    gitFailed,
  };
}

function checkedResult(result: VerifyResult): VerifyResult {
  // Nothing is recorded that the result reader would refuse (claim 8 at the writing side).
  return parseVerifyResult(canonicalJson(result));
}
