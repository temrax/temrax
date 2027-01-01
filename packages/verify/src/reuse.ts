// Reuse of an original result (REQ-VERIFY-007, REQ-VERIFY-008, claim 3; record 0004 decisions 5
// and 8, record 0008 decision 6). Only under a tier-3 grant for the plan's stack adapter, from the
// installation's protected configuration: tiers 1 and 2 take over no evidence (REQ-STACK-003). An
// original is taken over only when its receipt is complete, its effective inputs, environment and
// tool are identical, it ran for the same obligation, contract and profile on the same host, its
// head and base are ancestors of the current ones, its outputs are unchanged on disk, and no newer
// dispatch of an overlapping obligation failed, stopped or stayed open.
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  writeSync,
} from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { readEvidence, type EvidenceStore } from '@temrax/core/evidence';
import {
  parseVerifyRecord,
  type BasePlan,
  type ContractHead,
  type Dispatch,
  type PlanBinding,
  type StepBody,
  type StepRecord,
} from '@temrax/schema/verify';
import { readStoredRecords, type ApprovalStore } from './approval-store.ts';
import { canonicalJson, recordDigest } from './canonical.ts';
import { readExecutionRecord, type AnyExecutionRecord } from './execution-record.ts';
import { changedPaths, isAncestor, type GitRepository } from './git.ts';
import { loadJournalText, readJournal } from './journal.ts';
import { scopeCovers } from './scope.ts';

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
  | 'step_changed'
  | 'adapter_changed'
  | 'inputs_unbound'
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
  /** The stack adapter and version of that base plan: the grant must cover them too. */
  readonly adapter: { readonly name: string; readonly version: number };
  readonly terminal:
    | {
        readonly entry: 'end';
        readonly record: StepRecord;
        readonly recordDigest: string;
        readonly execution: AnyExecutionRecord;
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

/** Check each distinct plan once. The original must still prove its plan in the store. */
export async function matchingPlans(
  store: ApprovalStore,
  digests: readonly string[],
  plan: BasePlan,
) {
  const exact = recordDigest(plan);
  const matching = new Set([exact]);
  if (digests.every((digest) => digest === exact)) return matching;
  const expected = canonicalJson(plan);
  const others = await readStoredRecords(
    store,
    digests.filter((digest) => digest !== exact),
    'base-plan',
  );
  for (const [digest, original] of others)
    if (canonicalJson({ ...original, base: plan.base }) === expected) matching.add(digest);
  return matching;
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
  return readIndex(root, current, store, approvals);
}

type DispatchRecords = Omit<IndexedDispatch, 'step' | 'adapter'>;
interface CheckedRun {
  readonly text: string;
  readonly digests: readonly string[];
  readonly entries: readonly DispatchRecords[];
}

/** A fallback candidate needs its own fresh check. Only reuse decodes when the
 * journal still has identical bytes and every named record still hashes correctly. */
export function deliveryHistory(root: string, store: EvidenceStore, approvals: ApprovalStore) {
  const runs = new Map<string, CheckedRun>();
  return () => readIndex(root, '', store, approvals, runs);
}

async function readIndex(
  root: string,
  current: string,
  store: EvidenceStore,
  approvals: ApprovalStore,
  runs?: Map<string, CheckedRun>,
): Promise<readonly IndexedDispatch[] | null> {
  if (!isAbsolute(root)) return null;
  if (!existsSync(root)) return [];
  const entries: DispatchRecords[] = [];
  try {
    for (const name of readdirSync(root).sort()) {
      need(runPattern.test(name) ? name : null);
      if (name === current) continue;
      const contents = loadJournalText(root, name);
      const prior = runs?.get(name);
      if (prior?.text === contents) {
        for (const digest of prior.digests) need(await readEvidence(store, digest));
        for (const entry of prior.entries) entries.push(entry);
        continue;
      }
      const journal = readJournal(contents, name);
      // A last line without its line end may have been a start: what it said is not known.
      need(journal.torn ? null : journal);
      const start = entries.length;
      for (const entry of journal.dispatches) {
        const text = need(await storedText(store, entry.dispatch));
        const dispatch = parseVerifyRecord(text, 'dispatch');
        need(canonicalJson(dispatch) === text && dispatch.run === name ? dispatch : null);
        need(dispatch.sequence === entry.sequence ? dispatch : null);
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
          terminal,
        });
      }
      runs?.set(name, {
        text: contents,
        entries: entries.slice(start),
        digests: journal.dispatches.flatMap(({ dispatch, terminal }) =>
          terminal?.entry === 'end' ? [dispatch, terminal.record, terminal.execution] : [dispatch],
        ),
      });
    }
    // The plans come last and together. A run stores its plan before its journal starts, so none is
    // missing because it was asked for too early.
    const plans = await readStoredRecords(
      approvals,
      entries.map(({ dispatch }) => dispatch.binding.basePlan),
      'base-plan',
    );
    return entries.map((entry) => {
      const plan = need(plans.get(entry.dispatch.binding.basePlan));
      const step = need(plan.steps.find((body) => body.id === entry.dispatch.step));
      return {
        ...entry,
        step: { ...step },
        adapter: { name: plan.adapter.name, version: plan.adapter.version },
      };
    });
  } catch {
    // A refusal of any reader, a missing record or an unknown run: nothing is known.
    return null;
  }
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
  /** The stack adapter and version of the current base plan, which the grant covers. */
  readonly adapter: { readonly name: string; readonly version: number };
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
  /** Required for a resume across bases. Its digest binds the scope to the admitted plan. */
  readonly resumeContract?: ContractHead;
  /** The dispatches of originals the resumed run took over (its reuse list). */
  readonly resumed: ReadonlySet<string>;
  readonly current: CurrentDispatch;
  readonly store: EvidenceStore;
  readonly checkout: GitRepository;
}): Promise<OriginalChoice> {
  const { step, index, current } = input;
  if (input.resume !== null && !(await resumeScopeIntact(input)))
    return { outcome: 'refused', reason: 'binding_changed' };
  const candidates = index
    .filter(
      (entry) =>
        entry.dispatch.step === step.id &&
        (input.resume === null || entry.run === input.resume || input.resumed.has(entry.digest)) &&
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

// A merge can leave the candidate tree identical even when main has taken over a scoped
// change. Restart the entire run in that case, including originals carried by its reuse list.
async function resumeScopeIntact(input: Parameters<typeof chooseOriginal>[0]): Promise<boolean> {
  const { binding } = input.current;
  const bases = new Set<string>();
  for (const entry of input.index)
    if (entry.run === input.resume || input.resumed.has(entry.digest))
      bases.add(entry.dispatch.binding.base);
  bases.delete(binding.base);
  if (bases.size === 0) return true;
  const contract = input.resumeContract;
  if (!contract || recordDigest(contract) !== binding.contract) return false;
  for (const base of bases) {
    const moved = await changedPaths(input.checkout, base, binding.base).catch(() => null);
    if (moved === null || moved.some((path) => scopeCovers(contract.scope, path))) return false;
  }
  return true;
}

/**
 * Whether an indexed dispatch ended in a recorded completion of the obligation `step`: a recorded
 * end, a confirmed end with exit code 0, never stopped, the bound tree intact, the job directory
 * free, a report and case counts for a test, an outputs manifest exactly when the step has outputs,
 * and every artifact it names still in the store with its digest. The recheck judges the receipts
 * of a green run by it.
 */
export async function recordedCompletion(
  candidate: IndexedDispatch,
  step: StepBody,
  store: EvidenceStore,
): Promise<boolean> {
  if (candidate.terminal?.entry !== 'end') return false;
  const { record, execution } = candidate.terminal;
  const receipt = record.receipt!;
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
    return false;
  for (const digest of [receipt.report, receipt.outputs])
    if (digest !== null && (await storedText(store, digest)) === null) return false;
  return true;
}

/**
 * Whether an indexed dispatch ended in a complete receipt for the obligation `step`
 * (REQ-VERIFY-008): a recorded completion whose inputs were the same right before and right after
 * the command as its dispatch recorded (execution record version 2). Only such a result may stand
 * for another run: reuse takes over originals, and the recheck the originals of reused results, by
 * it.
 */
export async function completeReceipt(
  candidate: IndexedDispatch,
  step: StepBody,
  store: EvidenceStore,
): Promise<boolean> {
  if (candidate.terminal?.entry !== 'end') return false;
  const { execution } = candidate.terminal;
  if (
    execution.schemaVersion !== 2 ||
    execution.inputs === null ||
    execution.inputs.before !== execution.inputs.after ||
    execution.inputs.before !== candidate.dispatch.effective.inputs
  )
    return false;
  return recordedCompletion(candidate, step, store);
}

export function newerFailure(
  candidate: IndexedDispatch,
  step: StepBody,
  index: readonly IndexedDispatch[],
) {
  // No newer dispatch of an overlapping obligation that did not pass: not ended, stopped, red,
  // retried or still open; in any earlier run or this one.
  for (const later of index) {
    // Not older than the original: a start at the same instant counts as newer (fail closed).
    if (later.started < candidate.started || later.digest === candidate.digest) continue;
    if (later.step === null || !overlaps(step, later.step)) continue;
    const end = later.terminal;
    if (end?.entry !== 'end' || end.record.outcome !== 'passed' || end.execution.tree !== 'intact')
      return true;
  }
  return false;
}

async function refusalOf(
  candidate: IndexedDispatch,
  input: Parameters<typeof chooseOriginal>[0],
): Promise<ReuseRefusal | null> {
  const { step, current, store } = input;
  // The same obligation in every field, not only its identity: its needs (a capture), risks and
  // criteria decide what its evidence must show and how a failure counts.
  // The label is a display name only.
  const body = ({ label: _label, ...rest }: StepBody) => canonicalJson(rest);
  if (candidate.step === null || body(candidate.step) !== body(step)) return 'step_changed';
  // The grant covers the current adapter: the original must come from that same adapter.
  if (
    candidate.adapter.name !== current.adapter.name ||
    candidate.adapter.version !== current.adapter.version
  )
    return 'adapter_changed';
  if (!(await completeReceipt(candidate, step, store))) return 'incomplete_receipt';
  const { record, execution } = candidate.terminal as Extract<
    IndexedDispatch['terminal'],
    { entry: 'end' }
  >;
  const receipt = record.receipt!;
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
  if (newerFailure(candidate, step, input.index)) return 'newer_failure';
  for (const later of input.runDispatches)
    if (later.started >= candidate.started && overlaps(step, later.step) && !later.passed)
      return 'newer_failure';
  return null;
}

const reusedKeys = ['dispatch', 'record', 'step'];
/**
 * The reuse list of a run: one canonical JSON line per obligation it took over, naming the original's
 * dispatch, the reused step record and the step. `[]` without a list; `null` when it cannot be read
 * exactly (then a resume of that run takes over nothing it took over).
 */
export function readReuseList(
  root: string,
  run: string,
): readonly { readonly dispatch: string; readonly record: string; readonly step: string }[] | null {
  if (!isAbsolute(root) || !runPattern.test(run)) return null;
  const file = join(root, run, 'reused');
  if (!existsSync(file)) return [];
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  if (text.length > 0 && !text.endsWith('\n')) return null;
  const entries = [];
  for (const line of text.split('\n').slice(0, -1)) {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return null;
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
    const entry = value as Record<string, unknown>;
    if (
      Object.keys(entry).length !== reusedKeys.length ||
      !reusedKeys.every(
        (key) =>
          Object.hasOwn(entry, key) &&
          typeof entry[key] === 'string' &&
          digestPattern.test(entry[key] as string),
      ) ||
      canonicalJson(entry) !== line
    )
      return null;
    entries.push(entry as { dispatch: string; record: string; step: string });
  }
  return entries;
}

/** Appends one entry to the reuse list of `run` below `root`, whole and flushed. */
export function appendReuseList(
  root: string,
  run: string,
  entry: { readonly dispatch: string; readonly record: string; readonly step: string },
): void {
  const bytes = Buffer.from(canonicalJson(entry) + '\n', 'utf8');
  const descriptor = openSync(join(root, run, 'reused'), 'a', 0o600);
  try {
    let written = 0;
    while (written < bytes.length) {
      const count = writeSync(descriptor, bytes, written, bytes.length - written);
      if (count <= 0) throw new Error('reuse-list-write-incomplete');
      written += count;
    }
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

/**
 * The originals a resumed run took over, from its reuse list (REQ-VERIFY-010): an entry counts only
 * when its reused step record is in the store, canonical, of origin `reused`, of that run and step,
 * and names the indexed original behind the entry's dispatch (its record and run). Any other entry,
 * and a list that cannot be read exactly, contributes nothing.
 */
export async function resumedOriginals(
  root: string,
  run: string,
  index: readonly IndexedDispatch[],
  store: EvidenceStore,
): Promise<ReadonlySet<string>> {
  const accepted = new Set<string>();
  for (const entry of readReuseList(root, run) ?? []) {
    const original = index.find((candidate) => candidate.digest === entry.dispatch);
    if (original === undefined || original.terminal?.entry !== 'end') continue;
    if (original.dispatch.step !== entry.step) continue;
    const text = await storedText(store, entry.record);
    if (text === null) continue;
    let record: StepRecord;
    try {
      record = parseVerifyRecord(text, 'step-record');
    } catch {
      continue;
    }
    if (
      canonicalJson(record) === text &&
      record.origin === 'reused' &&
      record.run === run &&
      record.step === entry.step &&
      record.original.record === original.terminal.recordDigest &&
      record.original.run === original.run
    )
      accepted.add(entry.dispatch);
  }
  return accepted;
}
