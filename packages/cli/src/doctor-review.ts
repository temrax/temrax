// The review check of `temrax doctor` (REQ-REVIEW-011): the role-list entries the family policy
// always skips. In configuration version 5 a role names no author family, so the entries skipped
// for every author set are those of a role of `router.assignments` without a `review.familyPolicy`
// entry: such a role is blocked (REQ-REVIEW-003). The check only reads the configuration.
import type { EffectiveConfig, FamilyPolicy } from '@temrax/core/config';
import type { Check } from './doctor.ts';

/** The reason of a role list with entries the family policy always skips. */
export const ROLE_ENTRIES_SKIPPED = 'role_entries_skipped';

export interface SkippedRole {
  readonly role: string;
  /** The role's family policy; `null` when it has none. */
  readonly policy: FamilyPolicy | null;
  /** The role list's profiles, in the list's order, that the policy always skips. */
  readonly skipped: readonly string[];
}

/** The role lists of `config` whose entries the family policy skips for every author set. */
export function skippedRoleEntries(config: EffectiveConfig): SkippedRole[] {
  if (config.schemaVersion !== 5 && config.schemaVersion !== 6) return [];
  const policies = new Set(config.review.familyPolicy.map((entry) => entry.role));
  return config.router.assignments
    .filter((assignment) => !policies.has(assignment.role))
    .map((assignment) => ({
      role: assignment.role,
      policy: null,
      skipped: [...assignment.profiles],
    }));
}

/**
 * The check `id` over one configuration: `not_run` before version 5 (no review section),
 * `blocked` with every role list that has skipped entries, else `passed`. Each blocked role adds
 * an operator step.
 */
export function roleListCheck(id: string, config: EffectiveConfig, steps: string[]): Check {
  if (config.schemaVersion !== 5 && config.schemaVersion !== 6)
    return {
      id,
      status: 'not_run',
      reason: 'review_unconfigured',
      detail: { version: config.schemaVersion },
    };
  const roles = skippedRoleEntries(config);
  for (const entry of roles)
    steps.push(
      `The role list of ${entry.role} has entries the family policy always skips: review.familyPolicy has no entry for ${entry.role}, so every review of that role is blocked. Add a family policy for the role, or remove its role list from router.assignments.`,
    );
  return roles.length === 0
    ? { id, status: 'passed', reason: null, detail: { roles: config.router.assignments.length } }
    : { id, status: 'blocked', reason: ROLE_ENTRIES_SKIPPED, detail: { roles } };
}
