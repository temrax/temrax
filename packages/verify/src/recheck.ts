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

import {
  baseConfiguration,
  checkProvenance,
  verifierLocation,
  type CheckerSource,
} from './provenance.ts';
import { VerifyRefusal } from './refusal.ts';
import {
  completeReceipt,
  indexJournals,
  readReuseList,
  recordedCompletion,
  type IndexedDispatch,
} from './reuse.ts';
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

async function storedRecord(store: EvidenceStore, digest: string) {
  try {
    return await evidenceRecord(store, digest, 'step-record');
  } catch {
    return null;
  }
}

/**
 * The steps of the green record whose step record is no complete receipt of its run, sorted. One
 * authority judges journals and receipts, the one reuse judges originals by: `indexJournals` reads
 * every run of the journal folder exactly (a torn or unreadable journal, a record that does not
 * match its entry, a sequence that is not its dispatch's: nothing is known, every step is broken),
 * and `recordedCompletion` and `completeReceipt` decide what a journalled end is.
 */
async function receiptsHold(
  input: RecheckInput,
  green: GreenRecord,
  steps: ReadonlySet<string>,
): Promise<string[]> {
  const index = await indexJournals(input.journal, '', input.evidence, input.store);
  if (index === null) return green.steps.map((entry) => entry.step);
  const byDispatch = new Map(index.map((entry) => [entry.digest, entry]));
  const reused = readReuseList(input.journal, green.run);
  const bound = canonicalJson(green.binding);
  // A passed fresh end of `run` with exactly the record `digest`: for a result of the green run a
  // recorded completion (its inputs may have moved during the command, ignored caches for one: the
  // run judged that result itself); for an original a result took over, a complete receipt, as
  // reuse required it.
  const ended = async (
    entry: IndexedDispatch | undefined,
    digest: string,
    run: string,
    judge: typeof recordedCompletion,
  ) =>
    entry !== undefined &&
    entry.run === run &&
    entry.terminal?.entry === 'end' &&
    entry.terminal.recordDigest === digest &&
    entry.terminal.record.outcome === 'passed' &&
    entry.step !== null &&
    (await judge(entry, entry.step, input.evidence));
  const broken: string[] = [];
  for (const entry of green.steps) {
    const record = await storedRecord(input.evidence, entry.record);
    let holds =
      steps.has(entry.step) &&
      record !== null &&
      record.step === entry.step &&
      record.run === green.run &&
      record.outcome === 'passed';
    if (holds && record!.origin === 'fresh') {
      // A fresh result: its dispatch of the green run, under the green binding and approval.
      const indexed = byDispatch.get(record!.receipt.dispatch);
      holds =
        indexed !== undefined &&
        indexed.dispatch.approval === green.approval &&
        canonicalJson(indexed.dispatch.binding) === bound &&
        (await ended(indexed, entry.record, green.run, recordedCompletion));
    } else if (holds && record!.origin === 'reused') {
      // A reused result: the run's reuse list names its original's dispatch, and that dispatch is a
      // complete receipt of the original's run with exactly the original record.
      const line = reused?.find((item) => item.record === entry.record && item.step === entry.step);
      const indexed = line === undefined ? undefined : byDispatch.get(line.dispatch);
      holds =
        indexed !== undefined &&
        indexed.dispatch.step === entry.step &&
        (await ended(indexed, record!.original.record, record!.original.run, completeReceipt));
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
  const broken = await receiptsHold(input, green, new Set(plan.steps.map((step) => step.id)));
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
