// Fixtures shared by execution.test.ts, execution-2.test.ts, execution-3.test.ts and
// execution-tree.test.ts: the reports, the plan answers and the helper failure records. It
// registers no test.
import assert from 'node:assert/strict';
import type { HelperFailureRecord } from '@temrax/supervisor/execution';
import { type ExecutionRun } from '../../src/index.ts';
import { ends, toyReport, type ExecutionWorld } from './execution.ts';

export const green = toyReport({ passed: 3, failed: 0 });
export const red = toyReport({ passed: 2, failed: 1 });
export const allGreen = { build: ends(0), alpha: ends(0, green), beta: ends(0, green) };

export async function bytes(world: ExecutionWorld, digest: string): Promise<string> {
  const data = await world.store.get(digest);
  assert.ok(data, `evidence ${digest} is stored`);
  return Buffer.from(data).toString('utf8');
}

export function executed(run: ExecutionRun) {
  assert.equal(run.outcome, 'executed');
  return run as Extract<ExecutionRun, { outcome: 'executed' }>;
}

export const result = (run: ReturnType<typeof executed>, world: ExecutionWorld, member: string) =>
  run.obligations.find((entry) => entry.step === world.stepOf(member).id)!;

export const helperFailure = (
  outcome: 'policy_blocked' | 'helper_start_failed',
): HelperFailureRecord => ({
  outcome,
  cause: {
    call: 'stream',
    executable: 'toy-helper/keeper',
    code: 'UNKNOWN',
    errno: -4094,
    status: null,
    signal: null,
    detail: null,
  },
  evidence: outcome === 'policy_blocked' ? 'recorded' : 'no_record',
  policy:
    outcome === 'policy_blocked'
      ? {
          log: 'Microsoft-Windows-CodeIntegrity/Operational',
          event: 3077,
          record: 4711,
          time: '2026-12-04T10:00:00.0000000Z',
          policyName: 'Toy policy',
          policyId: '{toy}',
          status: '0xc0e90002',
        }
      : null,
});
