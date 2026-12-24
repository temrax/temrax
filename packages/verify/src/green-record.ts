// A green record and the receipts it names (REQ-VERIFY-009, REQ-VERIFY-014, REQ-VERIFY-016): one
// authority wherever a green record is trusted — recheck and the end of an aggregate run.
// Everything is read exactly from the stores and the journal folder.
import { setTimeout as delay } from 'node:timers/promises';
import { operationSettings } from '@temrax/core/config';
import { readEvidence, type EvidenceStore } from '@temrax/core/evidence';
import type { BasePlan, GreenRecord, PlanApproval } from '@temrax/schema/verify';
import { approvalAccountAllowed } from './approval.ts';
import { baseConfiguration } from './provenance.ts';
import { changedPaths } from './git.ts';
import { commandPlanMatches } from './command-selection.ts';
import { readApproval, readStoredRecord, type ApprovalStore } from './approval-store.ts';
import { canonicalJson, readCanonicalRecord } from './canonical.ts';
import {
  completeReceipt,
  indexJournals,
  newerFailure,
  readReuseList,
  recordedCompletion,
  type IndexedDispatch,
} from './reuse.ts';

const LOOKS = 5;
const AGAIN_MS = 100;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** A green record from the evidence store, read exactly; `null` when the store holds none. */
export async function readGreenRecord(
  store: EvidenceStore,
  digest: string,
): Promise<GreenRecord | null> {
  const bytes = await readEvidence(store, digest);
  if (bytes === null) return null;
  return readCanonicalRecord(
    new TextDecoder('utf-8', { fatal: true }).decode(bytes),
    'green-record',
  );
}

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
export async function receiptsHold(
  input: GreenRecordSources,
  green: GreenRecord,
  steps: ReadonlySet<string>,
  current = false,
): Promise<string[]> {
  const read = () => indexJournals(input.journal, '', input.evidence, input.store);
  let index = await read();
  // Another checkout of the clone can be at the beginning of its journal or in the middle of a line.
  for (let look = 1; index === null && look < LOOKS; look += 1) {
    await delay(AGAIN_MS);
    index = await read();
  }
  if (index === null) return green.steps.map((entry) => entry.step);
  const byDispatch = new Map(index.map((entry) => [entry.digest, entry]));
  const reused = readReuseList(input.journal, green.run);
  const bound = canonicalJson(green.binding);
  // Several checkouts of one clone share this journal. What one of them runs on another tree, or has
  // not ended yet, says nothing about this one.
  const sameTree = index.filter(({ dispatch }) => dispatch.binding.tree === green.binding.tree);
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
      // A full selection has no approval under which to reuse a previous execution.
      (green.approval !== green.scaffold || record.origin === 'fresh') &&
      record.outcome === 'passed';
    if (holds && record!.origin === 'fresh') {
      // A fresh result: its dispatch of the green run, under the green binding and approval.
      const indexed = byDispatch.get(record!.receipt.dispatch);
      holds =
        indexed !== undefined &&
        indexed.dispatch.approval === green.approval &&
        (!current || (indexed.step !== null && !newerFailure(indexed, indexed.step, sameTree))) &&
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

/** Where a green record and everything it names are read from. */
export interface GreenRecordSources {
  /** The approval store holding the green run's plan records. */
  readonly store: ApprovalStore;
  readonly evidence: EvidenceStore;
  /** Absolute folder of the run journals that holds the green run's journal. */
  readonly journal: string;
}
export type GreenRecordCheck =
  | {
      readonly outcome: 'valid';
      readonly green: GreenRecord;
      /** A single-user full selection has no separate approval. */
      readonly approval: PlanApproval | null;
      readonly plan: BasePlan;
    }
  | {
      readonly outcome: 'invalid';
      readonly reason: 'green_missing' | 'unbound_record' | 'uncovered_step' | 'receipt_broken';
      readonly detail: readonly string[];
    };

/**
 * Whether the green record `digest` is what a passed run wrote: read exactly from the evidence
 * store with its scaffold, base plan, contract and any approval bound to it. Every selected
 * obligation must have exactly one step record and each step record must be a
 * receipt of the run (`receiptsHold`). The one authority wherever a green record is trusted: the
 * recheck and the end of an aggregate run. Bytes under the digest that are
 * not a canonical green record throw `forged_record`.
 */
export async function checkGreenRecord(
  input: GreenRecordSources,
  digest: string,
  current = false,
): Promise<GreenRecordCheck> {
  const invalid = (
    reason: Extract<GreenRecordCheck, { outcome: 'invalid' }>['reason'],
    detail: readonly string[] = [],
  ) => ({ outcome: 'invalid', reason, detail: [...detail].sort() }) as const;
  const green = await readGreenRecord(input.evidence, digest);
  if (green === null) return invalid('green_missing');
  const { binding } = green;
  const full = green.approval === green.scaffold;
  const approval = full ? null : await readApproval(input.store, green.approval);
  const scaffold = await readStoredRecord(input.store, green.scaffold, 'plan-scaffold');
  const plan = await readStoredRecord(input.store, binding.basePlan, 'base-plan');
  const contract = await readStoredRecord(input.store, binding.contract, 'contract-head');
  const bound = canonicalJson(binding);
  if (
    scaffold === null ||
    plan === null ||
    contract === null ||
    canonicalJson(scaffold.binding) !== bound ||
    plan.base !== binding.base
  )
    return invalid('unbound_record');
  // Rechecking a green result must enforce the same account rule as admission.
  const base = await baseConfiguration(input.store, binding.base).catch(() => null);
  if (base === null) return invalid('unbound_record');
  const stack = base.settings.stack;
  if (stack.adapter === 'command') {
    const changed = await changedPaths(input.store, binding.base, binding.head).catch(() => null);
    if (!changed || !commandPlanMatches(plan, base, changed)) return invalid('unbound_record');
  }
  let expected: Set<string>;
  if (full) {
    if (operationSettings(base.config).mode !== 'single-user') return invalid('unbound_record');
    expected = new Set(plan.steps.map((step) => step.id));
  } else {
    if (
      !approval ||
      approval.scaffold !== green.scaffold ||
      canonicalJson(approval.binding) !== bound ||
      !approvalAccountAllowed(approval, base.config)
    )
      return invalid('unbound_record');
    const runs = new Set(
      approval.decisions.filter((entry) => entry.decision === 'run').map((entry) => entry.group),
    );
    expected = new Set(
      plan.groups.filter((group) => runs.has(group.group)).flatMap((group) => group.steps),
    );
  }
  const named = green.steps.map((entry) => entry.step);
  // A scoped command required by the base cannot be waived through a smaller approval.
  if (stack.adapter === 'command' && stack.commands?.some((command) => command.paths !== undefined))
    for (const step of plan.steps) expected.add(step.id);
  const uncovered = [
    ...[...expected].filter((step) => !named.includes(step)),
    ...named.filter((step) => !expected.has(step)),
  ];
  if (uncovered.length > 0 || new Set(named).size !== named.length)
    return invalid('uncovered_step', uncovered);
  const broken = await receiptsHold(
    input,
    green,
    new Set(plan.steps.map((step) => step.id)),
    current && full,
  );
  if (broken.length > 0) return invalid('receipt_broken', broken);
  return { outcome: 'valid', green, approval, plan };
}
