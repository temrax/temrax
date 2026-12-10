// The server's reading of a stage-1b confirmation (REQ-VERIFY-020 decision D-7, REQ-VERIFY-024
// correspondence rule): `correspondence` for the same base and tree, `transferConfirmation` for a
// moved base. Every case of the design note's sections 5 and 6 with its twin; the reformed tree is
// a real merge of a moved base in a toy repository. Every name and value is invented.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { BasePlan, GroupDecision, PlanApprovalV2, PlanScaffold } from '@temrax/schema/verify';
import {
  basePlan,
  correspondence,
  planBinding,
  planScaffold,
  transferConfirmation,
  VerifyRefusal,
  type AdapterGroup,
  type Confirmed,
  type ServerPlan,
} from '../src/index.ts';
import { approvalOf, decisions, toyWorld, type ToyWorld } from './support/approved.ts';
import {
  buildStep,
  testStep,
  toyContract,
  toyGroups,
  toyInventory,
  toyProfile,
} from './support/world.ts';

/** The confirmation of the toy world's scaffold: a version-2 approval naming its subject. */
function confirmationOf(
  world: ToyWorld,
  scaffold: PlanScaffold = world.scaffold,
  plan: BasePlan = world.plan,
  chosen: readonly GroupDecision[] = decisions(scaffold),
): Confirmed {
  const v1 = approvalOf(scaffold, { mode: 'team', decisions: chosen });
  const approval: PlanApprovalV2 = {
    ...v1,
    schemaVersion: 2,
    approver: { role: 'architect', profile: 'toy-architect' },
    subject: { base: scaffold.binding.base, head: world.head, tree: scaffold.binding.tree },
  };
  return { approval, scaffold, basePlan: plan };
}

interface ServerOptions {
  readonly base?: string;
  readonly head?: string;
  readonly tree?: string;
  readonly groups?: readonly AdapterGroup[];
  readonly configuration?: string;
  readonly adapterVersion?: number;
  readonly contractPackage?: string;
  readonly profile?: string;
  readonly cases?: number;
}

/** A server plan in the toy world's form, with the parts `options` change. */
function serverPlan(world: ToyWorld, options: ServerOptions = {}): ServerPlan {
  const groups = options.groups ?? toyGroups();
  const plan = basePlan({
    base: options.base ?? world.plan.base,
    configuration: {
      digest: options.configuration ?? world.plan.configuration,
      unknownPolicy: world.plan.unknownPolicy,
    },
    adapter: { name: 'toy-stack', version: options.adapterVersion ?? 1 },
    changed: world.plan.changed,
    unknown: world.plan.unknown,
    groups,
  });
  const binding = planBinding({
    head: options.head ?? world.scaffold.binding.head,
    tree: options.tree ?? world.scaffold.binding.tree,
    base: options.base ?? world.scaffold.binding.base,
    contract:
      options.contractPackage === undefined
        ? world.contract
        : toyContract({ package: options.contractPackage }),
    profile: options.profile ?? toyProfile,
    basePlan: plan,
  });
  const inventory = toyInventory(
    plan.groups.map((group) => group.group),
    options.cases ?? 3,
  );
  return { scaffold: planScaffold({ binding, basePlan: plan, inventory }), basePlan: plan };
}

const groupCommit = 'a'.repeat(40);

// ---- §6, the correspondence rule ----------------------------------------------------------------

test('correspondence: the same base, tree and head correspond when only the merge commit differs', async (t) => {
  const world = await toyWorld(t);
  const confirmed = confirmationOf(world);
  // The server's scaffold for the group commit: the same plan, another merge commit.
  assert.deepEqual(
    correspondence(confirmed, serverPlan(world, { head: groupCommit }), world.head),
    { outcome: 'corresponds' },
  );
  // Each twin changes one thing.
  assert.deepEqual(
    correspondence(
      confirmed,
      serverPlan(world, { head: groupCommit, base: world.ancestor }),
      world.head,
    ),
    { outcome: 'differs', field: 'base' },
  );
  assert.deepEqual(
    correspondence(
      confirmed,
      serverPlan(world, { head: groupCommit, tree: 'b'.repeat(40) }),
      world.head,
    ),
    { outcome: 'differs', field: 'tree' },
  );
  assert.deepEqual(
    correspondence(confirmed, serverPlan(world, { head: groupCommit }), world.base),
    { outcome: 'differs', field: 'head' },
  );
  for (const options of [
    { contractPackage: 'TOY-2' },
    { groups: toyGroups().slice(0, 2) },
    { adapterVersion: 2 },
  ] satisfies ServerOptions[])
    assert.deepEqual(
      correspondence(confirmed, serverPlan(world, { head: groupCommit, ...options }), world.head),
      { outcome: 'differs', field: 'selection' },
      JSON.stringify(options),
    );
  // The confirmation binds the selection, the server its own environment (variant C): another
  // case inventory or another environment profile still corresponds.
  for (const options of [
    { cases: 4 },
    { profile: 'f'.repeat(64) },
    { cases: 4, profile: 'f'.repeat(64) },
  ] satisfies ServerOptions[])
    assert.deepEqual(
      correspondence(confirmed, serverPlan(world, { head: groupCommit, ...options }), world.head),
      { outcome: 'corresponds' },
      JSON.stringify(options),
    );
});

// ---- §5, the D-7 transfer test ------------------------------------------------------------------

test('transfer: the reformed tree of a moved base transfers when the moved base only edits code inside a group', async (t) => {
  const world = await toyWorld(t);
  const confirmed = confirmationOf(world);
  // The base moves by an edit inside a group; the queue merges the head onto it.
  world.toy.run('checkout', '--quiet', '--detach', world.base);
  const moved = world.toy.commit({ 'toy/src/beta.ts': 'export const beta = 5;\n' }, 'Base moves');
  const tree = world.toy.run('merge-tree', '--write-tree', moved, world.head).split('\n')[0]!;
  assert.notEqual(tree, world.scaffold.binding.tree, 'another tree');
  const group = world.toy.run('commit-tree', tree, '-p', moved, '-p', world.head, '-m', 'Group');
  const server = serverPlan(world, { base: moved, tree, head: group });
  assert.deepEqual(transferConfirmation(confirmed, server), { outcome: 'transfers' });
  // Its twin: the same moved base, but the confirmation excluded a group.
  const excluded = confirmationOf(
    world,
    world.scaffold,
    world.plan,
    decisions(world.scaffold, { 'toy-beta': 'exclude' }),
  );
  assert.deepEqual(transferConfirmation(excluded, server), {
    outcome: 'confirmation_stale',
    condition: 'group_excluded',
  });
});

test('transfer: a moved base that adds a test file to a member, or renames a test, changes the members', async (t) => {
  const world = await toyWorld(t);
  const confirmed = confirmationOf(world);
  world.toy.run('checkout', '--quiet', '--detach', world.base);
  const moved = world.toy.commit(
    { 'toy/test/gamma.test.ts': 'export const gamma = 1;\n' },
    'Base adds a test',
  );
  const tree = world.toy.run('merge-tree', '--write-tree', moved, world.head).split('\n')[0]!;
  const added: AdapterGroup[] = [
    toyGroups()[0]!,
    toyGroups()[1]!,
    {
      group: 'toy-beta',
      steps: [
        testStep('toy/test/beta.test.ts', {
          members: ['toy/test/beta.test.ts', 'toy/test/gamma.test.ts'],
        }),
      ],
    },
  ];
  assert.deepEqual(
    transferConfirmation(confirmed, serverPlan(world, { base: moved, tree, groups: added })),
    { outcome: 'confirmation_stale', condition: 'members_changed' },
  );
  const renamed: AdapterGroup[] = [
    toyGroups()[0]!,
    { group: 'toy-alpha', steps: [testStep('toy/test/alpha.spec.ts', { risks: ['toy-risk'] })] },
    toyGroups()[2]!,
  ];
  assert.deepEqual(
    transferConfirmation(confirmed, serverPlan(world, { base: moved, tree, groups: renamed })),
    { outcome: 'confirmation_stale', condition: 'members_changed' },
  );
  // The twin: the same moved base with the adapter's groups unchanged transfers.
  assert.deepEqual(transferConfirmation(confirmed, serverPlan(world, { base: moved, tree })), {
    outcome: 'transfers',
  });
});

test('transfer: a removed or added group, and a changed fixed obligation, do not transfer', async (t) => {
  const world = await toyWorld(t);
  const confirmed = confirmationOf(world);
  assert.deepEqual(
    transferConfirmation(confirmed, serverPlan(world, { groups: toyGroups().slice(0, 2) })),
    { outcome: 'confirmation_stale', condition: 'groups_changed' },
  );
  assert.deepEqual(
    transferConfirmation(
      confirmed,
      serverPlan(world, {
        groups: [
          ...toyGroups(),
          { group: 'toy-gamma', steps: [testStep('toy/test/gamma.test.ts')] },
        ],
      }),
    ),
    { outcome: 'confirmation_stale', condition: 'groups_changed' },
  );
  // The fixed build step changes its command, so its identity: another fixed obligation.
  const rebuilt: AdapterGroup[] = [
    {
      group: 'toy-build',
      steps: [
        buildStep({
          command: { tool: 'toy-compiler', args: ['--project', 'toy', '--strict'], cwd: 'toy' },
        }),
      ],
    },
    toyGroups()[1]!,
    toyGroups()[2]!,
  ];
  assert.deepEqual(transferConfirmation(confirmed, serverPlan(world, { groups: rebuilt })), {
    outcome: 'confirmation_stale',
    condition: 'fixed_changed',
  });
  // The twin: the same groups transfer.
  assert.deepEqual(transferConfirmation(confirmed, serverPlan(world)), { outcome: 'transfers' });
});

test('transfer: another contract does not transfer; another profile or inventory transfers', async (t) => {
  const world = await toyWorld(t);
  const confirmed = confirmationOf(world);
  assert.deepEqual(
    transferConfirmation(confirmed, serverPlan(world, { contractPackage: 'TOY-2' })),
    {
      outcome: 'confirmation_stale',
      condition: 'contract_changed',
    },
  );
  // The server binds its own environment profile (variant C): no condition of the transfer.
  assert.deepEqual(
    transferConfirmation(confirmed, serverPlan(world, { profile: 'f'.repeat(64) })),
    { outcome: 'transfers' },
  );
  assert.deepEqual(transferConfirmation(confirmed, serverPlan(world, { cases: 4 })), {
    outcome: 'transfers',
  });
});

test('transfer: a moved selection rule or stack adapter is configuration_changed, before any other condition', async (t) => {
  const world = await toyWorld(t);
  const confirmed = confirmationOf(world);
  assert.deepEqual(
    transferConfirmation(confirmed, serverPlan(world, { configuration: 'e'.repeat(64) })),
    { outcome: 'configuration_changed' },
  );
  assert.deepEqual(transferConfirmation(confirmed, serverPlan(world, { adapterVersion: 2 })), {
    outcome: 'configuration_changed',
  });
  // Also when another condition fails too.
  assert.deepEqual(
    transferConfirmation(
      confirmed,
      serverPlan(world, { adapterVersion: 2, profile: 'f'.repeat(64) }),
    ),
    { outcome: 'configuration_changed' },
  );
});

test('transfer and correspondence: records that do not belong together are refused', async (t) => {
  const world = await toyWorld(t);
  const confirmed = confirmationOf(world);
  const server = serverPlan(world, { head: groupCommit });
  const other = serverPlan(world, { cases: 4 });
  for (const broken of [
    { ...confirmed, scaffold: other.scaffold },
    { ...confirmed, basePlan: serverPlan(world, { adapterVersion: 2 }).basePlan },
  ]) {
    assert.throws(
      () => transferConfirmation(broken, server),
      (error: unknown) => error instanceof VerifyRefusal && error.code === 'invalid_plan',
    );
    assert.throws(
      () => correspondence(broken, server, world.head),
      (error: unknown) => error instanceof VerifyRefusal && error.code === 'invalid_plan',
    );
  }
  const mismatched = { ...server, basePlan: serverPlan(world, { adapterVersion: 2 }).basePlan };
  assert.throws(
    () => transferConfirmation(confirmed, mismatched),
    (error: unknown) => error instanceof VerifyRefusal && error.code === 'invalid_plan',
  );
  // The twin: the records as they belong together.
  assert.deepEqual(transferConfirmation(confirmed, server), { outcome: 'transfers' });
});
