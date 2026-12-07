/*
 * Counter-test for claims 2 and 11 and the claim-8 boundaries of the plan and the approval store.
 *
 * Every expectation in this file is written by hand from the requirements, the record contracts and
 * the package README; nothing is derived from the package's sources or its other tests. Names are
 * invented (`toy-…`, `TOY-…`); all repositories live in a temporary folder this file creates and
 * removes. Team-mode cases, the uncovered deviation and the green-run recheck belong to later
 * packages and are not covered here.
 *
 * This file holds the claim 2 scenarios up to the decisions, approver and mode; the evidence lines,
 * the approval store, the base plan and the claim 11 scenarios are in claims-2-11-oracle-2.test.ts.
 * The helpers and the Git world are in support/claims-2-11-oracle.ts.
 */
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { PlanBinding } from '@temrax/schema/verify';
import { bindingDifferences, mandatoryGroups } from '../src/index.ts';
import {
  sha256,
  digestOf,
  ALL_GROUPS,
  CONTRACT,
  PROFILE_2,
  INV_2,
  APPROVAL_REF,
  CONFIG_BLOCK,
  P_ALPHA,
  P_REMOVED,
  P_UNMAPPED,
  P_README,
  CAND,
  UNBORN,
  W,
  git,
  writeFiles,
  treeOf,
  expectedPlan,
  type Situation,
  sit,
  bindingOf,
  run,
  exclude,
  RUN_ALL,
  approvalOf,
  storeAt,
  put,
  admit,
  assertAdmitted,
  sortGroups,
  assertRefused,
  setUpWorld,
  tearDownWorld,
} from './support/claims-2-11-oracle.ts';

before(setUpWorld);
after(tearDownWorld);

// =============================================================================================
// Claim 2: the correctly bound and approved plan starts
// =============================================================================================

describe('claim 2: the bound and approved plan starts', () => {
  test('twin: approved at head, base, contract, profile, base plan and inventory -> admitted', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s));
    assertAdmitted(await admit(s, digest), s, digest, ALL_GROUPS);
  });
});

// =============================================================================================
// Claim 2: a stale plan starts nothing (REQ-VERIFY-004)
// =============================================================================================

interface StaleCase {
  readonly name: string;
  readonly now: () => Situation;
  readonly fields: readonly string[];
}
const STALE_CASES: readonly StaleCase[] = [
  {
    name: 'new head with the same tree',
    now: () => sit({ head: W.H2 }),
    fields: ['head', 'scaffold'],
  },
  {
    name: 'new head with a new tree',
    now: () => sit({ head: W.H3 }),
    fields: ['head', 'tree', 'scaffold'],
  },
  {
    name: 'other expected base',
    now: () =>
      sit({
        base: W.B1,
        plan: expectedPlan({ base: W.B1, changed: [P_README, P_ALPHA, P_REMOVED] }),
      }),
    fields: ['base', 'basePlan', 'scaffold'],
  },
  {
    name: 'other package',
    now: () => sit({ contract: { ...CONTRACT, package: 'TOY-2' } }),
    fields: ['package', 'contract', 'scaffold'],
  },
  {
    name: 'other contract scope',
    now: () => sit({ contract: { ...CONTRACT, scope: ['docs/', 'toy/'] } }),
    fields: ['contract', 'scaffold'],
  },
  {
    name: 'other environment profile',
    now: () => sit({ profile: PROFILE_2 }),
    fields: ['profile', 'scaffold'],
  },
  {
    name: 'other base plan',
    now: () => sit({ plan: expectedPlan({ adapterVersion: 2 }) }),
    fields: ['basePlan', 'scaffold'],
  },
  { name: 'other case inventory', now: () => sit({ inventory: INV_2 }), fields: ['scaffold'] },
  {
    name: 'new tree and other profile together',
    now: () => sit({ head: W.H3, profile: PROFILE_2 }),
    fields: ['head', 'tree', 'profile', 'scaffold'],
  },
];

describe('claim 2: a stale plan starts nothing', () => {
  for (const c of STALE_CASES) {
    test(`refusal: ${c.name} after approval -> stale_plan ${c.fields.join(',')}`, async () => {
      const approved = sit();
      const digest = await put(approved, approvalOf(approved));
      assertRefused(await admit(c.now(), digest), 'stale_plan', { fields: c.fields });
    });
    test(`twin: ${c.name}, approved as it is now -> admitted`, async () => {
      const now = c.now();
      const digest = await put(now, approvalOf(now));
      assertAdmitted(await admit(now, digest), now, digest, ALL_GROUPS);
    });
  }

  test('pure: bindingDifferences lists the fields in the README order', () => {
    const a = bindingOf(sit());
    const b: PlanBinding = {
      head: W.H3,
      tree: treeOf(W.H3),
      base: W.B1,
      package: 'TOY-2',
      contract: sha256('toy-other-contract'),
      profile: PROFILE_2,
      basePlan: sha256('toy-other-plan'),
    };
    assert.deepEqual(bindingDifferences(a, b), [
      'head',
      'tree',
      'base',
      'package',
      'contract',
      'profile',
      'basePlan',
    ]);
    assert.deepEqual(bindingDifferences(a, { ...a, profile: PROFILE_2, head: W.H2 }), [
      'head',
      'profile',
    ]);
    assert.deepEqual(bindingDifferences(a, { ...a }), []);
  });
});

// =============================================================================================
// Claim 2: an unbound plan starts nothing
// =============================================================================================

describe('claim 2: an unbound plan starts nothing', () => {
  test('refusal: no approval named -> unbound_plan', async () => {
    assertRefused(await admit(sit(), null), 'unbound_plan');
  });

  test('refusal: an approval the store does not hold -> unbound_plan', async () => {
    const s = sit();
    const never = approvalOf(s, RUN_ALL, { approvedAt: '2026-12-04T11:00:00Z' });
    assertRefused(await admit(s, digestOf(never)), 'unbound_plan');
  });

  test('refusal: an approval held only under another ref, read through the base ref -> unbound_plan', async () => {
    const s = sit();
    const other = approvalOf(s, RUN_ALL, { approvedAt: '2026-12-04T10:00:00Z' });
    const digest = await put(s, other, storeAt('refs/toy/other-approvals'));
    assertRefused(await admit(s, digest), 'unbound_plan');
  });

  test('refusal: the store handed in names another ref than the base -> untrusted_configuration', async () => {
    const s = sit();
    const other = approvalOf(s, RUN_ALL, { approvedAt: '2026-12-04T10:00:00Z' });
    const digest = await put(s, other, storeAt('refs/toy/other-approvals'));
    assertRefused(
      await admit(s, digest, { store: storeAt('refs/toy/other-approvals') }),
      'untrusted_configuration',
    );
  });

  test('twin: the same approval also stored under the base ref -> admitted', async () => {
    const s = sit();
    const other = approvalOf(s, RUN_ALL, { approvedAt: '2026-12-04T10:00:00Z' });
    const digest = await put(s, other);
    assertAdmitted(await admit(s, digest), s, digest, ALL_GROUPS);
  });

  test('refusal: the head does not resolve -> unbound_plan', async () => {
    const base = git(UNBORN, ['rev-list', '--all', '-n', '1']);
    const s = sit({ base, plan: expectedPlan({ base, changed: [] }) });
    const outcome = await admit(s, null, {
      repository: UNBORN,
      store: storeAt(APPROVAL_REF, UNBORN),
      skipCheckout: true,
    });
    assertRefused(outcome, 'unbound_plan');
  });

  test('refusal: the base is no object of the repository -> unbound_plan', async () => {
    const approved = sit();
    const digest = await put(approved, approvalOf(approved));
    const base = '0123456789abcdef0123456789abcdef01234567';
    assertRefused(await admit(sit({ base, plan: expectedPlan({ base }) }), digest), 'unbound_plan');
  });

  test('refusal: the base names a tree, not a commit -> unbound_plan', async () => {
    const approved = sit();
    const digest = await put(approved, approvalOf(approved));
    const base = treeOf(W.B);
    assertRefused(await admit(sit({ base, plan: expectedPlan({ base }) }), digest), 'unbound_plan');
  });

  test('refusal: the base is an abbreviated object ID -> unbound_plan', async () => {
    const approved = sit();
    const digest = await put(approved, approvalOf(approved));
    const base = W.B.slice(0, 12);
    assertRefused(
      await admit(sit({ base, plan: { ...expectedPlan(), base } }), digest),
      'unbound_plan',
    );
  });

  test('refusal: the base in upper case -> unbound_plan', async () => {
    const approved = sit();
    const digest = await put(approved, approvalOf(approved));
    const base = W.B.toUpperCase();
    assertRefused(
      await admit(sit({ base, plan: { ...expectedPlan(), base } }), digest),
      'unbound_plan',
    );
  });
});

// =============================================================================================
// Claim 2: the candidate changes after approval (working tree)
// =============================================================================================

describe('claim 2: a changed working tree starts nothing', () => {
  const approved = (): Promise<string> => {
    const s = sit();
    return put(s, approvalOf(s));
  };

  test('refusal: a modified tracked file -> dirty_tree', async () => {
    const digest = await approved();
    const outcome = await admit(sit(), digest, {
      prepare: () => writeFiles(CAND, { [P_ALPHA]: 'export const toyAlpha = 9;\n' }),
    });
    assertRefused(outcome, 'dirty_tree');
  });

  test('refusal: an untracked file -> dirty_tree', async () => {
    const digest = await approved();
    const outcome = await admit(sit(), digest, {
      prepare: () => writeFiles(CAND, { 'toy/src/toy-new.ts': 'export {};\n' }),
    });
    assertRefused(outcome, 'dirty_tree');
  });

  test('refusal: a staged change with an unchanged working file -> dirty_tree', async () => {
    const digest = await approved();
    const outcome = await admit(sit(), digest, {
      prepare: () => {
        writeFiles(CAND, { [P_ALPHA]: 'export const toyAlpha = 8;\n' });
        git(CAND, ['add', '--', P_ALPHA]);
        writeFiles(CAND, { [P_ALPHA]: 'export const toyAlpha = 1;\n' });
      },
    });
    assertRefused(outcome, 'dirty_tree');
  });

  test('refusal order: a dirty tree without an approval -> dirty_tree before unbound_plan', async () => {
    const outcome = await admit(sit(), null, {
      prepare: () => writeFiles(CAND, { 'toy/src/toy-new.ts': 'export {};\n' }),
    });
    assertRefused(outcome, 'dirty_tree');
  });

  test('twin: the clean working tree -> admitted', async () => {
    const s = sit();
    const digest = await approved();
    assertAdmitted(await admit(s, digest), s, digest, ALL_GROUPS);
  });
});

// =============================================================================================
// Claim 2: ancestry
// =============================================================================================

describe('claim 2: a base that is no ancestor starts nothing', () => {
  test('refusal: base on a side line -> base_not_ancestor', async () => {
    const approved = sit();
    const digest = await put(approved, approvalOf(approved));
    const s = sit({ base: W.S, plan: expectedPlan({ base: W.S, changed: [P_ALPHA, P_REMOVED] }) });
    assertRefused(await admit(s, digest), 'base_not_ancestor');
  });

  test('refusal order: side base with a dirty tree -> dirty_tree', async () => {
    const s = sit({ base: W.S, plan: expectedPlan({ base: W.S }) });
    const outcome = await admit(s, null, {
      prepare: () => writeFiles(CAND, { [P_ALPHA]: 'export const toyAlpha = 7;\n' }),
    });
    assertRefused(outcome, 'dirty_tree');
  });

  test('twin: base B, an ancestor of the head -> admitted', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s));
    assertAdmitted(await admit(s, digest), s, digest, ALL_GROUPS);
  });
});

// =============================================================================================
// Claim 2: unknown mappings (REQ-VERIFY-003, REQ-VERIFY-005)
// =============================================================================================

describe('claim 2: unknown mappings', () => {
  const blockedUnknown = (): Situation =>
    sit({
      head: W.HB,
      base: W.BB,
      plan: expectedPlan({
        base: W.BB,
        configText: CONFIG_BLOCK,
        policy: 'block',
        changed: [P_ALPHA, P_UNMAPPED],
        unknown: [P_UNMAPPED],
      }),
    });
  const blockedComplete = (): Situation =>
    sit({
      head: W.HB2,
      base: W.BB,
      plan: expectedPlan({
        base: W.BB,
        configText: CONFIG_BLOCK,
        policy: 'block',
        changed: [P_ALPHA],
      }),
    });
  const broadUnknown = (): Situation =>
    sit({
      head: W.HU,
      plan: expectedPlan({ changed: [P_ALPHA, P_REMOVED, P_UNMAPPED], unknown: [P_UNMAPPED] }),
    });

  test('refusal: policy block with an unmapped change, fully approved -> selection_unknown', async () => {
    const s = blockedUnknown();
    const digest = await put(s, approvalOf(s));
    assertRefused(await admit(s, digest), 'selection_unknown');
  });

  test('refusal order: policy block with an unmapped change and no approval -> selection_unknown', async () => {
    assertRefused(await admit(blockedUnknown(), null), 'selection_unknown');
  });

  test('twin: policy block without an unmapped change, fully approved -> admitted', async () => {
    const s = blockedComplete();
    const digest = await put(s, approvalOf(s));
    assertAdmitted(await admit(s, digest), s, digest, ALL_GROUPS);
  });

  test('twin: policy broad with an unmapped change, every group run -> admitted', async () => {
    const s = broadUnknown();
    const digest = await put(s, approvalOf(s));
    assertAdmitted(await admit(s, digest), s, digest, ALL_GROUPS);
  });

  test('refusal: policy broad with an unmapped change, plain group excluded -> deselected_mandatory unknown', async () => {
    const s = broadUnknown();
    const digest = await put(
      s,
      approvalOf(s, [run('build'), run('toy-alpha'), exclude('toy-beta')]),
    );
    assertRefused(await admit(s, digest), 'deselected_mandatory', {
      groups: [{ group: 'toy-beta', mandatory: 'unknown' }],
    });
  });

  test('refusal: policy broad with an unmapped change, all groups excluded -> fixed, risk, unknown', async () => {
    const s = broadUnknown();
    const digest = await put(
      s,
      approvalOf(s, [exclude('build'), exclude('toy-alpha'), exclude('toy-beta')]),
    );
    assertRefused(await admit(s, digest), 'deselected_mandatory', {
      groups: [
        { group: 'build', mandatory: 'fixed' },
        { group: 'toy-alpha', mandatory: 'risk' },
        { group: 'toy-beta', mandatory: 'unknown' },
      ],
    });
  });

  test('pure: mandatoryGroups names fixed, risk and unknown groups', () => {
    const listed = (map: ReadonlyMap<string, unknown>): unknown[] =>
      sortGroups([...map].map(([group, mandatory]) => ({ group, mandatory })));
    const complete = mandatoryGroups(expectedPlan(), CONTRACT);
    assert.deepEqual(listed(complete), [
      { group: 'build', mandatory: 'fixed' },
      { group: 'toy-alpha', mandatory: 'risk' },
    ]);
    const unknown = mandatoryGroups(
      expectedPlan({ changed: [P_ALPHA, P_UNMAPPED], unknown: [P_UNMAPPED] }),
      CONTRACT,
    );
    assert.deepEqual(listed(unknown), [
      { group: 'build', mandatory: 'fixed' },
      { group: 'toy-alpha', mandatory: 'risk' },
      { group: 'toy-beta', mandatory: 'unknown' },
    ]);
    const noRisk = mandatoryGroups(expectedPlan(), { ...CONTRACT, risks: [] });
    assert.deepEqual(listed(noRisk), [{ group: 'build', mandatory: 'fixed' }]);
  });
});

// =============================================================================================
// Claim 2: fixed obligations and risk classes cannot be deselected
// =============================================================================================

describe('claim 2: fixed and risk groups cannot be deselected', () => {
  test('refusal: fixed group excluded -> deselected_mandatory fixed', async () => {
    const s = sit();
    const digest = await put(
      s,
      approvalOf(s, [exclude('build'), run('toy-alpha'), run('toy-beta')]),
    );
    assertRefused(await admit(s, digest), 'deselected_mandatory', {
      groups: [{ group: 'build', mandatory: 'fixed' }],
    });
  });

  test('refusal: risk group excluded -> deselected_mandatory risk', async () => {
    const s = sit();
    const digest = await put(
      s,
      approvalOf(s, [run('build'), exclude('toy-alpha'), run('toy-beta')]),
    );
    assertRefused(await admit(s, digest), 'deselected_mandatory', {
      groups: [{ group: 'toy-alpha', mandatory: 'risk' }],
    });
  });

  test('refusal: fixed and risk group excluded -> both listed', async () => {
    const s = sit();
    const digest = await put(
      s,
      approvalOf(s, [exclude('build'), exclude('toy-alpha'), run('toy-beta')]),
    );
    assertRefused(await admit(s, digest), 'deselected_mandatory', {
      groups: [
        { group: 'build', mandatory: 'fixed' },
        { group: 'toy-alpha', mandatory: 'risk' },
      ],
    });
  });

  test('twin: plain group excluded with a complete selection -> admitted without its steps', async () => {
    const s = sit();
    const digest = await put(
      s,
      approvalOf(s, [run('build'), run('toy-alpha'), exclude('toy-beta')]),
    );
    assertAdmitted(await admit(s, digest), s, digest, ['build', 'toy-alpha']);
  });

  test('twin: risk group excluded when the contract names no risk class -> admitted', async () => {
    const s = sit({ contract: { ...CONTRACT, risks: [] } });
    const digest = await put(
      s,
      approvalOf(s, [run('build'), exclude('toy-alpha'), run('toy-beta')]),
    );
    assertAdmitted(await admit(s, digest), s, digest, ['build', 'toy-beta']);
  });
});

// =============================================================================================
// Claim 2: decisions, approver and mode
// =============================================================================================

describe('claim 2: decisions, approver and mode', () => {
  test('refusal: a scaffold group without a decision -> missing_decision', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s, [run('build'), run('toy-alpha')]));
    assertRefused(await admit(s, digest), 'missing_decision', { groups: ['toy-beta'] });
  });

  test('refusal: a decision for a group the scaffold lacks -> unknown_group', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s, [...RUN_ALL, run('toy-ghost')]));
    assertRefused(await admit(s, digest), 'unknown_group', { groups: ['toy-ghost'] });
  });

  test('refusal order: unknown and missing decisions -> unknown_group first', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s, [run('build'), run('toy-alpha'), run('toy-ghost')]));
    assertRefused(await admit(s, digest), 'unknown_group', { groups: ['toy-ghost'] });
  });

  test('refusal order: missing decision and an excluded fixed group -> missing_decision first', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s, [exclude('build'), run('toy-alpha')]));
    assertRefused(await admit(s, digest), 'missing_decision', { groups: ['toy-beta'] });
  });

  test('refusal: approver role owner -> approver_not_architect', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s, RUN_ALL, { role: 'owner', profile: null }));
    assertRefused(await admit(s, digest), 'approver_not_architect');
  });

  test('refusal: a team approval -> unsupported_mode', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s, RUN_ALL, { mode: 'team' }));
    assertRefused(await admit(s, digest), 'unsupported_mode');
  });

  test('refusal order: a team approval by an owner -> unsupported_mode first', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s, RUN_ALL, { mode: 'team', role: 'owner' }));
    assertRefused(await admit(s, digest), 'unsupported_mode');
  });

  test('refusal order: a stale team approval -> stale_plan first', async () => {
    const approved = sit();
    const digest = await put(approved, approvalOf(approved, RUN_ALL, { mode: 'team' }));
    assertRefused(await admit(sit({ head: W.H2 }), digest), 'stale_plan', {
      fields: ['head', 'scaffold'],
    });
  });

  test('refusal order: unknown group by a non-architect -> approver_not_architect first', async () => {
    const s = sit();
    const digest = await put(
      s,
      approvalOf(s, [...RUN_ALL, run('toy-ghost')], { role: 'owner', profile: null }),
    );
    assertRefused(await admit(s, digest), 'approver_not_architect');
  });

  test('twin: architect, single-user, every group decided -> admitted', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s, RUN_ALL, { profile: null }));
    assertAdmitted(await admit(s, digest), s, digest, ALL_GROUPS);
  });
});
