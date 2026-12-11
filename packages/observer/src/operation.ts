// Only spans reported by the operation command use these lists. Client adapters have
// their own phase names. The entry layer supplies the project's assignment roles.
export const OPERATION_SOURCE = 'observe-emit';

const phases = new Set([
  'delivery',
  'review',
  'qa',
  'verification',
  'gate',
  'owner',
  'ci',
  'queue',
  'planning',
  'spec',
  'define',
  'ship',
  'claim',
  'build',
  'visual_acceptance',
  'merge',
]);
const roles = new Set([
  'owner',
  'approver',
  'architect',
  'author',
  'implementer',
  'reviewer',
  'qa',
]);

export function isOperationSpan(
  role: string | undefined,
  phase: string | undefined,
  assignmentRoles: readonly string[] = [],
): boolean {
  return (
    phase !== undefined &&
    phases.has(phase) &&
    role !== undefined &&
    (roles.has(role) || assignmentRoles.includes(role))
  );
}
