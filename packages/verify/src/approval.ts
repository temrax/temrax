// The rules a plan approval must meet before its plan may start (REQ-VERIFY-004 to -006, claim 2).
import {
  mergeGovernanceSettings,
  operationSettings,
  type EffectiveConfig,
} from '@temrax/core/config';
import { isListedPerson, isVcsAccount, sameVcsAccount } from '@temrax/core/vcs';
import type {
  BasePlan,
  Confirmation,
  ContractHead,
  PlanApproval,
  PlanBinding,
  PlanScaffold,
} from '@temrax/schema/verify';
import { evidenceSettings } from '@temrax/core/evidence';
import { requiresAllCommands } from './command-selection.ts';
import { bindingDifferences } from './binding.ts';
import { recordDigest } from './canonical.ts';
import { mandatoryGroups, type MandatoryReason } from './plan.ts';

/** Only an approval that can count under the protected base may be used again. */
export function approvalAccountAllowed(approval: PlanApproval, config: EffectiveConfig): boolean {
  if (!config || operationSettings(config).mode !== approval.mode) return false;
  if (approval.mode === 'single-user') return true;
  if (approval.schemaVersion !== 3 || !isVcsAccount(approval.approver.account)) return false;
  const growth = approval.growth.approver;
  return (
    growth === null ||
    (sameVcsAccount(growth.account, approval.approver.account) &&
      isListedPerson(growth.account, mergeGovernanceSettings(config).approvers))
  );
}

/** A regular team approval has no subject and can never stand in for a confirmation. */
export function isConfirmation(
  approval: PlanApproval,
  config: EffectiveConfig,
): approval is Confirmation {
  return (
    approval.schemaVersion !== 1 &&
    approval.subject !== null &&
    !(
      approval.mode === 'team' &&
      approval.decisions.some((d) => d.decision === 'exclude') &&
      requiresAllCommands(evidenceSettings(config).stack)
    ) &&
    approvalAccountAllowed(approval, config)
  );
}

export interface ApprovalContext {
  readonly config: EffectiveConfig;
  /** The binding recomputed from the candidate as it is now. */
  readonly binding: PlanBinding;
  /** The scaffold recomputed under that binding. */
  readonly scaffold: PlanScaffold;
  readonly basePlan: BasePlan;
  readonly contract: ContractHead;
  /** Whether the line exists and is not blank in a versioned file at the bound head. */
  readonly evidenceLine: (path: string, line: number) => Promise<boolean>;
}

export type ApprovalVerdict =
  | { readonly valid: true; readonly run: readonly string[] }
  | { readonly valid: false; readonly reason: 'stale_plan'; readonly fields: readonly string[] }
  | { readonly valid: false; readonly reason: 'unsupported_mode' | 'approver_not_architect' }
  | {
      readonly valid: false;
      readonly reason: 'missing_decision' | 'unknown_group';
      readonly groups: readonly string[];
    }
  | {
      readonly valid: false;
      readonly reason: 'deselected_mandatory';
      readonly groups: readonly { readonly group: string; readonly mandatory: MandatoryReason }[];
    }
  | {
      readonly valid: false;
      readonly reason: 'invalid_evidence';
      readonly evidence: readonly { readonly path: string; readonly line: number }[];
    };

/** An environment file is never read, not even to check that a line exists. */
function namesEnvironmentFile(path: string): boolean {
  return path.split('/').some((segment) => segment.toLowerCase().startsWith('.env'));
}

/**
 * Checks an approval against the plan as it is now. The binding and the scaffold digest must be
 * equal; single-user mode needs the architect; every scaffold group needs exactly one decision; a
 * mandatory group must run; every evidence line must exist at the bound head.
 */
export async function checkApproval(
  approval: PlanApproval,
  context: ApprovalContext,
): Promise<ApprovalVerdict> {
  const fields: string[] = bindingDifferences(approval.binding, context.binding);
  if (approval.scaffold !== recordDigest(context.scaffold)) fields.push('scaffold');
  if (fields.length > 0) return { valid: false, reason: 'stale_plan', fields };
  if (!approvalAccountAllowed(approval, context.config))
    return { valid: false, reason: 'unsupported_mode' };
  if (approval.approver.role !== 'architect')
    return { valid: false, reason: 'approver_not_architect' };
  const scaffoldGroups = new Set(context.scaffold.groups.map((group) => group.group));
  const decided = new Map(approval.decisions.map((decision) => [decision.group, decision]));
  const unknownGroups = [...decided.keys()].filter((group) => !scaffoldGroups.has(group));
  if (unknownGroups.length > 0)
    return { valid: false, reason: 'unknown_group', groups: unknownGroups };
  const missing = [...scaffoldGroups].filter((group) => !decided.has(group));
  if (missing.length > 0) return { valid: false, reason: 'missing_decision', groups: missing };
  const deselected = [...mandatoryGroups(context.basePlan, context.contract)]
    .filter(([group]) => decided.get(group)!.decision !== 'run')
    .map(([group, mandatory]) => ({ group, mandatory }));
  if (deselected.length > 0)
    return { valid: false, reason: 'deselected_mandatory', groups: deselected };
  if (approval.mode === 'single-user' && approval.decisions.some((d) => d.decision === 'exclude'))
    return { valid: false, reason: 'unsupported_mode' };
  // Each named line is checked once, however many decisions cite it.
  const evidence = new Map(
    approval.decisions
      .flatMap((decision) => decision.evidence)
      .map((entry) => [entry.path + '\n' + entry.line, entry]),
  );
  const invalid = [];
  for (const entry of evidence.values())
    if (namesEnvironmentFile(entry.path) || !(await context.evidenceLine(entry.path, entry.line)))
      invalid.push({ path: entry.path, line: entry.line });
  if (invalid.length > 0) return { valid: false, reason: 'invalid_evidence', evidence: invalid };
  return {
    valid: true,
    run: approval.decisions
      .filter((decision) => decision.decision === 'run')
      .map((decision) => decision.group),
  };
}
