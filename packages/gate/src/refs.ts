// The configured refs a governance writer must not share with a governance ref: the approval,
// marker and contract refs and the observation namespace's ref root (`collidingGovernanceRefs`).
import type { EffectiveConfig } from '@temrax/core/config';
import { evidenceSettings } from '@temrax/core/evidence';
import {
  collidingGovernanceRefs,
  governanceRefs,
  type GovernanceRecordKind,
} from '@temrax/schema/governance';

/** The governance kinds whose fixed ref collides with a ref the configuration names. */
export function refCollisions(config: EffectiveConfig): GovernanceRecordKind[] {
  const { approvalRef, markerRef, contractRef } = evidenceSettings(config).git;
  const refs = [approvalRef, markerRef];
  if (contractRef !== undefined) refs.push(contractRef);
  if (config.schemaVersion !== 1) refs.push(`refs/temrax/${config.observation.namespace}`);
  return collidingGovernanceRefs(refs);
}

/** The refs whose tips a decision is judged from: the record stores and the contract store. */
export function snapshotRefs(config: EffectiveConfig): string[] {
  const { contractRef } = evidenceSettings(config).git;
  const refs = [governanceRefs.verdict, governanceRefs['role-result'], governanceRefs.acceptance];
  if (contractRef !== undefined) refs.push(contractRef);
  return refs;
}
