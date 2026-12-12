// Acceptances (REQ-GATE-004, -005, REQ-PROD-016): the judgement of the acceptances a delivery
// received against its required surfaces, and the writer the interactive `temrax gate accept`
// calls. Only a listed approver counts, and only for the accepted state: the head, its tree, the
// contract and the image that lands. `docs/design/gate.md` is the note.
import { fromVersion5, operationSettings } from '@temrax/core/config';
import { actingAccount, type AccountReader } from '@temrax/core/vcs';
import type { EffectiveConfig } from '@temrax/core/config';
import { mergeGovernanceSettings } from '@temrax/core/config';
import { GovernanceStoreRefusal, type GovernanceStore } from '@temrax/core/governance-store';
import {
  canonicalGovernanceText,
  GovernanceRecordRefusal,
  parseGovernanceRecord,
  type Acceptance,
} from '@temrax/schema/governance';
import { resolveCommit, treeOf, VerifyRefusal, type GitRepository } from '@temrax/verify';
import { deliveryContract } from './contract.ts';
import { surfaceImages } from './image.ts';
import { refCollisions } from './refs.ts';
import type {
  ContractInput,
  GateReason,
  JudgementInput,
  ReasonCode,
  SurfaceImage,
} from './types.ts';

const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Approver accounts compare without case, as the configuration names each one once. */
export function isListedApprover(account: string, config: EffectiveConfig): boolean {
  const name = account.toLowerCase();
  return mergeGovernanceSettings(config).approvers.some(
    (approver) => approver.toLowerCase() === name,
  );
}

export interface AcceptanceOutcome {
  readonly reasons: readonly GateReason[];
  /** Digests of the acceptances that satisfied a required surface. */
  readonly counted: readonly string[];
}

const reasonAt = (code: ReasonCode, surface: string, record: string | null): GateReason => ({
  code,
  role: null,
  surface,
  record,
});

/** Judges the received acceptances against each required surface. Pure. */
export function judgeAcceptances(
  surfaces: readonly string[],
  input: JudgementInput,
  config: EffectiveConfig,
): AcceptanceOutcome {
  const { subject, landing, contract } = input;
  // One entry per digest, and only acceptances of the subject's repository.
  const received = [
    ...new Map(input.acceptances.map((entry) => [entry.digest, entry])).values(),
  ].filter((entry) => entry.record.repository === subject.repository);
  const images = new Map(landing.images.map((entry) => [entry.id, entry.image]));
  const reasons: GateReason[] = [];
  const counted: string[] = [];
  for (const surface of surfaces) {
    const landingImage = images.get(surface);
    const naming = received.filter((entry) =>
      entry.record.accepted.surfaces.some((accepted) => accepted.id === surface),
    );
    if (naming.length === 0) {
      reasons.push(reasonAt('acceptance_missing', surface, null));
      continue;
    }
    const failures = naming.map((entry) => {
      const { record, digest } = entry;
      const codes: ReasonCode[] = [];
      if (operationSettings(config).mode === 'team' && record.schemaVersion !== 2)
        codes.push('binding_mismatch');
      if (!isListedApprover(record.approver.account, config)) codes.push('acceptance_unlisted');
      if (
        record.accepted.head !== subject.head ||
        record.accepted.tree !== landing.headTree ||
        record.contract !== contract.digest
      )
        codes.push('acceptance_stale');
      const image = record.accepted.surfaces.find((accepted) => accepted.id === surface)!.image;
      if (landingImage === undefined || image !== landingImage) codes.push('image_changed');
      return { digest, codes };
    });
    const satisfying = failures.filter((entry) => entry.codes.length === 0);
    if (satisfying.length > 0) counted.push(...satisfying.map((entry) => entry.digest));
    else
      for (const entry of failures)
        for (const code of entry.codes) reasons.push(reasonAt(code, surface, entry.digest));
  }
  return { reasons, counted: [...new Set(counted)].sort(byString) };
}

export interface AcceptanceInput {
  /** The repository holding the head, the approval store and the contract store. */
  readonly git: GitRepository;
  /** The repository's name at its VCS, such as `owner/name`. */
  readonly repository: string;
  /** Typed in single-user mode only. Team mode takes the account from the adapter. */
  readonly account?: string;
  readonly vcs?: AccountReader;
  /** The accepted pull request head, a full object ID. */
  readonly head: string;
  /** The digest of the delivery's contract head. */
  readonly contract: string;
  /** The IDs of the accepted surfaces. */
  readonly surfaces: readonly string[];
  /** UTC timestamp of the acceptance. */
  readonly acceptedAt: string;
}

export type AcceptanceRefusalCode =
  | 'gate_unconfigured'
  | 'ref_collision'
  | 'account_unavailable'
  | 'approver_unlisted'
  | 'contract_unauthorized'
  | 'surface_unknown'
  | 'git_failed'
  | 'invalid_record'
  | 'store_refused';

export type AcceptanceWrite =
  | {
      readonly status: 'written';
      readonly digest: string;
      readonly record: Acceptance;
      readonly repeated: boolean;
    }
  | {
      readonly status: 'refused';
      readonly reason: {
        readonly code: AcceptanceRefusalCode;
        readonly detail: Readonly<Record<string, unknown>>;
      };
    };

const refused = (
  code: AcceptanceRefusalCode,
  detail: Readonly<Record<string, unknown>> = {},
): AcceptanceWrite => ({ status: 'refused', reason: { code, detail } });

/**
 * Writes an approver's acceptance of the surfaces `input.surfaces` at `input.head`. The tree and
 * every image are computed here, never taken from the caller. `config` is the base configuration.
 * Nothing is written on any refusal; the first refusal decides.
 */
export async function writeAcceptance(
  store: GovernanceStore<'acceptance'>,
  input: AcceptanceInput,
  config: EffectiveConfig,
): Promise<AcceptanceWrite> {
  if (!fromVersion5(config)) return refused('gate_unconfigured');
  const kinds = refCollisions(config);
  if (kinds.length > 0) return refused('ref_collision', { kinds });
  const team = operationSettings(config).mode === 'team';
  const account = team ? await actingAccount(input.vcs) : input.account;
  if (!account) return refused('account_unavailable');
  if (!isListedApprover(account, config)) return refused('approver_unlisted');
  let contract: ContractInput;
  try {
    contract = await deliveryContract(input.git, config, input.contract);
  } catch (error) {
    // A store that cannot be read authorizes nothing.
    if (error instanceof VerifyRefusal)
      return refused('contract_unauthorized', { refusal: error.code });
    throw error;
  }
  if (!contract.authorized || contract.head === null || contract.head.schemaVersion !== 2)
    return refused('contract_unauthorized', { refusal: null });
  const declared = contract.head.surfaces;
  const ids = [...new Set(input.surfaces)].sort(byString);
  const unknown = ids.filter((id) => !declared.some((surface) => surface.id === id));
  if (ids.length === 0 || unknown.length > 0)
    return refused('surface_unknown', { surfaces: unknown });

  let tree: string;
  let images: SurfaceImage[];
  try {
    if ((await resolveCommit(input.git, input.head)) !== input.head) return refused('git_failed');
    tree = await treeOf(input.git, input.head);
    images = await surfaceImages(
      input.git,
      input.head,
      declared.filter((surface) => ids.includes(surface.id)),
    );
  } catch (error) {
    if (error instanceof VerifyRefusal) return refused('git_failed', { refusal: error.code });
    throw error;
  }
  const built: Acceptance = {
    ...(team
      ? ({ schemaVersion: 2, provenance: 'interactive-vcs-account' } as const)
      : ({ schemaVersion: 1, provenance: 'interactive-text-rule' } as const)),
    kind: 'acceptance',
    approver: { account },
    repository: input.repository,
    accepted: { head: input.head, tree, surfaces: images },
    contract: input.contract,
    acceptedAt: input.acceptedAt,
  };
  let record: Acceptance;
  try {
    record = parseGovernanceRecord(canonicalGovernanceText(built), 'acceptance');
  } catch (error) {
    if (error instanceof GovernanceRecordRefusal)
      return refused('invalid_record', { refusal: error.code });
    throw error;
  }
  try {
    const added = await store.add(record);
    return { status: 'written', digest: added.digest, record, repeated: added.repeated };
  } catch (error) {
    if (error instanceof GovernanceStoreRefusal)
      return refused('store_refused', {
        reason: error.reason,
        digest: error.digest,
        refusal: error.refusal,
      });
    throw error;
  }
}
