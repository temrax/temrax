import type { BasePlan, ContractHead, PlanApproval } from '@temrax/schema/verify';
import { mandatoryGroups } from './plan.ts';

// Approval reasons that protect a known-failing step: a consumer of the change (`affected`), a
// risk class, a criterion or a changed test. Mandatory groups and fixed steps are checked separately.
const protectingReasons: ReadonlySet<string> = new Set([
  'affected',
  'risk',
  'criterion',
  'changed_test',
]);

/** Apply the protections once to the complete matches, before dispatch (REQ-VERIFY-012). */
export function omittedSteps(
  exact: ReadonlySet<string>,
  aggregate: boolean,
  basePlan: BasePlan,
  contract: ContractHead,
  approval: PlanApproval,
): ReadonlySet<string> {
  const omit = new Set<string>();
  if (aggregate || !exact.size) return omit;
  const mandatory = mandatoryGroups(basePlan, contract);
  const protectedGroups = new Set(
    approval.decisions
      .filter((decision) => decision.decision === 'run' && protectingReasons.has(decision.reason))
      .map((decision) => decision.group),
  );
  const protectedSteps = new Set(
    basePlan.groups.flatMap((group) =>
      mandatory.has(group.group) || protectedGroups.has(group.group) ? group.steps : [],
    ),
  );
  const protectedMembers = new Set([
    ...basePlan.changed,
    ...contract.criteria.flatMap((entry) => entry.tests),
  ]);
  for (const step of basePlan.steps) {
    if (!exact.has(step.id) || step.fixed || protectedSteps.has(step.id)) continue;
    if (step.criteria.length || step.risks.some((risk) => contract.risks.includes(risk))) continue;
    if (step.members.some((member) => protectedMembers.has(member))) continue;
    omit.add(step.id);
  }
  return omit;
}
