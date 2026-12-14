// Claim 2: a stale or unbound plan starts nothing; fixed obligations, risk classes and unknown
// mappings cannot be deselected. Each refusal has its permitted twin; the correctly bound and
// approved plan starts.
import assert from 'node:assert/strict';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import test from 'node:test';
import { approvalOf, decisions, toyWorld } from './support/approved.ts';
import {
  admitPlan,
  basePlan,
  recordDigest,
  planBinding,
  planScaffold,
  type Admission,
} from '../src/index.ts';
import {
  temporaryFolder,
  toyContract,
  toyGroups,
  toyInventory,
  toyProfile,
  toyReview,
} from './support/world.ts';

function assertRefused(admission: Admission, reason: string, detail?: Record<string, unknown>) {
  assert.equal(admission.outcome, 'refused', JSON.stringify(admission));
  assert.equal((admission as { reason: string }).reason, reason);
  if (detail)
    for (const [key, value] of Object.entries(detail))
      assert.deepEqual((admission as unknown as Record<string, unknown>)[key], value);
}
function admittedSteps(admission: Admission): number {
  assert.equal(admission.outcome, 'admitted', JSON.stringify(admission));
  return admission.outcome === 'admitted' ? admission.steps.length : -1;
}

test('the correctly bound and approved plan starts with every group it runs', async (t) => {
  const world = await toyWorld(t);
  const admission = await admitPlan(world.admission());
  assert.equal(admittedSteps(admission), 3);
  assert.equal(admission.outcome === 'admitted' && admission.binding.head, world.head);
});

test('the queue binds every single-user step to this scaffold and refuses another digest', async (t) => {
  const world = await toyWorld(t);
  const approval = recordDigest(world.scaffold);
  const input = { ...world.admission({ approval }), fullSelection: true as const };
  assert.equal(admittedSteps(await admitPlan(input)), 3);
  assertRefused(await admitPlan({ ...input, approval: 'f'.repeat(64) }), 'unbound_plan');
  await assert.rejects(admitPlan(world.admission({ approval })), { code: 'forged_record' });
});

test('a candidate changed after approval is stale; re-approved, it starts', async (t) => {
  const world = await toyWorld(t);
  world.toy.commit({ 'toy/src/beta.ts': 'export const beta = 5;\n' }, 'Toy later');
  const { plan, inventory } = await world.planNow();
  assertRefused(await admitPlan(world.admission({ basePlan: plan, inventory })), 'stale_plan', {
    fields: ['head', 'tree', 'basePlan', 'scaffold'],
  });
  // Only the head moved (same tree, same plan): still stale.
  const amend = await toyWorld(t);
  amend.toy.run('-c', 'commit.gpgsign=false', 'commit', '--quiet', '--amend', '-m', 'Toy reworded');
  assertRefused(await admitPlan(amend.admission()), 'stale_plan', { fields: ['head', 'scaffold'] });
  // The twin: the moved candidate with its own approval starts.
  const head = amend.toy.run('rev-parse', 'HEAD');
  const binding = planBinding({
    head,
    tree: amend.toy.run('rev-parse', 'HEAD^{tree}'),
    base: amend.base,
    contract: amend.contract,
    profile: toyProfile,
    basePlan: amend.plan,
  });
  const scaffold = planScaffold({ binding, basePlan: amend.plan, inventory: amend.inventory });
  const digest = await amend.approve({}, scaffold);
  assert.equal(admittedSteps(await admitPlan(amend.admission({ approval: digest }))), 3);
});

test('a changed base, profile, contract or package is stale; the approved values start', async (t) => {
  const world = await toyWorld(t);
  const atAncestor = await world.planNow({ base: world.ancestor });
  assertRefused(
    await admitPlan(
      world.admission({
        base: world.ancestor,
        basePlan: atAncestor.plan,
        inventory: atAncestor.inventory,
      }),
    ),
    'stale_plan',
    { fields: ['base', 'basePlan', 'scaffold'] },
  );
  assertRefused(await admitPlan(world.admission({ profile: 'f'.repeat(64) })), 'stale_plan', {
    fields: ['profile', 'scaffold'],
  });
  assertRefused(
    await admitPlan(world.admission({ contract: toyContract({ scope: ['toy/'] }) })),
    'stale_plan',
    { fields: ['contract', 'scaffold'] },
  );
  assertRefused(
    await admitPlan(world.admission({ contract: toyContract({ package: 'TOY-2' }) })),
    'stale_plan',
    { fields: ['package', 'contract', 'scaffold'] },
  );
  assert.equal(admittedSteps(await admitPlan(world.admission())), 3);
});

test('a changed base plan or case inventory is stale', async (t) => {
  const world = await toyWorld(t);
  const other = await world.planNow({ adapterVersion: 2 });
  assertRefused(
    await admitPlan(world.admission({ basePlan: other.plan, inventory: other.inventory })),
    'stale_plan',
    { fields: ['basePlan', 'scaffold'] },
  );
  const grown = toyInventory(
    world.plan.groups.map((group) => group.group),
    4,
  );
  assertRefused(await admitPlan(world.admission({ inventory: grown })), 'stale_plan', {
    fields: ['scaffold'],
  });
});

test('an unbound plan starts nothing: no approval, an approval the store does not hold', async (t) => {
  const world = await toyWorld(t);
  assertRefused(await admitPlan(world.admission({ approval: null })), 'unbound_plan');
  assertRefused(await admitPlan(world.admission({ approval: '0'.repeat(64) })), 'unbound_plan');
  assertRefused(await admitPlan(world.admission({ approval: 'not-a-digest' })), 'unbound_plan');
  // A base the repository does not have binds nothing.
  assertRefused(await admitPlan(world.admission({ base: '1'.repeat(40) })), 'unbound_plan');
});

test('a dirty working tree or a base that is no ancestor starts nothing', async (t) => {
  const world = await toyWorld(t);
  writeFileSync(join(world.toy.repository, 'untracked.txt'), 'x');
  assertRefused(await admitPlan(world.admission()), 'dirty_tree');
  world.toy.run('clean', '-f', '--quiet');
  writeFileSync(join(world.toy.repository, 'toy/src/beta.ts'), 'changed');
  assertRefused(await admitPlan(world.admission()), 'dirty_tree');
  world.toy.run('checkout', '--quiet', '--', '.');
  assert.equal(admittedSteps(await admitPlan(world.admission())), 3);
  // A sibling of the candidate as base.
  const branch = world.toy.run('rev-parse', '--abbrev-ref', 'HEAD');
  world.toy.run('checkout', '--quiet', '-b', 'sibling', world.ancestor);
  const sibling = world.toy.commit({ 'side.txt': 'side\n' }, 'Toy sibling');
  world.toy.run('checkout', '--quiet', branch);
  const atSibling = await world.planNow({ base: sibling });
  assertRefused(
    await admitPlan(
      world.admission({ base: sibling, basePlan: atSibling.plan, inventory: atSibling.inventory }),
    ),
    'base_not_ancestor',
  );
});

test('a fixed obligation cannot be deselected; the twin that runs it starts', async (t) => {
  const world = await toyWorld(t);
  const deselected = await world.approve({
    decisions: decisions(world.scaffold, { 'toy-build': 'exclude' }),
  });
  assertRefused(
    await admitPlan(world.admission({ approval: deselected })),
    'deselected_mandatory',
    {
      groups: [{ group: 'toy-build', mandatory: 'fixed' }],
    },
  );
  const twin = await world.approve();
  assert.equal(admittedSteps(await admitPlan(world.admission({ approval: twin }))), 3);
});

test('a single-user selection keeps every group, even without a risk tag', async (t) => {
  const world = await toyWorld(t);
  const deselected = await world.approve({
    decisions: decisions(world.scaffold, { 'toy-alpha': 'exclude' }),
  });
  assertRefused(
    await admitPlan(world.admission({ approval: deselected })),
    'deselected_mandatory',
    {
      groups: [{ group: 'toy-alpha', mandatory: 'risk' }],
    },
  );
  const noRisk = await toyWorld(t, { contract: toyContract({ risks: [] }) });
  const twin = await noRisk.approve({
    decisions: decisions(noRisk.scaffold, { 'toy-alpha': 'exclude' }),
  });
  assertRefused(await admitPlan(noRisk.admission({ approval: twin })), 'unsupported_mode');
});

test('an unknown mapping keeps every group mandatory (broad); the full run starts', async (t) => {
  const world = await toyWorld(t, { unknown: ['docs/toy.md'] });
  assert.equal(world.plan.selection, 'unknown');
  const deselected = await world.approve({
    decisions: decisions(world.scaffold, { 'toy-beta': 'exclude' }),
  });
  assertRefused(
    await admitPlan(world.admission({ approval: deselected })),
    'deselected_mandatory',
    {
      groups: [{ group: 'toy-beta', mandatory: 'unknown' }],
    },
  );
  assert.equal(admittedSteps(await admitPlan(world.admission())), 3);
});

test('under the block policy an unknown mapping starts nothing, even fully approved', async (t) => {
  const world = await toyWorld(t, { unknownPolicy: 'block', unknown: ['docs/toy.md'] });
  assert.equal(world.plan.unknownPolicy, 'block');
  assertRefused(await admitPlan(world.admission()), 'selection_unknown');
  const mapped = await toyWorld(t, { unknownPolicy: 'block' });
  assert.equal(admittedSteps(await admitPlan(mapped.admission())), 3);
});

test('every group needs exactly one decision of the architect in single-user mode', async (t) => {
  const world = await toyWorld(t);
  const all = decisions(world.scaffold);
  const missing = await world.approve({ decisions: all.slice(1) });
  assertRefused(await admitPlan(world.admission({ approval: missing })), 'missing_decision', {
    groups: [all[0]!.group],
  });
  const foreign = await world.approve({
    decisions: [
      ...all,
      {
        group: 'toy-other',
        decision: 'run',
        reason: 'affected',
        evidence: [{ path: 'docs/toy.md', line: 3 }],
      },
    ],
  });
  assertRefused(await admitPlan(world.admission({ approval: foreign })), 'unknown_group', {
    groups: ['toy-other'],
  });
  const owner = await world.approve({ approver: { role: 'owner', profile: null } });
  assertRefused(await admitPlan(world.admission({ approval: owner })), 'approver_not_architect');
  const team = await world.approve({ mode: 'team' });
  assertRefused(await admitPlan(world.admission({ approval: team })), 'unsupported_mode');
});

test('evidence must name an existing, non-blank line of a versioned file at the head', async (t) => {
  const world = await toyWorld(t);
  world.toy.commit({ '.env.example': 'TOY=1\n' }, 'Toy environment example');
  const head = world.toy.run('rev-parse', 'HEAD');
  const binding = planBinding({
    head,
    tree: world.toy.run('rev-parse', 'HEAD^{tree}'),
    base: world.base,
    contract: world.contract,
    profile: toyProfile,
    basePlan: (await world.planNow()).plan,
  });
  const now = await world.planNow();
  const scaffold = planScaffold({ binding, basePlan: now.plan, inventory: now.inventory });
  const withEvidence = async (path: string, line: number) => {
    const approval = approvalOf(scaffold, {
      decisions: decisions(scaffold).map((decision) => ({
        ...decision,
        evidence: [{ path, line }],
      })),
    });
    return admitPlan(
      world.admission({
        approval: await world.approve(approval, scaffold, now.plan),
        basePlan: now.plan,
        inventory: now.inventory,
      }),
    );
  };
  for (const [path, line] of [
    ['docs/toy.md', 2], // blank
    ['docs/toy.md', 99], // beyond the file
    ['docs', 1], // a folder
    ['docs/missing.md', 1], // not versioned
    ['.env.example', 1], // an environment file is never read
  ] as const)
    assertRefused(await withEvidence(path, line), 'invalid_evidence', {
      evidence: [{ path, line }],
    });
  assert.equal(admittedSteps(await withEvidence('docs/toy.md', 4)), 3);
});

test('the plan must describe exactly this change; a mixed change or an incomplete layout starts nothing', async (t) => {
  const world = await toyWorld(t, { configuration: toyReview });
  const narrowed = basePlan({
    base: world.base,
    configuration: { digest: world.plan.configuration, unknownPolicy: world.plan.unknownPolicy },
    adapter: world.plan.adapter,
    changed: ['toy/src/alpha.ts'],
    unknown: [],
    groups: toyGroups(),
  });
  const inventory = toyInventory(narrowed.groups.map((group) => group.group));
  assertRefused(await admitPlan(world.admission({ basePlan: narrowed, inventory })), 'stale_plan', {
    fields: ['changed'],
  });
  assertRefused(
    await admitPlan(world.admission({ layout: [{ path: 'docs/toy.md', class: null }] })),
    'layout_incomplete',
  );
  world.toy.commit({ 'AGENTS.md': '# Toy rules\n' }, 'Toy rule beside product code');
  const mixed = await world.planNow();
  assertRefused(
    await admitPlan(world.admission({ basePlan: mixed.plan, inventory: mixed.inventory })),
    'mixed_change',
    { rules: ['AGENTS.md'], product: ['toy/src/alpha.ts'] },
  );
});

test('a file-system monitor named in the repository configuration never runs', async (t) => {
  const world = await toyWorld(t);
  const outside = temporaryFolder(t, 'monitor');
  const marker = join(outside, 'marker');
  const monitor = join(outside, 'monitor.sh');
  // The shell Git runs the monitor with reads forward slashes on every platform.
  const forward = (path: string) => path.split(sep).join('/');
  writeFileSync(monitor, `#!/bin/sh\necho ran > "${forward(marker)}"\necho 2\n`, { mode: 0o755 });
  world.toy.run('config', 'core.fsmonitor', forward(monitor));
  // Positive control: Git itself, as configured, runs the monitor.
  world.toy.run('status', '--porcelain');
  assert.equal(existsSync(marker), true);
  rmSync(marker);
  assert.equal(admittedSteps(await admitPlan(world.admission())), 3);
  assert.equal(existsSync(marker), false);
});
