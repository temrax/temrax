// The server's plan in the queue run (stage 1b, row M7.6a): which confirmation P uses (decision 7
// of the M7.6 design) and the server's own approval, derived the same way by P, V and G. Each rule
// beside its twin. Every name and value is invented.
import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalText } from '../src/canonical.ts';
import type { PlanApprovalV2 } from '@temrax/schema/verify';
import { parseVerifyRecord } from '@temrax/schema/verify';
import {
  basePlan,
  chooseConfirmation,
  planBinding,
  planScaffold,
  planServerRun,
  recordDigest,
  serverApproval,
  VerifyRefusal,
  type AdapterGroup,
  type StoredConfirmation,
} from '../src/index.ts';
import { approvalOf, decisions, toyWorld } from './support/approved.ts';
import { testStep, toyGroups, toyInventory } from './support/world.ts';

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
  // Times compare as instants: a fraction of a second later is newer, however it is written.
  assert.equal(
    choose([
      stored('1'.repeat(64), OLD, '2026-12-10T12:00:00Z'),
      stored('2'.repeat(64), OLD, '2026-12-10T12:00:00.900Z'),
    ]),
    '2'.repeat(64),
  );
  assert.equal(
    choose([
      stored('1'.repeat(64), OLD, '2026-12-10T12:00:00.9Z'),
      stored('2'.repeat(64), OLD, '2026-12-10T12:00:00.10Z'),
    ]),
    '1'.repeat(64),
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

test('server approval: a version-2 approval of the server scaffold in the confirmation mode, the same for the same inputs', async (t) => {
  const world = await toyWorld(t);
  const confirmed: PlanApprovalV2 = {
    ...approvalOf(world.scaffold, { mode: 'team' }),
    schemaVersion: 2,
    approver: { role: 'architect', profile: 'toy-architect' },
    subject: { base: world.base, head: world.head, tree: world.scaffold.binding.tree },
  };
  const run = {
    head: world.head,
    plannedAt: '2026-12-10T20:00:00Z',
    basis: { case: 'first', initial: null, previous: null } as const,
  };
  const first = serverApproval(confirmed, world.scaffold, run);
  // It reads as a version-2 plan approval, and the same inputs give the same digest.
  assert.deepEqual(parseVerifyRecord(canonicalText(first), 'plan-approval'), first);
  assert.equal(recordDigest(serverApproval(confirmed, world.scaffold, run)), recordDigest(first));
  assert.equal(first.scaffold, recordDigest(world.scaffold));
  assert.deepEqual(first.decisions, confirmed.decisions);
  // The mode is the confirmation's: the base's own operation mode, never a fixed one.
  assert.equal(first.mode, 'team');
  assert.equal(
    serverApproval({ ...confirmed, mode: 'single-user' }, world.scaffold, run).mode,
    'single-user',
  );
  // The growth basis is the server's (row M7.6b): the scaffold itself while the history holds no
  // entry of the package, or none can be used (`first`, `missing`, `expired`); otherwise the
  // chosen oldest and newest entries. The decision and approver are the confirmation's.
  assert.equal(first.growth.initial, recordDigest(world.scaffold));
  assert.equal(first.growth.previous, null);
  assert.equal(first.growth.decision, confirmed.growth.decision);
  for (const absent of ['missing', 'expired'] as const) {
    const none = serverApproval(confirmed, world.scaffold, {
      ...run,
      basis: { case: absent, initial: null, previous: null },
    });
    assert.deepEqual(none.growth, first.growth, absent);
  }
  for (const chosen of ['found', 'foreign'] as const) {
    const based = serverApproval(confirmed, world.scaffold, {
      ...run,
      basis: { case: chosen, initial: 'a'.repeat(64), previous: 'b'.repeat(64) },
    });
    assert.equal(based.growth.initial, 'a'.repeat(64), chosen);
    assert.equal(based.growth.previous, 'b'.repeat(64), chosen);
  }
  // The confirmation's named host scaffolds are not used: another named basis, the same approval.
  const hostNamed = serverApproval(
    {
      ...confirmed,
      growth: { ...confirmed.growth, initial: 'c'.repeat(64), previous: 'd'.repeat(64) },
    },
    world.scaffold,
    run,
  );
  assert.deepEqual(hostNamed.growth, first.growth);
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

// ---- P's decision before V ---------------------------------------------------------------------

async function planWorld(t: import('node:test').TestContext) {
  const world = await toyWorld(t);
  const confirmedOf = (choices: Readonly<Record<string, 'run' | 'exclude'>> = {}) => {
    const approval: PlanApprovalV2 = {
      ...approvalOf(world.scaffold, {
        mode: 'team',
        decisions: decisions(world.scaffold, choices),
      }),
      schemaVersion: 2,
      approver: { role: 'architect', profile: 'toy-architect' },
      subject: {
        base: world.scaffold.binding.base,
        head: world.head,
        tree: world.scaffold.binding.tree,
      },
    };
    return { approval, scaffold: world.scaffold, basePlan: world.plan };
  };
  const server = (
    options: {
      base?: string;
      tree?: string;
      groups?: readonly AdapterGroup[];
      configuration?: string;
      profile?: string;
      head?: string;
    } = {},
  ) => {
    const plan = basePlan({
      base: options.base ?? world.plan.base,
      configuration: {
        digest: options.configuration ?? world.plan.configuration,
        unknownPolicy: world.plan.unknownPolicy,
      },
      adapter: world.plan.adapter,
      changed: world.plan.changed,
      unknown: world.plan.unknown,
      groups: options.groups ?? toyGroups(),
    });
    const binding = planBinding({
      head: 'a'.repeat(40),
      tree: options.tree ?? world.scaffold.binding.tree,
      base: options.base ?? world.scaffold.binding.base,
      contract: world.contract,
      profile: options.profile ?? world.scaffold.binding.profile,
      basePlan: plan,
    });
    return { binding, basePlan: plan, head: options.head ?? world.head };
  };
  return { world, confirmedOf, server };
}

const stepsOfGroups = (plan: import('@temrax/schema/verify').BasePlan, groups: readonly string[]) =>
  [
    ...new Set(
      plan.groups.filter((group) => groups.includes(group.group)).flatMap((group) => group.steps),
    ),
  ].sort();

test('plan: the confirmed base and tree run the confirmed groups; another selection or head is stale before V', async (t) => {
  const { world, confirmedOf, server } = await planWorld(t);
  const same = server();
  const excluded = planServerRun(confirmedOf({ 'toy-beta': 'exclude' }), same);
  assert.deepEqual(excluded, {
    outcome: 'run',
    path: 'correspondence',
    groups: ['toy-alpha', 'toy-build'],
    obligations: stepsOfGroups(same.basePlan, ['toy-alpha', 'toy-build']),
  });
  // The same base and tree with another base plan (a group more): the scaffolds cannot correspond.
  const more = server({
    groups: [...toyGroups(), { group: 'toy-gamma', steps: [testStep('toy/test/gamma.test.ts')] }],
  });
  assert.deepEqual(planServerRun(confirmedOf(), more), {
    outcome: 'confirmation_stale',
    reason: 'selection_changed',
  });
  // Another pull request head on the same base and tree is not the confirmed one.
  assert.deepEqual(planServerRun(confirmedOf(), server({ head: world.base })), {
    outcome: 'confirmation_stale',
    reason: 'head_changed',
  });
  // The server binds its own environment profile (variant C): the selection still corresponds.
  assert.deepEqual(
    planServerRun(confirmedOf({ 'toy-beta': 'exclude' }), server({ profile: 'f'.repeat(64) })),
    excluded,
  );
});

test('plan: a moved base transfers and runs every group; an excluded group or a moved rule does not', async (t) => {
  const { world, confirmedOf, server } = await planWorld(t);
  const moved = server({ base: world.ancestor, tree: 'e'.repeat(40) });
  const transfer = planServerRun(confirmedOf(), moved);
  assert.deepEqual(transfer, {
    outcome: 'run',
    path: 'transfer',
    groups: ['toy-alpha', 'toy-beta', 'toy-build'],
    obligations: stepsOfGroups(moved.basePlan, ['toy-alpha', 'toy-beta', 'toy-build']),
  });
  assert.deepEqual(planServerRun(confirmedOf({ 'toy-beta': 'exclude' }), moved), {
    outcome: 'confirmation_stale',
    reason: 'group_excluded',
  });
  // Another environment profile is no condition of the transfer (variant C).
  assert.deepEqual(
    planServerRun(
      confirmedOf(),
      server({ base: world.ancestor, tree: 'e'.repeat(40), profile: 'f'.repeat(64) }),
    ),
    transfer,
  );
  assert.deepEqual(
    planServerRun(
      confirmedOf(),
      server({ base: world.ancestor, tree: 'e'.repeat(40), configuration: 'f'.repeat(64) }),
    ),
    { outcome: 'configuration_changed' },
  );
});
