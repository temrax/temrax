// The gate in the merge queue run (`docs/design/queue-gate.md`, "The queue run of temrax gate"):
// it binds the group commit Q to its queue entry and the pull request head H, checks that Q's tree is
// the merge of H onto its base B, and judges the delivery from the published records with the same
// composition as the local gate, never from a local decision. A group that is no current entry, a
// subject that does not hold, or a record set that cannot be read reports no decision. The caller
// passes the platform, the transport and the views in, so the gate imports no adapter.
import type { EffectiveConfig } from '@temrax/core/config';
import { ConfigRefusal, operationSettings } from '@temrax/core/config';
import type { GateDecision } from '@temrax/schema/governance';
import {
  baseConfiguration,
  changedPaths,
  gitGovernanceStore,
  repositoryHead,
  recordDigest,
  resolveCommit,
  treeOf,
  VerifyRefusal,
  type GitRepository,
} from '@temrax/verify';
import { judgeGate, type GateAnswer, type GateInput, type UnknownValidity } from './compose.ts';
import { classifyChange, type ChangeClass } from './content.ts';
import {
  checkPublishedRecords,
  listPublishedRefs,
  type PublishedAnswer,
  type PublishedTip,
} from './published.ts';
import type { VerifyInput } from './types.ts';
import { verifyInputOf, type VerifyRunJudgement } from './verify-run.ts';

/** How often the records are fetched and judged before the run gives up on moving tips. */
export const QUEUE_JUDGEMENTS = 3;

/** One read of the queue entry of the group commit, as the caller's adapter answered it. */
export type EntryRead =
  | {
      readonly outcome: 'current';
      readonly entry: { readonly entry: string; readonly pull: number; readonly head: string };
    }
  | { readonly outcome: 'stale' | 'refused'; readonly reason: string }
  | { readonly outcome: 'unreadable'; readonly code: string };

/** A seam that could not do its part; `code` names why (a transport or platform refusal). */
export class QueueRunSeamRefusal extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = 'QueueRunSeamRefusal';
    this.code = code;
  }
}

/** Previous-group continuity check resolved once per queue run for immutable base B. */
export type StoreHistoryCheck =
  | {
      readonly status: 'confirmed';
      readonly tips: readonly PublishedTip[];
      /** `true` when the preceding group ran the same tool pin and v1 `record-tips` format. */
      readonly incremental: boolean;
      readonly check: (
        tips: readonly PublishedTip[],
      ) => Promise<
        | { readonly outcome: 'grown' }
        | { readonly outcome: 'rewritten'; readonly ref: string; readonly reason: string }
      >;
    }
  | { readonly status: 'missing'; readonly reason: string }
  | { readonly status: 'corrupt'; readonly reason: string };

/** Observable continuity state of the published stores relative to the preceding group. */
export type HistoryContinuity =
  | { readonly status: 'verified'; readonly incremental: boolean }
  | { readonly status: 'unverified'; readonly reason: string };

export interface QueueRunInput {
  /** The run's own repository: Q with its history, H and the records arrive through the seams. */
  readonly git: GitRepository;
  /** The repository's name at its VCS, such as `owner/name`. */
  readonly repository: string;
  /** B, the base the group formed on. */
  readonly base: string;
  /** Q, the group commit: the commit that lands. */
  readonly group: string;
  /** The enforcing path prefixes, from the caller at the base, never from the candidate. */
  readonly enforcing: readonly string[];
  /** The queue entry of Q: without `expected` the first read, with it the read before the result. */
  entry(expected?: { readonly entry: string; readonly head: string }): Promise<EntryRead>;
  /** Makes `commit` and its history present in `git`; refuses with a seam refusal. */
  fetchCommit(commit: string): Promise<void>;
  /** The merge tree of `base` and `head` in `git`; refuses with a seam refusal. */
  mergeTree(
    base: string,
    head: string,
  ): Promise<{ readonly tree: string } | { readonly conflict: true }>;
  /** Fetches exactly `refs` afresh into `git` and answers their tips; refuses with a seam refusal. */
  fetchRecords(refs: readonly string[]): Promise<readonly PublishedTip[]>;
  /** The tips of `refs` at the remote now; refuses with a seam refusal. */
  listRecords(refs: readonly string[]): Promise<readonly PublishedTip[]>;
  viewOf: GateInput['viewOf'];
  qaOrder?: GateInput['qaOrder'];
  /**
   * G's judgement of V for the bound subject (stage 1b, `judgeServerVerify`): absent when the run
   * planned no V (P found no confirmation that holds), so verify stays missing. Never throws.
   */
  serverVerify?(subject: {
    readonly pullRequest: number;
    readonly head: string;
    readonly tree: string;
  }): Promise<VerifyRunJudgement>;
  /**
   * Whether the published stores only grew since the donor's run read them (stage 1b, row M7.6b):
   * called with the tips each judgement fetched and checked; absent without a donor history.
   */
  storeTips?(
    tips: readonly PublishedTip[],
  ): Promise<
    | { readonly outcome: 'grown' }
    | { readonly outcome: 'rewritten'; readonly ref: string; readonly reason: string }
  >;
  /**
   * Resolves the preceding group's confirmed tips once per run: `confirmed` checks continuity
   * (using incremental history verification only when `incremental` is true), `missing` runs full
   * history verification with a visible `continuity: unverified` disclosure, and `corrupt` refuses
   * with `records_history_unreadable` without downgrading to `missing`.
   */
  storeHistory?(): Promise<StoreHistoryCheck>;
}

/** G's judgement of V, as the answer reports it. */
export type ServerVerifyView =
  | { readonly status: 'verified'; readonly green: string }
  | { readonly status: 'failed'; readonly part?: number }
  | { readonly status: 'refused'; readonly code: string }
  | { readonly status: 'confirmation_stale'; readonly detail: string };

function serverVerifyView(judgement: VerifyRunJudgement): ServerVerifyView {
  if (judgement.status === 'verified') return { status: 'verified', green: judgement.digest };
  if (judgement.status === 'refused') return { status: 'refused', code: judgement.code };
  if (judgement.status === 'confirmation_stale')
    return { status: 'confirmation_stale', detail: judgement.detail };
  return judgement.part === undefined
    ? { status: 'failed' }
    : { status: 'failed', part: judgement.part };
}

export type QueueRunReasonCode =
  | 'subject_unreadable'
  | 'subject_parents'
  | 'entry_stale'
  | 'entry_refused'
  | 'entry_unreadable'
  | 'entry_landed'
  | 'head_unfetched'
  | 'tree_differs'
  | 'configuration_refused'
  | 'mixed_rule_change'
  | 'records_refused'
  | 'records_rewritten'
  | 'records_history_unreadable'
  | 'records_unfetched'
  | 'contract_unchosen'
  /** Two contracts chosen for one head (row M7.6e; the published check refuses it first). */
  | 'contract_ambiguous'
  | 'gate_refused'
  | 'not_current';

export interface QueueRunReason {
  readonly code: QueueRunReasonCode;
  readonly detail: Readonly<Record<string, unknown>>;
}

/** The decision of a queue run: the gate decision record, its digest and its report. */
export interface QueueRunDecision {
  readonly record: GateDecision;
  readonly digest: string;
  readonly report: string;
  /** The records whose validity is unknown, with why: the views and Git reads that failed. */
  readonly unknownValidity: readonly UnknownValidity[];
}

export interface QueueRunAnswer {
  /** `passed` and `blocked` judged the subject; `void` reports nothing that binds. */
  readonly outcome: 'passed' | 'blocked' | 'void';
  readonly repository: string;
  readonly base: string;
  readonly group: string;
  /** The pull request and its head H, from the first read of the entry. */
  readonly pullRequest: number | null;
  readonly head: string | null;
  /** T, Q's tree, and the merge tree of B and H. */
  readonly tree: { readonly group: string | null; readonly merge: string | null };
  readonly entry: { readonly first: EntryRead | null; readonly last: EntryRead | null };
  readonly content: ChangeClass | null;
  /** The published refs the decision was judged from, with their tips and record counts. */
  readonly records: {
    readonly tips: readonly PublishedTip[];
    readonly counts: Readonly<Record<string, number>>;
  } | null;
  /** Whether store continuity against the preceding group was verified or fell back to full history. */
  readonly continuity?: HistoryContinuity;
  /** The contract digest the operator chose for H. */
  readonly contract: string | null;
  readonly decision: QueueRunDecision | null;
  /** G's judgement of V; `null` when the run planned no V or stopped before it. */
  readonly verify: ServerVerifyView | null;
  /** In the order of the run's steps. */
  readonly reasons: readonly QueueRunReason[];
  readonly judgements: number;
}

/** Every reason but `mixed_rule_change` voids the run: it reports no decision that binds. */
function voids(code: QueueRunReasonCode): boolean {
  return code !== 'mixed_rule_change';
}

class Stop extends Error {}

const sameTips = (left: readonly PublishedTip[], right: readonly PublishedTip[]) =>
  left.length === right.length &&
  left.every((tip, i) => tip.ref === right[i]!.ref && tip.commit === right[i]!.commit);

/** The parents of `commit` as far as the run needs them: none, one, or the first two. */
async function parentsOf(reads: QueueRunReads, commit: string): Promise<string[]> {
  const parents: string[] = [];
  for (const nth of [1, 2]) {
    const parent = await reads.commit(`${commit}^${nth}`);
    if (parent === null) break;
    parents.push(parent);
  }
  return parents;
}

const codeOf = (error: unknown): string => {
  if (error instanceof QueueRunSeamRefusal) return error.code;
  throw error;
};

/**
 * Judges the group commit `input.group` in the merge queue run, as `docs/design/queue-gate.md`
 * describes. Every step that cannot bind the subject or read the records ends the run with its
 * reason and no decision; a mixed rule change blocks and is judged on.
 */
export function judgeQueueRun(input: QueueRunInput): Promise<QueueRunAnswer> {
  return queueRunWith(input, queueRunReads(input));
}

/**
 * What the run reads from its own repository and the stores in it. `judgeQueueRun` reads them
 * through Git and the gate's composition; the counter-test of the run's steps replaces them.
 */
export interface QueueRunReads {
  /** The commit a revision names, or `null` (`resolveCommit`); throws verify's refusal. */
  commit(revision: string): Promise<string | null>;
  tree(commit: string): Promise<string>;
  /** The base configuration; throws the loader's or verify's refusal. */
  configuration(base: string): Promise<EffectiveConfig>;
  changed(base: string, group: string): Promise<string[]>;
  check(
    config: EffectiveConfig,
    confirmedTips?: ReadonlyMap<string, string | null>,
  ): Promise<PublishedAnswer>;
  /** The contracts chosen for the pull request at `head`, in the store's order. */
  choices(pullRequest: number, head: string): Promise<string[]>;
  judge(input: GateInput): Promise<GateAnswer>;
}

/** The reads of a queue run over the run's own repository: G's, and P's through the resolution. */
export function queueRunReads(input: Pick<QueueRunInput, 'git' | 'repository'>): QueueRunReads {
  const { git, repository } = input;
  return {
    commit: (revision) => resolveCommit(git, revision),
    tree: (commit) => treeOf(git, commit),
    configuration: async (base) => (await baseConfiguration(git, base)).config,
    changed: (base, group) => changedPaths(git, base, group),
    check: (config, confirmedTips) =>
      checkPublishedRecords(
        git,
        config,
        repository,
        confirmedTips === undefined ? undefined : { confirmedTips },
      ),
    choices: async (pullRequest, head) =>
      (await gitGovernanceStore(git, 'contract-choice').list())
        .filter(
          ({ record }) =>
            record.repository === repository &&
            record.pullRequest === pullRequest &&
            record.head === head,
        )
        .map(({ record }) => record.contract),
    judge: judgeGate,
  };
}

/** `judgeQueueRun` over the given reads. */
export async function queueRunWith(
  input: QueueRunInput,
  reads: QueueRunReads,
): Promise<QueueRunAnswer> {
  const { repository, base, group } = input;
  const reasons: QueueRunReason[] = [];
  const state = freshState();
  const stop = (code: QueueRunReasonCode, detail: Record<string, unknown> = {}): never => {
    reasons.push({ code, detail });
    throw new Stop();
  };
  try {
    await bind(input, reads, state, stop);
    const config = await configurationOf(reads, base, stop);
    state.content = classifyChange(
      await changesOf(reads, base, group, stop),
      config,
      input.enforcing,
    );
    if (state.content.kind === 'mixed')
      reasons.push({
        code: 'mixed_rule_change',
        detail: { rule: state.content.rule, product: state.content.product },
      });
    if (input.serverVerify !== undefined) {
      const judged = await input.serverVerify({
        pullRequest: state.pullRequest!,
        head: state.head!,
        tree: state.tree.group!,
      });
      state.verify = serverVerifyView(judged);
      state.verified = verifyInputOf(judged);
    }
    await judge(input, reads, config, state, stop);
    await readAgain(input, state, stop);
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
  }
  const voided = reasons.some((reason) => voids(reason.code));
  const closed =
    state.decision !== null &&
    (state.decision.record.decision === 'block' ||
      state.decision.record.decision === 'would-block');
  return {
    outcome: voided
      ? 'void'
      : reasons.length > 0 || closed || state.decision === null
        ? 'blocked'
        : 'passed',
    repository,
    base,
    group,
    pullRequest: state.pullRequest,
    head: state.head,
    tree: state.tree,
    entry: state.entry,
    content: state.content,
    records: state.records,
    ...(state.continuity === undefined ? {} : { continuity: state.continuity }),
    contract: state.contract,
    decision: state.decision,
    verify: state.verify,
    reasons,
    judgements: state.judgements,
  };
}

/**
 * What job P binds a queue run's plan to (row M7.6e): the pull request and its head H from Q's
 * queue entry, Q's tree, and the contract chosen for H, read exactly as G reads them.
 */
export interface QueueSubject {
  readonly pullRequest: number;
  readonly head: string;
  readonly tree: string;
  /** The digest of the contract head chosen for H in the published choices. */
  readonly contract: string;
}

export type QueueSubjectAnswer =
  | { readonly outcome: 'resolved'; readonly subject: QueueSubject }
  | {
      readonly outcome: 'refused';
      readonly reason: QueueRunReason;
      /** The pull request and head of Q's entry when the entry was read current, else null. */
      readonly entry: { readonly pullRequest: number; readonly head: string } | null;
    };

/** The seams of a queue run that resolving its subject needs, as G has them. */
export type QueueSubjectInput = Pick<
  QueueRunInput,
  'git' | 'repository' | 'base' | 'group' | 'entry' | 'fetchCommit' | 'mergeTree' | 'fetchRecords'
>;

/**
 * Resolves the subject of the queue run of Q on B (row M7.6e), with G's own steps: the subject
 * checks (Q's one parent B, the current entry, H fetched, Q's tree the merge of B and H), then the
 * published records at the configuration of B fetched and checked by G's own step, and the one
 * contract chosen for the entry's pull request at H. The first step that fails refuses with G's
 * reason, so P and G answer alike for one group. P reads the entry once: the read before the
 * result, the judgement and the stage 1b steps are G's alone.
 */
export async function resolveQueueSubject(input: QueueSubjectInput): Promise<QueueSubjectAnswer> {
  return queueSubjectWith(input, queueRunReads(input));
}

/** `resolveQueueSubject` over the given reads. */
export async function queueSubjectWith(
  input: QueueSubjectInput,
  reads: QueueRunReads,
): Promise<QueueSubjectAnswer> {
  const reasons: QueueRunReason[] = [];
  const state = freshState();
  // Declared as StopFn, so a call narrows as a call that never returns.
  const stop: StopFn = (code, detail = {}) => {
    reasons.push({ code, detail });
    throw new Stop();
  };
  try {
    await bind(input as QueueRunInput, reads, state, stop);
    const config = await configurationOf(reads, input.base, stop);
    const refs = recordRefs(config, stop);
    while (state.judgements < QUEUE_JUDGEMENTS) {
      state.judgements += 1;
      if ((await readRecords(input, reads, config, refs, state, stop)) === null) continue;
      return {
        outcome: 'resolved',
        subject: {
          pullRequest: state.pullRequest!,
          head: state.head!,
          tree: state.tree.group!,
          contract: state.contract!,
        },
      };
    }
    stop('not_current', { judgements: state.judgements });
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
  }
  const entry =
    state.pullRequest === null || state.head === null
      ? null
      : { pullRequest: state.pullRequest, head: state.head };
  return { outcome: 'refused', reason: reasons[0]!, entry };
}

/** The run's state as the steps fill it; P fills the subject part only. */
function freshState() {
  return {
    pullRequest: null as number | null,
    head: null as string | null,
    tree: { group: null as string | null, merge: null as string | null },
    entry: { first: null as EntryRead | null, last: null as EntryRead | null },
    content: null as ChangeClass | null,
    records: null as QueueRunAnswer['records'],
    continuity: undefined as HistoryContinuity | undefined,
    history: undefined as StoreHistoryCheck | undefined,
    contract: null as string | null,
    decision: null as QueueRunDecision | null,
    verify: null as ServerVerifyView | null,
    verified: undefined as VerifyInput | null | undefined,
    judgements: 0,
  };
}

type State = ReturnType<typeof freshState>;
type StopFn = (code: QueueRunReasonCode, detail?: Record<string, unknown>) => never;

/** Subject checks 4 to 6 of the note: Q's one parent B, the current entry, Q's tree the merge. */
async function bind(
  input: QueueRunInput,
  reads: QueueRunReads,
  state: State,
  stop: StopFn,
): Promise<void> {
  const { base, group } = input;
  // Q and its history, B among it, come from the remote: the run reads no other repository.
  try {
    await input.fetchCommit(group);
  } catch (error) {
    stop('subject_unreadable', { code: codeOf(error) });
  }
  try {
    if ((await reads.commit(group)) !== group || (await reads.commit(base)) !== base)
      stop('subject_unreadable');
    const parents = await parentsOf(reads, group);
    if (parents.length !== 1 || parents[0] !== base) stop('subject_parents', { parents });
    state.tree.group = await reads.tree(group);
  } catch (error) {
    if (error instanceof VerifyRefusal) stop('subject_unreadable');
    throw error;
  }

  const first = await input.entry();
  state.entry.first = first;
  if (first.outcome !== 'current') unbound(first, 'first', stop);
  const { pull, head } = first.entry;
  state.pullRequest = pull;
  state.head = head;

  try {
    await input.fetchCommit(head);
  } catch (error) {
    stop('head_unfetched', { code: codeOf(error) });
  }
  if ((await reads.commit(head).catch(() => null)) !== head)
    stop('head_unfetched', { code: 'head_missing' });

  let merged: Awaited<ReturnType<QueueRunInput['mergeTree']>>;
  try {
    merged = await input.mergeTree(base, head);
  } catch (error) {
    stop('tree_differs', { group: state.tree.group, merge: null, code: codeOf(error) });
  }
  if ('conflict' in merged) stop('tree_differs', { group: state.tree.group, merge: null });
  state.tree.merge = merged.tree;
  if (merged.tree !== state.tree.group)
    stop('tree_differs', { group: state.tree.group, merge: merged.tree });
}

/** A read that found no current entry stops the run with the read's own reason. */
function unbound(read: EntryRead, which: 'first' | 'last', stop: StopFn): never {
  if (read.outcome === 'stale') stop('entry_stale', { read: which, reason: read.reason });
  if (read.outcome === 'refused') stop('entry_refused', { read: which, reason: read.reason });
  if (read.outcome === 'unreadable') stop('entry_unreadable', { read: which, code: read.code });
  throw new Error('a current entry is no stop');
}

async function configurationOf(
  reads: QueueRunReads,
  base: string,
  stop: StopFn,
): Promise<EffectiveConfig> {
  try {
    return await reads.configuration(base);
  } catch (error) {
    if (error instanceof ConfigRefusal || error instanceof VerifyRefusal)
      stop('configuration_refused', { code: error.code });
    throw error;
  }
}

/** The paths Q changes on B; a Git read that fails leaves the subject unread. */
async function changesOf(
  reads: QueueRunReads,
  base: string,
  group: string,
  stop: StopFn,
): Promise<string[]> {
  try {
    return await reads.changed(base, group);
  } catch (error) {
    if (error instanceof VerifyRefusal) stop('subject_unreadable');
    throw error;
  }
}

/** Fetches, checks and judges the published records until their tips hold still, at most 3 times. */
/** The published refs of the configuration of B, or the run refuses `records_refused`. */
function recordRefs(config: EffectiveConfig, stop: StopFn): readonly string[] {
  const listed = listPublishedRefs(config);
  if (listed.status === 'refused')
    stop('records_refused', {
      code: listed.reason.code,
      ref: listed.reason.ref,
      detail: listed.reason.detail,
    });
  return listed.refs.map((entry) => entry.ref);
}

/**
 * One judgement's read of the published records, for G and for P (row M7.6e): fetched, checked as
 * the configuration of B demands, grown since the donor's history where G has one, and the one
 * contract chosen for H set in `state`. `null` when the fetch saw the remote move: the caller
 * counts the judgement and reads again. No choice refuses `contract_unchosen`, two different
 * choices `contract_ambiguous` (the published check refuses them as `choice_conflict` before).
 */
async function readRecords(
  input: Pick<QueueRunInput, 'fetchRecords' | 'storeTips' | 'storeHistory'>,
  reads: QueueRunReads,
  config: EffectiveConfig,
  refs: readonly string[],
  state: State,
  stop: StopFn,
): Promise<{
  readonly fetched: readonly PublishedTip[];
  readonly checked: Extract<PublishedAnswer, { readonly status: 'checked' }>;
} | null> {
  let fetched: readonly PublishedTip[];
  try {
    fetched = await input.fetchRecords(refs);
  } catch (error) {
    const code = codeOf(error);
    if (code === 'remote_moved') return null;
    stop('records_unfetched', { code });
  }
  state.continuity = undefined;
  let confirmedTips: ReadonlyMap<string, string | null> | undefined;
  if (input.storeHistory !== undefined) {
    state.history ??= await input.storeHistory();
    if (state.history.status === 'corrupt')
      stop('records_history_unreadable', { reason: state.history.reason });
    if (state.history.status === 'missing') {
      state.continuity = { status: 'unverified', reason: state.history.reason };
    } else if (state.history.incremental) {
      confirmedTips = new Map(state.history.tips.map((tip) => [tip.ref, tip.commit]));
    }
  }
  const checked = await reads.check(config, confirmedTips);
  if (checked.status === 'refused')
    stop('records_refused', {
      code: checked.reason.code,
      ref: checked.reason.ref,
      detail: checked.reason.detail,
    });
  state.records = { tips: checked.tips, counts: checked.counts };
  if (state.history?.status === 'confirmed') {
    const grown = await state.history.check(checked.tips);
    if (grown.outcome === 'rewritten')
      stop('records_rewritten', { ref: grown.ref, reason: grown.reason });
    state.continuity = { status: 'verified', incremental: state.history.incremental };
  } else if (input.storeHistory === undefined && input.storeTips !== undefined) {
    const grown = await input.storeTips(checked.tips);
    if (grown.outcome === 'rewritten')
      stop('records_rewritten', { ref: grown.ref, reason: grown.reason });
  }
  const choices = [...new Set(await reads.choices(state.pullRequest!, state.head!))];
  if (choices.length === 0 && operationSettings(config).mode === 'single-user') {
    state.contract = recordDigest(repositoryHead());
    return { fetched, checked };
  }
  if (choices.length === 0) stop('contract_unchosen');
  if (choices.length > 1) stop('contract_ambiguous', { choices: choices.sort() });
  state.contract = choices[0]!;
  const refusal = checked.unauthorizedContracts?.get(state.contract);
  if (refusal) stop('records_refused', { ...refusal });
  return { fetched, checked };
}

async function judge(
  input: QueueRunInput,
  reads: QueueRunReads,
  config: EffectiveConfig,
  state: State,
  stop: StopFn,
): Promise<void> {
  const { git, repository, base, group } = input;
  const refs = recordRefs(config, stop);
  const pullRequest = state.pullRequest!;
  const head = state.head!;
  while (state.judgements < QUEUE_JUDGEMENTS) {
    state.judgements += 1;
    state.decision = null;
    const read = await readRecords(input, reads, config, refs, state, stop);
    if (read === null) continue;
    const { fetched, checked } = read;
    const answer = await reads.judge({
      git,
      subject: { repository, pullRequest, base, head, merge: group },
      contract: state.contract!,
      green: null,
      verification: null,
      ...(state.verified === undefined ? {} : { verified: state.verified }),
      viewOf: input.viewOf,
      qaOrder: input.qaOrder,
    });
    if (answer.status === 'refused')
      stop('gate_refused', { code: answer.reason.code, detail: answer.reason.detail });
    state.decision = {
      record: answer.decision,
      digest: answer.digest,
      report: answer.report,
      unknownValidity: answer.unknownValidity ?? [],
    };
    let remote: readonly PublishedTip[];
    try {
      remote = await input.listRecords(refs);
    } catch (error) {
      // A decision counts only from a judgement whose records the remote still holds.
      state.decision = null;
      stop('records_unfetched', { code: codeOf(error) });
    }
    // The remote still holds exactly what was judged: done. Otherwise judge the new tips.
    if (sameTips(remote, fetched) && sameTips(remote, checked.tips)) return;
  }
  state.decision = null;
  stop('not_current', { judgements: state.judgements });
}

/** The read right before the result: the same entry at the same head, or the decision goes. */
async function readAgain(input: QueueRunInput, state: State, stop: StopFn): Promise<void> {
  const first = state.entry.first;
  if (first?.outcome !== 'current') return;
  const last = await input.entry({ entry: first.entry.entry, head: first.entry.head });
  state.entry.last = last;
  if (last.outcome === 'current') return;
  // In stage 1a the repository workflow does not hold the group: it may land before the run ends.
  if (last.outcome === 'stale' && last.reason === 'landed') stop('entry_landed');
  state.decision = null;
  unbound(last, 'last', stop);
}
