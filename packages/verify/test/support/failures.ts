import type { StackResult } from '@temrax/core/evidence';
import type { StepBody, KnownFailing } from '@temrax/schema/verify';
import { canonicalJson, sha256, type FailureCheck } from '../../src/index.ts';
import type { ExecutionWorld } from './execution.ts';

export const configuration = { schemaVersion: 5, mergeGovernance: { approvers: ['Toy-Owner'] } };
export const names = ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)];

export function exactInventory(world: ExecutionWorld): StackResult<'inventory'> {
  return {
    outcome: 'answered',
    output: {
      steps: world.world.plan.steps
        .filter((s) => s.class === 'test')
        .map((step) => ({
          step: step.id,
          outcome: 'listed',
          files: [
            {
              path: step.members[0]!,
              testKind: step.testKind!,
              cases: names.length,
              detail: names.map((id) => ({ id, outcome: null })),
            },
          ],
        })),
    },
  };
}

/** A hand-written approval in its own trusted memory store. */
export function approvedCases(
  world: ExecutionWorld,
  step: StepBody,
  options: Partial<KnownFailing> = {},
): FailureCheck {
  const bytes = Buffer.from(
    canonicalJson({
      kind: 'known-failing',
      schemaVersion: 1,
      base: world.world.base,
      approver: { account: 'toy-owner' },
      evidence: 'f'.repeat(64),
      failures: names.map((id) => ({ step: step.id, member: step.members[0]!, case: id })),
      ...options,
    }),
  );
  const digest = sha256(bytes);
  return {
    store: {
      destination: 'local',
      get: async (key) => (key === digest ? bytes : null),
      put: async () => {
        throw Error('read only');
      },
    },
    digest,
    aggregate: false,
    inventory: exactInventory(world),
  };
}
