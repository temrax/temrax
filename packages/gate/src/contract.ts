// The delivery's contract (REQ-GATE-016): the head stored under the digest the caller names, and
// whether it is its package's latest authorized revision. A caller cannot choose a weaker contract:
// an older or unauthorized head is `contract_unauthorized`, and a green record bound to another
// digest is `verify_contract_mismatch`.
import type { EffectiveConfig } from '@temrax/core/config';
import { mergeGovernanceSettings } from '@temrax/core/config';
import { evidenceSettings } from '@temrax/core/evidence';
import {
  repositoryHead,
  usesRepositoryHead,
  checkContract,
  readStoredRecord,
  type GitRepository,
} from '@temrax/verify';
import type { ContractInput } from './types.ts';

/**
 * The contract head stored under `digest`, authorized when it is a version-2 head and the latest
 * authorized revision of its package in the contract store of `config`, judged with the
 * configuration's approvers. The head's bytes come from the approval store, where a verify plan
 * keeps them, else from the contract store itself: both name a record by the digest of its
 * canonical bytes, so the source changes nothing about which head it is or whether it is
 * authorized. The merge queue run has only the published contract store. A store that cannot be
 * read throws verify's refusal.
 */
export async function deliveryContract(
  git: GitRepository,
  config: EffectiveConfig,
  digest: string,
): Promise<ContractInput> {
  if (usesRepositoryHead(config, digest))
    return { digest, head: repositoryHead(), authorized: true };
  const { approvalRef, contractRef } = evidenceSettings(config).git;
  const store = contractRef === undefined ? null : { ...git, ref: contractRef };
  const head =
    (await readStoredRecord({ ...git, ref: approvalRef }, digest, 'contract-head')) ??
    (store === null ? null : await readStoredRecord(store, digest, 'contract-head'));
  if (head === null || head.schemaVersion !== 2) return { digest, head, authorized: false };
  const check = await checkContract(store, head, mergeGovernanceSettings(config).approvers);
  return { digest, head, authorized: check.outcome === 'bound' && check.digest === digest };
}
