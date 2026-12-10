// The server's plan in the queue run (stage 1b, row M7.6a): which confirmation P uses (decision 7
// of the M7.6 design) and the server's own approval, derived the same way by P, V and G. Each rule
// beside its twin. Every name and value is invented.
import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalText } from '../src/canonical.ts';
import type { PlanApprovalV2 } from '@temrax/schema/verify';
import { parseVerifyRecord } from '@temrax/schema/verify';
import {
  chooseConfirmation,
  planScaffold,
  recordDigest,
  serverApproval,
  VerifyRefusal,
  type StoredConfirmation,
} from '../src/index.ts';
import { approvalOf, toyWorld } from './support/approved.ts';
import { toyInventory } from './support/world.ts';

const B = 'b'.repeat(40);
const OLD = 'a'.repeat(40);
const OTHER = 'e'.repeat(40);
const H = 'c'.repeat(40);
const CONTRACT = '6'.repeat(64);

function stored(
  digest: string,
  base: string,
  approvedAt: string,
  overrides: { head?: string; contract?: string } = {},
): StoredConfirmation {
  return {
    digest,
    approval: {
      approvedAt,
      subject: { base, head: overrides.head ?? H, tree: 'd'.repeat(40) },
      binding: { contract: overrides.contract ?? CONTRACT },
    } as unknown as PlanApprovalV2,
  };
}
const ancestors = new Set([OLD]);
const isAncestor = (older: string) => ancestors.has(older);
const choose = (list: readonly StoredConfirmation[]) =>
  chooseConfirmation(list, { base: B, head: H, contract: CONTRACT }, isAncestor)?.digest ?? null;

test('choose: the confirmation of the same base wins over a newer one of an ancestor', () => {
  assert.equal(
    choose([
      stored('1'.repeat(64), B, '2026-12-10T10:00:00Z'),
      stored('2'.repeat(64), OLD, '2026-12-10T11:00:00Z'),
    ]),
    '1'.repeat(64),
  );
  // Its twin without the same base: the ancestor's.
  assert.equal(choose([stored('2'.repeat(64), OLD, '2026-12-10T11:00:00Z')]), '2'.repeat(64));
});

test('choose: of several ancestors the newest; ties by digest; never a base that is no ancestor', () => {
  assert.equal(
    choose([
      stored('1'.repeat(64), OLD, '2026-12-10T09:00:00Z'),
      stored('2'.repeat(64), OLD, '2026-12-10T11:00:00Z'),
    ]),
    '2'.repeat(64),
  );
  assert.equal(
    choose([
      stored('3'.repeat(64), OLD, '2026-12-10T11:00:00Z'),
      stored('2'.repeat(64), OLD, '2026-12-10T11:00:00Z'),
    ]),
    '2'.repeat(64),
  );
  // A newer confirmation for a base that is not an ancestor of B is never used.
  assert.equal(
    choose([
      stored('4'.repeat(64), OTHER, '2026-12-10T12:00:00Z'),
      stored('1'.repeat(64), OLD, '2026-12-10T09:00:00Z'),
    ]),
    '1'.repeat(64),
  );
  assert.equal(choose([stored('4'.repeat(64), OTHER, '2026-12-10T12:00:00Z')]), null);
});

test('choose: another head or another contract is never chosen; nothing stored is none', () => {
  assert.equal(
    choose([stored('1'.repeat(64), B, '2026-12-10T10:00:00Z', { head: 'f'.repeat(40) })]),
    null,
  );
  assert.equal(
    choose([stored('1'.repeat(64), B, '2026-12-10T10:00:00Z', { contract: '7'.repeat(64) })]),
    null,
  );
  assert.equal(choose([]), null);
  // The twin: the same head and contract.
  assert.equal(choose([stored('1'.repeat(64), B, '2026-12-10T10:00:00Z')]), '1'.repeat(64));
});

test('server approval: a version-2 team approval of the server scaffold, the same for the same inputs', async (t) => {
  const world = await toyWorld(t);
  const confirmed: PlanApprovalV2 = {
    ...approvalOf(world.scaffold, { mode: 'team' }),
    schemaVersion: 2,
    approver: { role: 'architect', profile: 'toy-architect' },
    subject: { base: world.base, head: world.head, tree: world.scaffold.binding.tree },
  };
  const run = { head: world.head, plannedAt: '2026-12-10T20:00:00Z' };
  const first = serverApproval(confirmed, world.scaffold, run);
  // It reads as a version-2 plan approval, and the same inputs give the same digest.
  assert.deepEqual(parseVerifyRecord(canonicalText(first), 'plan-approval'), first);
  assert.equal(recordDigest(serverApproval(confirmed, world.scaffold, run)), recordDigest(first));
  assert.equal(first.scaffold, recordDigest(world.scaffold));
  assert.deepEqual(first.decisions, confirmed.decisions);
  // Another inventory (V counted other cases): another scaffold, another approval.
  const other = planScaffold({
    binding: world.scaffold.binding,
    basePlan: world.plan,
    inventory: toyInventory(
      world.plan.groups.map((group) => group.group),
      4,
    ),
  });
  assert.notEqual(recordDigest(serverApproval(confirmed, other, run)), recordDigest(first));
  // Decisions that name other groups than the scaffold are refused.
  assert.throws(
    () =>
      serverApproval(
        { ...confirmed, decisions: confirmed.decisions.slice(1) },
        world.scaffold,
        run,
      ),
    (error: unknown) => error instanceof VerifyRefusal && error.code === 'invalid_plan',
  );
});
