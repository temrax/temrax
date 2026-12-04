// Reuse of an original result (REQ-VERIFY-007, REQ-VERIFY-008, claim 3; record 0004 decisions 5
// and 8, record 0008 decision 6). Only under a tier-3 grant for the plan's stack adapter, from the
// installation's protected configuration: tiers 1 and 2 take over no evidence (REQ-STACK-003). An
// original is taken over only when its receipt is complete, its effective inputs, environment and
// tool are identical, it ran for the same obligation, contract and profile on the same host, its
// head and base are ancestors of the current ones, its outputs are unchanged on disk, and no newer
// dispatch of an overlapping obligation failed, stopped or stayed open.
import { existsSync, readdirSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { readEvidence, type EvidenceStore } from '@temrax/core/evidence';
import {
  parseVerifyRecord,
  type BasePlan,
  type Dispatch,
  type PlanBinding,
  type StepBody,
  type StepRecord,
} from '@temrax/schema/verify';
import { readStoredRecord, type ApprovalStore } from './approval-store.ts';
import { canonicalJson } from './canonical.ts';
import { readExecutionRecord, type ExecutionRecord } from './execution-record.ts';
import { isAncestor, type GitRepository } from './git.ts';
import { loadJournal } from './journal.ts';

/**
 * A tier-3 grant (record 0004 decision 8): the stack adapter and version qualified for evidence
 * reuse, with the SHA-256 of the bench acceptance evidence that qualifies it. It comes from the
 * installation's protected configuration only, never from a candidate or an adapter.
 */
export interface ReuseGrant {
  readonly adapter: string;
  readonly version: number;
  readonly evidence: string;
}

/** Why an obligation ran fresh although reuse was asked for. */
export type ReuseRefusal =
  | 'tier_unqualified'
  | 'journal_unreadable'
  | 'no_original'
  | 'incomplete_receipt'
  | 'other_host'
  | 'binding_changed'
  | 'inputs_changed'
  | 'not_ancestor'
  | 'outputs_changed'
  | 'newer_failure';

/** One journalled dispatch of an earlier run, its records read exactly from the store. */
export interface IndexedDispatch {
  readonly run: string;
  readonly digest: string;
  readonly dispatch: Dispatch;
  /** Milliseconds of `startedAt`. */
  readonly started: number;
  /** The obligation the dispatch ran, from the base plan its binding names; `null` when unknown. */
  readonly step: StepBody | null;
  readonly terminal:
    | {
        readonly entry: 'end';
        readonly record: StepRecord;
        readonly recordDigest: string;
        readonly execution: ExecutionRecord;
      }
    | { readonly entry: 'interrupted' }
    | null;
}

const runPattern = /^[0-9a-f]{32}$/u;
const digestPattern = /^[0-9a-f]{64}$/u;

/** Whether `grant` covers the base plan's stack adapter. */
export function grantCovers(grant: ReuseGrant | null, basePlan: BasePlan): boolean {
  return (
    grant !== null &&
    typeof grant.adapter === 'string' &&
    grant.adapter === basePlan.adapter.name &&
    grant.version === basePlan.adapter.version &&
    typeof grant.evidence === 'string' &&
    digestPattern.test(grant.evidence)
  );
}

async function storedText(store: EvidenceStore, digest: string): Promise<string | null> {
  try {
    const bytes = await readEvidence(store, digest);
    return bytes === null ? null : Buffer.from(bytes).toString('utf8');
  } catch {
    return null;
  }
}

class Unreadable extends Error {}
const need = <T>(value: T | null | undefined): T => {
  if (value === null || value === undefined) throw new Unreadable();
  return value;
};

/**
 * Every dispatch journalled below `root` by runs other than `current`, with its records read
 * exactly from the store and its obligation from the base plan its binding names (read from the
 * approval store). `null` when anything cannot be read: a journal, a record, a base plan, or a run
 * folder that is no run. Then nothing is known about originals or overlaps, and nothing is reused.
 */
export async function indexJournals(
  root: string,
  current: string,
  store: EvidenceStore,
  approvals: ApprovalStore,
): Promise<readonly IndexedDispatch[] | null> {
  if (!isAbsolute(root)) return null;
  if (!existsSync(root)) return [];
  const plans = new Map<string, BasePlan | null>();
  const planOf = async (digest: string) => {
    if (!plans.has(digest))
      plans.set(digest, await readStoredRecord(approvals, digest, 'base-plan').catch(() => null));
    return plans.get(digest) ?? null;
  };
  const entries: IndexedDispatch[] = [];
  try {
    for (const name of readdirSync(root).sort()) {
      need(runPattern.test(name) ? name : null);
      if (name === current) continue;
      const journal = loadJournal(root, name);
      for (const entry of journal.dispatches) {
        const text = need(await storedText(store, entry.dispatch));
        const dispatch = parseVerifyRecord(text, 'dispatch');
        need(canonicalJson(dispatch) === text && dispatch.run === name ? dispatch : null);
        need(dispatch.sequence === entry.sequence ? dispatch : null);
        const plan = need(await planOf(dispatch.binding.basePlan));
        const step = need(plan.steps.find((body) => body.id === dispatch.step));
        let terminal: IndexedDispatch['terminal'] = null;
        if (entry.terminal?.entry === 'interrupted') terminal = { entry: 'interrupted' };
        else if (entry.terminal?.entry === 'end') {
          const recordText = need(await storedText(store, entry.terminal.record));
          const record = parseVerifyRecord(recordText, 'step-record');
          const execution = readExecutionRecord(
            need(await storedText(store, entry.terminal.execution)),
          );
          need(canonicalJson(record) === recordText ? record : null);
          need(record.origin === 'fresh' && record.receipt.dispatch === entry.dispatch ? 1 : null);
          need(record.run === name && record.step === dispatch.step ? 1 : null);
          need(
            record.attempt === dispatch.attempt && execution.dispatch === entry.dispatch ? 1 : null,
          );
          terminal = { entry: 'end', record, recordDigest: entry.terminal.record, execution };
        }
        entries.push({
          run: name,
          digest: entry.dispatch,
          dispatch,
          started: Date.parse(dispatch.startedAt),
          step: { ...step },
          terminal,
        });
      }
    }
  } catch {
    // A refusal of any reader, a missing record or an unknown run: nothing is known.
    return null;
  }
  return entries;
}

/**
 * Whether two obligations overlap: the same identity, or a shared member under the same runner and
 * test kind (a newer failure of any obligation over a shared test speaks against the original).
 */
export function overlaps(one: StepBody, two: StepBody): boolean {
  if (one.id === two.id) return true;
  if (one.class !== 'test' || two.class !== 'test') return false;
  if (one.runner !== two.runner || one.testKind !== two.testKind) return false;
  return one.members.some((member) => two.members.includes(member));
}

/** What a dispatch in this run would bind, to compare with an original's dispatch. */
export interface CurrentDispatch {
  readonly binding: PlanBinding;
  readonly effective: Dispatch['effective'];
  readonly host: string;
  readonly platform: string;
  readonly arch: string;
  /** The manifest of the step's outputs on disk now, `null` without outputs. */
  readonly outputs: string | null;
}

/** A dispatch of this run so far, for the overlap check. */
export interface RunDispatch {
  readonly step: StepBody;
  readonly started: number;
  readonly passed: boolean;
}

export type OriginalChoice =
  | {
      readonly outcome: 'original';
      readonly original: IndexedDispatch & {
        readonly terminal: Extract<IndexedDispatch['terminal'], { entry: 'end' }>;
      };
    }
  | { readonly outcome: 'refused'; readonly reason: ReuseRefusal };

/**
 * The newest original that may stand for `step` now, or why none may. Candidates are passed
 * first-attempt fresh results of the same obligation (by identity) of earlier runs (of `resume`
 * alone when it is named), newest first; each is checked in this order: complete receipt, host,
 * binding, effective inputs, ancestry, outputs, newer overlapping failure. The newest candidate's refusal is
 * the reason when none is left.
 */
export async function chooseOriginal(input: {
  readonly step: StepBody;
  readonly index: readonly IndexedDispatch[];
  readonly runDispatches: readonly RunDispatch[];
  readonly resume: string | null;
  readonly current: CurrentDispatch;
  readonly store: EvidenceStore;
  readonly checkout: GitRepository;
}): Promise<OriginalChoice> {
  const { step, index, current } = input;
  const candidates = index
    .filter(
      (entry) =>
        entry.dispatch.step === step.id &&
        (input.resume === null || entry.run === input.resume) &&
        entry.terminal?.entry === 'end' &&
        entry.terminal.record.outcome === 'passed' &&
        entry.terminal.record.attempt === 1 &&
        entry.dispatch.attempt === 1,
    )
    .sort((one, two) => two.started - one.started);
  let reason: ReuseRefusal | null = null;
  for (const candidate of candidates) {
    const refusal = await refusalOf(candidate, input);
    if (refusal === null) return { outcome: 'original', original: candidate as never };
    reason ??= refusal;
  }
  return { outcome: 'refused', reason: reason ?? 'no_original' };
}

async function refusalOf(
  candidate: IndexedDispatch,
  input: Parameters<typeof chooseOriginal>[0],
): Promise<ReuseRefusal | null> {
  const { step, current, store } = input;
  const terminal = candidate.terminal as Extract<IndexedDispatch['terminal'], { entry: 'end' }>;
  const { record, execution } = terminal;
  const receipt = record.receipt!;
  // A complete receipt: a confirmed end with exit code 0, never stopped, the bound tree intact, and
  // every artifact it names still in the store with its digest (REQ-VERIFY-008).
  if (
    !Number.isFinite(candidate.started) ||
    execution.outcome !== 'ended' ||
    execution.exit !== 0 ||
    receipt.exit !== 0 ||
    execution.cancel !== null ||
    execution.tree !== 'intact' ||
    execution.jobDirectory !== 'free' ||
    (step.class === 'test' && (receipt.report === null || receipt.cases === null)) ||
    step.outputs.length > 0 !== (receipt.outputs !== null)
  )
    return 'incomplete_receipt';
  for (const digest of [receipt.report, receipt.outputs])
    if (digest !== null && (await storedText(store, digest)) === null) return 'incomplete_receipt';
  // Results of another host are never taken over (equivalence evidence is later work).
  const environment = execution.environment;
  if (
    environment.host !== current.host ||
    environment.platform !== current.platform ||
    environment.arch !== current.arch
  )
    return 'other_host';
  const bound = candidate.dispatch.binding;
  if (
    bound.contract !== current.binding.contract ||
    bound.profile !== current.binding.profile ||
    bound.package !== current.binding.package
  )
    return 'binding_changed';
  const effective = candidate.dispatch.effective;
  if (
    effective.inputs !== current.effective.inputs ||
    effective.environment !== current.effective.environment ||
    effective.tool !== current.effective.tool
  )
    return 'inputs_changed';
  // Established ancestry: the original's head and base lie behind the current ones.
  if (
    !(await isAncestor(input.checkout, bound.head, current.binding.head).catch(() => false)) ||
    !(await isAncestor(input.checkout, bound.base, current.binding.base).catch(() => false))
  )
    return 'not_ancestor';
  if (receipt.outputs !== null && (await storedText(store, receipt.outputs)) !== current.outputs)
    return 'outputs_changed';
  // No newer dispatch of an overlapping obligation that did not pass: not ended, stopped, red,
  // retried or still open; in any earlier run or this one.
  for (const later of input.index) {
    // Not older than the original: a start at the same instant counts as newer (fail closed).
    if (later.started < candidate.started || later.digest === candidate.digest) continue;
    if (later.step === null || !overlaps(step, later.step)) continue;
    const end = later.terminal;
    if (end?.entry !== 'end' || end.record.outcome !== 'passed' || end.execution.tree !== 'intact')
      return 'newer_failure';
  }
  for (const later of input.runDispatches)
    if (later.started >= candidate.started && overlaps(step, later.step) && !later.passed)
      return 'newer_failure';
  return null;
}
