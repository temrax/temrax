// The recheck (REQ-VERIFY-009): whether a green record applies to a merge commit, decided without
// execution. It has no slot API and starts no step; it reads Git, the stores and the green run's
// journal, and asks the stack adapter bound to the merge tree only `layout` and `affected`. A move
// of the base holds only when no moved path has a test impact; anything else is stale.
import { readEvidence, type EvidenceStore, type StackAdapter } from '@temrax/core/evidence';
import type { GreenRecord, StepRecord } from '@temrax/schema/verify';
import { readApproval, readStoredRecord, type ApprovalStore } from './approval-store.ts';
import { canonicalJson, readCanonicalRecord } from './canonical.ts';
import {
  changedPaths,
  isAncestor,
  resolveCommit,
  treeOf,
  untrustedConfigurationKeys,
  type GitRepository,
} from './git.ts';
import { ruleKindOf } from './guard.ts';
import { readExecutionRecord, type AnyExecutionRecord } from './execution-record.ts';
import { loadJournal, type EndEntry, type InterruptedEntry } from './journal.ts';
import {
  baseConfiguration,
  checkProvenance,
  verifierLocation,
  type CheckerSource,
} from './provenance.ts';
import { VerifyRefusal } from './refusal.ts';
import { readReuseList } from './reuse.ts';
import { readGreenRecord } from './verification.ts';

export interface RecheckInput {
  /** The repository holding the merge commit, its base and the green run's commits; read only. */
  readonly repository: GitRepository;
  /** The approval store holding the green run's plan records. */
  readonly store: ApprovalStore;
  readonly evidence: EvidenceStore;
  /** Absolute folder of the run journals that holds the green run's journal. */
  readonly journal: string;
  /** The green record's digest. */
  readonly green: string;
  /** The merge commit and the base it merges onto, full object IDs. */
  readonly candidate: string;
  readonly base: string;
  /** The trusted stack adapter, bound to the merge commit's tree. */
  readonly adapter: StackAdapter;
  /** The stack adapter and runner plugins that take part, beside the verifier and Git. */
  readonly checkers?: readonly CheckerSource[];
}
export type RecheckReason =
  | 'candidate_source'
  | 'unresolvable_source'
  | 'unsafe_git_configuration'
  | 'green_missing'
  | 'unbound_record'
  | 'uncovered_step'
  | 'receipt_broken'
  | 'unbound_candidate'
  | 'base_not_ancestor'
  | 'moved_own_path'
  | 'tree_mismatch'
  | 'rule_path_moved'
  | 'configuration_changed'
  | 'adapter_refused'
  | 'test_impact';
export type Recheck =
  | {
      readonly outcome: 'holds';
      readonly green: GreenRecord;
      /** The paths the base moved by since the green run, sorted. */
      readonly moved: readonly string[];
    }
  | {
      readonly outcome: 'stale';
      readonly reason: RecheckReason;
      /** The paths, keys or step identities the reason names, sorted. */
      readonly detail: readonly string[];
    };

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const stale = (reason: RecheckReason, detail: readonly string[] = []): Recheck => ({
  outcome: 'stale',
  reason,
  detail: [...detail].sort(),
});

async function evidenceRecord<K extends 'step-record' | 'dispatch'>(
  store: EvidenceStore,
  digest: string,
  kind: K,
) {
  const bytes = await readEvidence(store, digest);
  if (bytes === null) return null;
  return readCanonicalRecord(decoder.decode(bytes), kind);
}

/** A run's journal read exactly, with the terminal entry of each dispatch; `null` when unusable. */
function journalOf(
  root: string,
  run: string,
): ReadonlyMap<string, EndEntry | InterruptedEntry> | null {
  try {
    const journal = loadJournal(root, run);
    // A last line without its line end may have been a start: the journal is not complete.
    if (journal.torn) return null;
    return new Map(
      journal.dispatches.flatMap((entry) =>
        entry.terminal === null ? [] : [[entry.dispatch, entry.terminal] as const],
      ),
    );
  } catch {
    return null;
  }
}

async function storedRecord<K extends 'step-record' | 'dispatch'>(
  store: EvidenceStore,
  digest: string,
  kind: K,
) {
  try {
    return await evidenceRecord(store, digest, kind);
  } catch {
    return null;
  }
}

async function stored(store: EvidenceStore, digest: string): Promise<boolean> {
  try {
    return (await readEvidence(store, digest)) !== null;
  } catch {
    return false;
  }
}

/**
 * Whether a fresh step record is a complete receipt of `run`, as reuse requires one: its dispatch
 * of that run, step and attempt, ended in the run's journal with exactly this record and an
 * execution record that confirms the end with exit code 0, unstopped, the tree intact, the job
 * directory free and the inputs unchanged during the command; the report (always for a test) and
 * the outputs manifest it names still in the store with their digests.
 */
async function freshReceiptHolds(
  input: RecheckInput,
  record: StepRecord,
  digest: string,
  run: string,
  step: { readonly class: string; readonly outputs: readonly string[] },
  bound: { readonly binding: string; readonly approval: string } | null,
): Promise<boolean> {
  if (record.origin !== 'fresh' || record.outcome !== 'passed' || record.run !== run) return false;
  const { receipt } = record;
  const dispatch = await storedRecord(input.evidence, receipt.dispatch, 'dispatch');
  if (
    dispatch === null ||
    dispatch.run !== run ||
    dispatch.step !== record.step ||
    dispatch.attempt !== record.attempt ||
    (bound !== null &&
      (dispatch.approval !== bound.approval || canonicalJson(dispatch.binding) !== bound.binding))
  )
    return false;
  const terminal = journalOf(input.journal, run)?.get(receipt.dispatch);
  if (terminal?.entry !== 'end' || terminal.record !== digest) return false;
  let execution: AnyExecutionRecord;
  try {
    const bytes = await readEvidence(input.evidence, terminal.execution);
    if (bytes === null) return false;
    execution = readExecutionRecord(decoder.decode(bytes));
  } catch {
    return false;
  }
  if (
    execution.dispatch !== receipt.dispatch ||
    execution.outcome !== 'ended' ||
    execution.exit !== 0 ||
    receipt.exit !== 0 ||
    execution.cancel !== null ||
    execution.tree !== 'intact' ||
    execution.jobDirectory !== 'free' ||
    execution.schemaVersion !== 2 ||
    execution.inputs === null ||
    execution.inputs.before !== execution.inputs.after ||
    execution.inputs.before !== dispatch.effective.inputs ||
    (step.class === 'test' && (receipt.report === null || receipt.cases === null)) ||
    step.outputs.length > 0 !== (receipt.outputs !== null)
  )
    return false;
  for (const artifact of [receipt.report, receipt.outputs])
    if (artifact !== null && !(await stored(input.evidence, artifact))) return false;
  return true;
}

/** The steps of the green record whose step record is no complete receipt of its run, sorted. */
async function receiptsHold(
  input: RecheckInput,
  green: GreenRecord,
  steps: ReadonlyMap<string, { readonly class: string; readonly outputs: readonly string[] }>,
): Promise<string[]> {
  const broken: string[] = [];
  const bound = { binding: canonicalJson(green.binding), approval: green.approval };
  // The run's journal must be read exactly, with no torn last line, whatever its records say.
  if (journalOf(input.journal, green.run) === null) return green.steps.map((entry) => entry.step);
  const reused = readReuseList(input.journal, green.run);
  for (const entry of green.steps) {
    const step = steps.get(entry.step);
    const record = await storedRecord(input.evidence, entry.record, 'step-record');
    let holds =
      step !== undefined &&
      record !== null &&
      record.step === entry.step &&
      record.run === green.run &&
      record.outcome === 'passed';
    if (holds && record!.origin === 'fresh')
      holds = await freshReceiptHolds(input, record!, entry.record, green.run, step!, bound);
    else if (holds && record!.origin === 'reused') {
      // A reused result: the run's reuse list names it with its original's dispatch, and the
      // original is a complete receipt of its own run.
      const original = await storedRecord(input.evidence, record!.original.record, 'step-record');
      holds =
        original !== null &&
        original.origin === 'fresh' &&
        original.step === entry.step &&
        original.run === record!.original.run &&
        reused !== null &&
        reused.some(
          (line) =>
            line.record === entry.record &&
            line.step === entry.step &&
            line.dispatch === original.receipt.dispatch,
        ) &&
        (await freshReceiptHolds(
          input,
          original,
          record!.original.record,
          original.run,
          step!,
          null,
        ));
    }
    if (!holds) broken.push(entry.step);
  }
  return broken;
}

/** Decides whether the green record `input.green` applies to the merge commit `input.candidate`. */
export async function recheck(input: RecheckInput): Promise<Recheck> {
  const { repository } = input;
  try {
    checkProvenance(repository.repository, [
      { role: 'verifier', location: verifierLocation },
      { role: 'git', location: repository.git },
      { role: 'git', location: input.store.git },
      ...(input.checkers ?? []),
    ]);
  } catch (error) {
    if (
      error instanceof VerifyRefusal &&
      (error.code === 'candidate_source' || error.code === 'unresolvable_source')
    )
      return stale(error.code);
    throw error;
  }
  const keys = await untrustedConfigurationKeys(repository);
  if (keys.length > 0) return stale('unsafe_git_configuration', keys);

  // The green record and the plan records it names, exactly.
  const green = await readGreenRecord(input.evidence, input.green);
  if (green === null) return stale('green_missing');
  const { binding } = green;
  const approval = await readApproval(input.store, green.approval);
  const scaffold = await readStoredRecord(input.store, green.scaffold, 'plan-scaffold');
  const plan = await readStoredRecord(input.store, binding.basePlan, 'base-plan');
  const contract = await readStoredRecord(input.store, binding.contract, 'contract-head');
  const bound = canonicalJson(binding);
  if (
    approval === null ||
    scaffold === null ||
    plan === null ||
    contract === null ||
    approval.scaffold !== green.scaffold ||
    canonicalJson(approval.binding) !== bound ||
    canonicalJson(scaffold.binding) !== bound ||
    plan.base !== binding.base
  )
    return stale('unbound_record');
  if (
    (await resolveCommit(repository, binding.head)) !== binding.head ||
    (await treeOf(repository, binding.head)) !== binding.tree
  )
    return stale('unbound_record');

  // Every obligation the approval runs has its step record, and each is a receipt of the run.
  const runs = new Set(
    approval.decisions.filter((entry) => entry.decision === 'run').map((entry) => entry.group),
  );
  const expected = new Set(
    plan.groups.filter((group) => runs.has(group.group)).flatMap((group) => group.steps),
  );
  const named = green.steps.map((entry) => entry.step);
  const uncovered = [
    ...[...expected].filter((step) => !named.includes(step)),
    ...named.filter((step) => !expected.has(step)),
  ];
  if (uncovered.length > 0 || new Set(named).size !== named.length)
    return stale('uncovered_step', uncovered);
  const broken = await receiptsHold(
    input,
    green,
    new Map(plan.steps.map((step) => [step.id, step])),
  );
  if (broken.length > 0) return stale('receipt_broken', broken);

  // The merge commit: the green head's tree with the paths the base moved by taken from the base.
  if (
    (await resolveCommit(repository, input.candidate)) !== input.candidate ||
    (await resolveCommit(repository, input.base)) !== input.base ||
    input.candidate.length !== binding.head.length
  )
    return stale('unbound_candidate');
  if (!(await isAncestor(repository, binding.base, input.base))) return stale('base_not_ancestor');
  const moved = await changedPaths(repository, binding.base, input.base);
  const own = new Set(plan.changed);
  const overlap = moved.filter((path) => own.has(path));
  if (overlap.length > 0) return stale('moved_own_path', overlap);
  const movedSet = new Set(moved);
  const fromHead = await changedPaths(repository, binding.head, input.candidate);
  const fromBase = await changedPaths(repository, input.base, input.candidate);
  const foreign = [
    ...fromHead.filter((path) => !movedSet.has(path)),
    ...fromBase.filter((path) => !own.has(path)),
  ];
  if (foreign.length > 0) return stale('tree_mismatch', [...new Set(foreign)]);
  if (moved.length === 0) return { outcome: 'holds', green, moved };

  // A move holds only without test impact: no rule path, the same configuration bytes, every moved
  // path mapped, and the adapter names no test, group or unknown path for them.
  const rules = moved.filter((path) => ruleKindOf(path) !== null);
  if (rules.length > 0) return stale('rule_path_moved', rules);
  let configuration: string | null;
  try {
    configuration = (await baseConfiguration(repository, input.base)).digest;
  } catch {
    configuration = null;
  }
  if (configuration !== plan.configuration) return stale('configuration_changed');
  const layout = await input.adapter.layout(moved);
  if (layout.outcome !== 'answered') return stale('adapter_refused');
  const classes = new Map(layout.output.classes.map((entry) => [entry.path, entry.class]));
  if (classes.size !== moved.length || moved.some((path) => !classes.has(path)))
    return stale('adapter_refused');
  const unmapped = moved.filter((path) => classes.get(path) === null);
  if (unmapped.length > 0) return stale('test_impact', unmapped);
  const affected = await input.adapter.affected(moved);
  if (affected.outcome !== 'answered') return stale('adapter_refused');
  const { tests, groups, unknown } = affected.output;
  if (tests.length > 0 || groups.length > 0 || unknown.length > 0)
    return stale('test_impact', [
      ...new Set([...tests.map((test) => test.path), ...unknown, ...groups.map((g) => g.group)]),
    ]);
  return { outcome: 'holds', green, moved };
}
