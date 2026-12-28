// The published records (`docs/design/published-records.md`): the stores a run of the gate in the
// merge queue judges from, never the local decision. The projection is an allow-list of whole
// stores: the verdicts, the role results, the contract choices, the contract store and the approval
// store of the base's configuration, each with every record its exact reader takes and a chain in
// the store form that only grew. The same check runs before the stores are published and after a run fetched them.
import { fromVersion5 } from '@temrax/core/config';
import type { EffectiveConfig } from '@temrax/core/config';
import { mergeGovernanceSettings } from '@temrax/core/config';
import { evidenceSettings } from '@temrax/core/evidence';
import { GovernanceStoreRefusal } from '@temrax/core/governance-store';
import type { ContractChoice, RecordTips } from '@temrax/schema/governance';
import { governanceRefs } from '@temrax/schema/governance';
import {
  gitGovernanceStore,
  isAncestor,
  PublishedStoreRefusal,
  readPublishedApprovals,
  readPublishedContracts,
  readPublishedGovernanceStore,
  refTips,
  resolveChain,
  resolveCommit,
  VerifyRefusal,
  type ContractChain,
  type ContractRevision,
  type GitRepository,
} from '@temrax/verify';
import { refCollisions } from './refs.ts';

/** The record kinds of the published governance stores. */
export const publishedKinds = Object.freeze(['verdict', 'role-result', 'contract-choice'] as const);
type PublishedKind = (typeof publishedKinds)[number];

/** One published ref and what its store holds. */
export interface PublishedRef {
  readonly ref: string;
  readonly holds: PublishedKind | 'contract-head' | 'plan-approval';
}

/** The tip of one published ref, `null` while its store is empty. */
export interface PublishedTip {
  readonly ref: string;
  readonly commit: string | null;
}

export type PublishedRefusalCode =
  | 'configuration_unsupported'
  | 'ref_collision'
  | 'store_refused'
  | 'foreign_record'
  | 'choice_conflict'
  | 'contract_unstored'
  | 'contract_chain_unauthorized'
  | 'stores_moved'
  | 'git_failed';

export interface PublishedRefusal {
  readonly code: PublishedRefusalCode;
  /** The ref the refusal is about, or `null` for the whole projection. */
  readonly ref: string | null;
  readonly detail: Readonly<Record<string, unknown>>;
}

export type PublishedAnswer =
  | {
      readonly status: 'checked';
      /** Every published ref with its tip, sorted by ref. */
      readonly tips: readonly PublishedTip[];
      /** How many records each published store holds, by ref. */
      readonly counts: Readonly<Record<string, number>>;
      /** A change of approvers can disqualify a package. Every digest of that package is blocked. */
      readonly unauthorizedContracts?: ReadonlyMap<string, PublishedRefusal>;
    }
  | { readonly status: 'refused'; readonly reason: PublishedRefusal };

class Refused extends Error {
  readonly reason: PublishedRefusal;
  constructor(
    code: PublishedRefusalCode,
    ref: string | null,
    detail: Record<string, unknown> = {},
  ) {
    super(code);
    this.reason = { code, ref, detail };
  }
}

const byRef = (left: { readonly ref: string }, right: { readonly ref: string }) =>
  left.ref < right.ref ? -1 : left.ref > right.ref ? 1 : 0;

/**
 * The allow-list of the base's configuration: the three governance refs, its contract store and
 * its approval store (stage 1b's confirmations), sorted by ref. Every other ref (acceptances,
 * decisions, reports, evidence, markers, the observation namespace) is never published. A configuration before version 5 has no contract
 * store and refuses, as does a configured ref that collides with a governance ref.
 */
export function publishedRefs(config: EffectiveConfig): readonly PublishedRef[] {
  const { contractRef, approvalRef } = evidenceSettings(config).git;
  if (!fromVersion5(config) || contractRef === undefined)
    throw new Refused('configuration_unsupported', null, { schemaVersion: config.schemaVersion });
  const kinds = refCollisions(config);
  if (kinds.length > 0) throw new Refused('ref_collision', null, { kinds });
  const refs: PublishedRef[] = [
    ...publishedKinds.map((kind) => ({ ref: governanceRefs[kind], holds: kind })),
    { ref: contractRef, holds: 'contract-head' as const },
    { ref: approvalRef, holds: 'plan-approval' as const },
  ];
  return refs.sort(byRef);
}

/** The published refs of `config`, or the refusal `publishedRefs` throws for it. */
export function listPublishedRefs(
  config: EffectiveConfig,
):
  | { readonly status: 'listed'; readonly refs: readonly PublishedRef[] }
  | { readonly status: 'refused'; readonly reason: PublishedRefusal } {
  try {
    return { status: 'listed', refs: publishedRefs(config) };
  } catch (error) {
    if (error instanceof Refused) return { status: 'refused', reason: error.reason };
    throw error;
  }
}

/**
 * Runs `read`; a store's refusal becomes the projection's, named by its ref: Git is `git_failed`,
 * anything else `store_refused` with the store's reason (`store_broken`, `record_unreadable`), the
 * digest and the reader's code.
 */
async function reading<T>(ref: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    const refusal =
      error instanceof PublishedStoreRefusal || error instanceof GovernanceStoreRefusal
        ? error
        : error instanceof VerifyRefusal
          ? new PublishedStoreRefusal(error.code === 'git_failed' ? 'git_failed' : 'store_broken')
          : null;
    if (refusal === null) throw error;
    if (refusal.reason === 'git_failed') throw new Refused('git_failed', ref);
    throw new Refused('store_refused', ref, {
      reason: refusal.reason,
      digest: refusal.digest,
      refusal: refusal.refusal,
    });
  }
}

/** The key of a choice: one choice per repository, pull request and head. */
const choiceKey = (choice: ContractChoice) =>
  [choice.repository, String(choice.pullRequest), choice.head].join('\0');

interface CheckedStore {
  readonly tip: string | null;
  readonly count: number;
  readonly unauthorizedContracts?: ReadonlyMap<string, PublishedRefusal>;
}

/** A governance store: every record of `repository` and at most one choice per head. */
async function checkGovernanceStore(
  git: GitRepository,
  ref: string,
  kind: PublishedKind,
  repository: string,
  confirmedTip?: string | null,
): Promise<CheckedStore> {
  const store = await reading(ref, () =>
    readPublishedGovernanceStore(
      git,
      kind,
      confirmedTip === undefined ? undefined : { confirmedTip },
    ),
  );
  const choices = new Map<string, string>();
  for (const { digest, record } of store.records) {
    const named = record.kind === 'contract-choice' ? record.repository : record.binding.repository;
    if (named !== repository) throw new Refused('foreign_record', ref, { digest });
    if (record.kind !== 'contract-choice') continue;
    const other = choices.get(choiceKey(record));
    if (other !== undefined)
      throw new Refused('choice_conflict', ref, {
        pullRequest: record.pullRequest,
        head: record.head,
        digests: [other, digest].sort(),
      });
    choices.set(choiceKey(record), digest);
  }
  return { tip: store.tip, count: store.records.length };
}

function chainRefusal(
  ref: string,
  name: string,
  chain: Extract<ContractChain, { outcome: 'unauthorized' }>,
): Refused {
  return new Refused('contract_chain_unauthorized', ref, {
    package: name,
    revision: chain.revision,
    reason: chain.reason,
  });
}

interface VerifiedContractSnapshot {
  readonly repository: string;
  readonly ref: string;
  readonly tip: string | null;
  readonly revisions: readonly ContractRevision[];
}

// Verified contract snapshot read by `writeContractChoice`, reusable by `checkPublishedRecords`
// in the same operation only when `before` and `after` `refTips` confirm the ref tip is unchanged.
const writtenChoiceContracts = new WeakMap<
  Extract<ChoiceAnswer, { status: 'written' }>,
  VerifiedContractSnapshot
>();

/** A broken chain or an unapproved narrowing still breaks the projection. Membership in the
 * base's approver list can change independently of the append-only history. */
async function checkContractStore(
  git: GitRepository,
  ref: string,
  approvers: readonly string[],
  cached?: VerifiedContractSnapshot,
  confirmedTip?: string | null,
): Promise<CheckedStore> {
  const store =
    cached !== undefined
      ? { tip: cached.tip, revisions: cached.revisions }
      : await reading(ref, () =>
          readPublishedContracts(
            { ...git, ref },
            confirmedTip === undefined ? undefined : { confirmedTip },
          ),
        );
  const unauthorizedContracts = new Map<string, PublishedRefusal>();
  const packages = Map.groupBy(store.revisions, ({ head }) => head.package);
  for (const [name, revisions] of packages) {
    const chain = resolveChain(revisions, name, approvers, 'integrity-first');
    if (chain.outcome !== 'unauthorized') continue;
    const refusal = chainRefusal(ref, name, chain);
    if (chain.reason !== 'approver_unlisted') throw refusal;
    for (const { digest } of revisions) unauthorizedContracts.set(digest, refusal.reason);
  }
  return { tip: store.tip, count: store.revisions.length, unauthorizedContracts };
}

/** The approval store: whole, in the store form, only grown, every record read exactly. */
async function checkApprovalStore(
  git: GitRepository,
  ref: string,
  confirmedTip?: string | null,
): Promise<CheckedStore> {
  const store = await reading(ref, () =>
    readPublishedApprovals(
      { ...git, ref },
      confirmedTip === undefined ? undefined : { confirmedTip },
    ),
  );
  return { tip: store.tip, count: store.records.length };
}

/**
 * Checks the projection in `git` for `repository` under the base's configuration: every published
 * store whole, in the store form, only grown, every record read exactly and of this repository, at
 * most one contract choice per head. Check the chosen digest against unauthorizedContracts.
 * The tips are read before and after the stores and must not move. Answers every
 * published ref with its tip, or the first refusal; it writes nothing.
 */
export async function checkPublishedRecords(
  git: GitRepository,
  config: EffectiveConfig,
  repository: string,
  options?: {
    readonly afterChoice?: ChoiceAnswer | null;
    readonly confirmedTips?: ReadonlyMap<string, string | null>;
  },
): Promise<PublishedAnswer> {
  try {
    const refs = publishedRefs(config);
    const names = refs.map((entry) => entry.ref);
    const before = await tipLines(git, names);
    const beforeDirectTips = new Map(
      before
        .map((line) => line.split('\0'))
        .filter((parts) => parts.length === 3 && parts[2] === '')
        .map((parts) => [parts[0]!, parts[1]!]),
    );
    const cachedContracts =
      options?.afterChoice?.status === 'written'
        ? writtenChoiceContracts.get(options.afterChoice)
        : undefined;
    const tips: PublishedTip[] = [];
    const counts: Record<string, number> = {};
    let unauthorizedContracts: ReadonlyMap<string, PublishedRefusal> | undefined;
    const { approvers } = mergeGovernanceSettings(config);
    const confirmedTips = options?.confirmedTips;
    const settled = await Promise.allSettled(
      refs.map(({ ref, holds }) => {
        const confirmedTip = confirmedTips?.get(ref);
        if (holds === 'contract-head') {
          const reusable =
            cachedContracts !== undefined &&
            cachedContracts.repository === git.repository &&
            cachedContracts.ref === ref &&
            cachedContracts.tip !== null &&
            beforeDirectTips.get(ref) === cachedContracts.tip
              ? cachedContracts
              : undefined;
          return checkContractStore(git, ref, approvers, reusable, confirmedTip);
        }
        return holds === 'plan-approval'
          ? checkApprovalStore(git, ref, confirmedTip)
          : checkGovernanceStore(git, ref, holds, repository, confirmedTip);
      }),
    );
    for (const [index, outcome] of settled.entries()) {
      if (outcome.status === 'rejected') throw outcome.reason;
      const checked = outcome.value;
      const { ref } = refs[index]!;
      tips.push({ ref, commit: checked.tip });
      counts[ref] = checked.count;
      if (checked.unauthorizedContracts?.size)
        unauthorizedContracts = checked.unauthorizedContracts;
    }
    // Read again: no ref moved while the stores were read, and each reader read the tip listed.
    const after = await tipLines(git, names);
    const listed = new Map(after.map((line) => [line.split('\0')[0]!, line.split('\0')[1]!]));
    if (
      before.join('\n') !== after.join('\n') ||
      tips.some((tip) => (listed.get(tip.ref) ?? null) !== tip.commit)
    )
      throw new Refused('stores_moved', null);
    return {
      status: 'checked',
      tips,
      counts,
      ...(unauthorizedContracts && { unauthorizedContracts }),
    };
  } catch (error) {
    if (error instanceof Refused) return { status: 'refused', reason: error.reason };
    throw error;
  }
}

/** The tips of the named refs as comparable lines (`refTips`); a Git failure refuses. */
async function tipLines(git: GitRepository, refs: readonly string[]): Promise<readonly string[]> {
  try {
    return await refTips(git, refs);
  } catch (error) {
    if (error instanceof VerifyRefusal) throw new Refused('git_failed', null);
    throw error;
  }
}

export type ChoiceAnswer =
  | { readonly status: 'written'; readonly digest: string; readonly repeated: boolean }
  | { readonly status: 'refused'; readonly reason: PublishedRefusal };

/**
 * Writes the contract choice for one pull request head into its store, under the base's
 * configuration. The writer refuses a missing revision (`contract_unstored`) or an unauthorized
 * chain for the chosen package (`contract_chain_unauthorized`). The gate judges whether the
 * revision is the latest. Choosing another contract for the same head refuses `choice_conflict`.
 * The operator must push a new head to change the choice. Repeating the choice changes nothing.
 */
export async function writeContractChoice(
  git: GitRepository,
  config: EffectiveConfig,
  choice: Omit<ContractChoice, 'schemaVersion' | 'kind'>,
): Promise<ChoiceAnswer> {
  const ref = governanceRefs['contract-choice'];
  const record: ContractChoice = {
    schemaVersion: 1,
    kind: 'contract-choice',
    repository: choice.repository,
    pullRequest: choice.pullRequest,
    head: choice.head,
    contract: choice.contract,
  };
  try {
    // The configuration must name the published stores, and no configured ref may collide.
    const contractRef = publishedRefs(config).find((entry) => entry.holds === 'contract-head')!.ref;
    const contracts = await reading(contractRef, () =>
      readPublishedContracts({ ...git, ref: contractRef }),
    );
    const { revisions } = contracts;
    const chosen = revisions.find((revision) => revision.digest === record.contract);
    if (!chosen) throw new Refused('contract_unstored', contractRef, { digest: record.contract });
    const name = chosen.head.package;
    const chain = resolveChain(
      revisions,
      name,
      mergeGovernanceSettings(config).approvers,
      'integrity-first',
    );
    if (chain.outcome === 'unauthorized') throw chainRefusal(contractRef, name, chain);
    const added = await reading(ref, () =>
      gitGovernanceStore(git, 'contract-choice').add(record, (stored) => {
        const other = stored.find(
          (entry) =>
            choiceKey(entry.record) === choiceKey(record) &&
            entry.record.contract !== record.contract,
        );
        if (other !== undefined)
          throw new Refused('choice_conflict', ref, {
            pullRequest: record.pullRequest,
            head: record.head,
            digests: [other.digest],
          });
      }),
    );
    const answer: Extract<ChoiceAnswer, { status: 'written' }> = {
      status: 'written',
      digest: added.digest,
      repeated: added.repeated,
    };
    writtenChoiceContracts.set(answer, {
      repository: git.repository,
      ref: contractRef,
      tip: contracts.tip,
      revisions,
    });
    return answer;
  } catch (error) {
    if (error instanceof Refused) return { status: 'refused', reason: error.reason };
    throw error;
  }
}

/** A published store that did not only grow since the tips a run recorded. */
export interface GrowthFinding {
  readonly ref: string;
  /** `store_removed`: the ref is gone; `store_rewound`: its tip does not descend from the recorded. */
  readonly reason: 'store_removed' | 'store_rewound';
  readonly recorded: string;
  readonly current: string | null;
}

/**
 * Whether every store whose tip a run recorded only grew since: each recorded ref still has a tip,
 * and the recorded tip is that tip or one of its ancestors in `git`. A recorded tip that `git`
 * does not hold is no ancestor. A store that dropped an entry within its chain is refused by
 * `checkPublishedRecords` already. Answers the findings, sorted by ref; none means it grew.
 */
export async function checkGrowth(
  git: GitRepository,
  recorded: RecordTips,
  current: readonly PublishedTip[],
): Promise<GrowthFinding[]> {
  const findings: GrowthFinding[] = [];
  for (const tip of recorded.tips) {
    const now = current.find((entry) => entry.ref === tip.ref)?.commit ?? null;
    if (now === null) {
      findings.push({ ref: tip.ref, reason: 'store_removed', recorded: tip.commit, current: null });
      continue;
    }
    const held = (await resolveCommit(git, tip.commit)) === tip.commit;
    if (!held || !(await isAncestor(git, tip.commit, now)))
      findings.push({ ref: tip.ref, reason: 'store_rewound', recorded: tip.commit, current: now });
  }
  return findings;
}

/** The record tips of the checked stores: every published ref that has a tip, sorted by ref. */
export function recordTipsOf(repository: string, tips: readonly PublishedTip[]): RecordTips {
  return {
    schemaVersion: 1,
    kind: 'record-tips',
    repository,
    tips: tips
      .flatMap((tip) => (tip.commit === null ? [] : [{ ref: tip.ref, commit: tip.commit }]))
      .sort(byRef),
  };
}
