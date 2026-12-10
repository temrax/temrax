/*
 * Counter-test for claims 2 and 11 and the claim-8 boundaries of the plan and the approval store,
 * continued (see claims-2-11-oracle.test.ts): the evidence lines of the decisions, the approval store,
 * the base plan, binding and scaffold, the mixed-change guard and the claim 11 scenarios. Every
 * expectation is written by hand; the helpers and the Git world are in
 * support/claims-2-11-oracle.ts.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import type {
  BasePlan,
  CaseInventory,
  ContractHead,
  DecisionEvidence,
  PlanApproval,
  PlanScaffold,
} from '@temrax/schema/verify';
import {
  baseConfiguration,
  basePlan,
  canonicalText,
  checkProvenance,
  planBinding,
  planScaffold,
  readApproval,
  readCanonicalRecord,
  readStoredRecord,
  recordDigest,
  ruleKindOf,
  storeApproval,
  verifierLocation,
} from '../src/index.ts';
import {
  sha256,
  canon,
  digestOf,
  stepOf,
  byId,
  BUILD,
  ALPHA,
  BETA_UNIT,
  ID,
  ALL_GROUPS,
  CONTRACT,
  PROFILE_2,
  INV_1,
  INV_2,
  APPROVAL_REF,
  CAND_REF,
  CONFIG_BASE,
  CONFIG_BLOCK,
  CONFIG_CAND,
  P_ALPHA,
  P_REMOVED,
  P_UNMAPPED,
  P_README,
  P_CONFIG,
  P_CI,
  layoutOf,
  GIT,
  ROOT,
  CAND,
  OUTSIDE,
  W,
  INSTALLATION,
  gitRaw,
  git,
  writeFiles,
  useHead,
  treeOf,
  refTip,
  lsTree,
  writeBlob,
  makeTree,
  makeCommit,
  type PlanSpec,
  expectedPlan,
  type AdapterGroup,
  STANDARD_GROUPS,
  planInput,
  type Situation,
  sit,
  bindingOf,
  scaffoldOf,
  ev,
  GOOD_EVIDENCE,
  run,
  exclude,
  RUN_ALL,
  approvalOf,
  storeAt,
  put,
  type Outcome,
  admit,
  assertAdmitted,
  assertRefused,
  assertProvenanceRefused,
  assertThrown,
  assertCode,
  withApprovalRef,
  setUpWorld,
  tearDownWorld,
} from './support/claims-2-11-oracle.ts';

before(setUpWorld);
after(tearDownWorld);

// =============================================================================================
// Claim 2: evidence lines of the decisions
// =============================================================================================

describe('claim 2: evidence must name a non-blank line of a versioned file at the head', () => {
  const withEvidence = async (
    evidence: Readonly<Record<string, readonly DecisionEvidence[]>>,
  ): Promise<{ s: Situation; outcome: Outcome; digest: string }> => {
    const s = sit();
    const decisions = ALL_GROUPS.map((group) =>
      run(group, evidence[group] ?? GOOD_EVIDENCE[group]),
    );
    const digest = await put(s, approvalOf(s, decisions));
    return { s, outcome: await admit(s, digest), digest };
  };

  const single: readonly { name: string; evidence: DecisionEvidence }[] = [
    { name: 'a blank line', evidence: ev('docs/toy.md', 2) },
    { name: 'a line beyond the file', evidence: ev(P_ALPHA, 99) },
    { name: 'the line after the last line', evidence: ev(P_ALPHA, 2) },
    { name: 'a folder', evidence: ev('toy', 1) },
    { name: 'a file deleted since the base', evidence: ev(P_REMOVED, 1) },
    { name: 'a file never versioned', evidence: ev('toy/src/toy-ghost.ts', 1) },
    { name: 'an environment file', evidence: ev('config/.Env.toy', 1) },
    { name: 'a file below an environment folder', evidence: ev('config/.ENVDIR/toy.txt', 1) },
    { name: 'a file that is not UTF-8 text', evidence: ev('assets/toy.bin', 1) },
  ];
  for (const c of single) {
    test(`refusal: ${c.name} -> invalid_evidence`, async () => {
      const { outcome } = await withEvidence({ 'toy-alpha': [ev(P_ALPHA, 1), c.evidence] });
      assertRefused(outcome, 'invalid_evidence', { evidence: [c.evidence] });
    });
  }

  test('refusal: the same bad line in two decisions is listed once', async () => {
    const { outcome } = await withEvidence({
      build: [ev('docs/toy.md', 2)],
      'toy-alpha': [ev('docs/toy.md', 2), ev(P_ALPHA, 1)],
    });
    assertRefused(outcome, 'invalid_evidence', { evidence: [ev('docs/toy.md', 2)] });
  });

  test('refusal: several bad lines are all listed, good ones are not', async () => {
    const { outcome } = await withEvidence({
      build: [ev('docs/toy.md', 2), ev('docs/toy.md', 3)],
      'toy-alpha': [ev(P_ALPHA, 1), ev(P_ALPHA, 99)],
      'toy-beta': [ev('config/.Env.toy', 1)],
    });
    assertRefused(outcome, 'invalid_evidence', {
      evidence: [ev('config/.Env.toy', 1), ev('docs/toy.md', 2), ev(P_ALPHA, 99)],
    });
  });

  test('refusal order: an excluded fixed group with a blank line -> deselected_mandatory first', async () => {
    const s = sit();
    const digest = await put(
      s,
      approvalOf(s, [exclude('build', [ev('docs/toy.md', 2)]), run('toy-alpha'), run('toy-beta')]),
    );
    assertRefused(await admit(s, digest), 'deselected_mandatory', {
      groups: [{ group: 'build', mandatory: 'fixed' }],
    });
  });

  test('twin: non-blank lines of versioned files, a dotted name that is no .env segment -> admitted', async () => {
    const { s, outcome, digest } = await withEvidence({
      build: [ev('docs/toy.md', 1), ev('docs/toy.md', 3)],
      'toy-alpha': [ev(P_ALPHA, 1), ev('config/toy.env', 1)],
      'toy-beta': [ev('toy/test/beta.test.ts', 1), ev('README.toy.md', 1)],
    });
    assertAdmitted(outcome, s, digest, ALL_GROUPS);
  });
});

// =============================================================================================
// Claim 2 and 8: the approval store
// =============================================================================================

describe('approval store (REQ-VERIFY-006, claim 8)', () => {
  const FRESH = 'refs/toy/fresh';
  const freshApproval = (): { s: Situation; approval: PlanApproval } => {
    const s = sit();
    return { s, approval: approvalOf(s, RUN_ALL, { approvedAt: '2026-12-04T12:00:00Z' }) };
  };

  test('store: one canonical blob per record, mode 100644, named by its SHA-256; first commit has no parent', async () => {
    const { s, approval } = freshApproval();
    await put(s, approval, storeAt(FRESH));
    const tip = refTip(FRESH);
    assert.ok(tip !== null);
    assert.equal(git(CAND, ['cat-file', '-t', tip]), 'commit');
    assert.equal(git(CAND, ['rev-list', '--parents', '-n', '1', tip]), tip);
    const records = [approval, scaffoldOf(s), s.plan, s.contract];
    const entries = lsTree(tip);
    assert.deepEqual(entries.map((e) => e.name).sort(), records.map((r) => digestOf(r)).sort());
    for (const entry of entries) {
      assert.equal(entry.mode, '100644');
      assert.equal(entry.type, 'blob');
      assert.equal(sha256(gitRaw(CAND, ['cat-file', 'blob', entry.object])), entry.name);
    }
    for (const record of records) {
      const entry = entries.find((e) => e.name === digestOf(record));
      assert.ok(entry !== undefined);
      assert.equal(
        gitRaw(CAND, ['cat-file', 'blob', entry.object]).toString('utf8'),
        canon(record),
      );
    }
  });

  test('store: storing the same records again changes nothing', async () => {
    const { s, approval } = freshApproval();
    const before = refTip(FRESH);
    await put(s, approval, storeAt(FRESH));
    assert.equal(refTip(FRESH), before);
  });

  test('store: a second approval adds a commit whose parent is the tip and keeps every entry', async () => {
    const { s } = freshApproval();
    const before = refTip(FRESH);
    assert.ok(before !== null);
    const second = approvalOf(s, RUN_ALL, { approvedAt: '2026-12-04T12:30:00Z' });
    await put(s, second, storeAt(FRESH));
    const tip = refTip(FRESH);
    assert.ok(tip !== null && tip !== before);
    assert.equal(git(CAND, ['rev-list', '--parents', '-n', '1', tip]), `${tip} ${before}`);
    const names = lsTree(tip)
      .map((e) => e.name)
      .sort();
    assert.deepEqual(names, [...lsTree(before).map((e) => e.name), digestOf(second)].sort());
  });

  test('read: readApproval and readStoredRecord give the stored records back', async () => {
    const { s, approval } = freshApproval();
    const store = storeAt(FRESH);
    assert.deepEqual(await readApproval(store, digestOf(approval)), approval);
    assert.deepEqual(
      await readStoredRecord(store, digestOf(scaffoldOf(s)), 'plan-scaffold'),
      scaffoldOf(s),
    );
    assert.deepEqual(await readStoredRecord(store, digestOf(s.plan), 'base-plan'), s.plan);
    assert.deepEqual(
      await readStoredRecord(store, digestOf(s.contract), 'contract-head'),
      s.contract,
    );
  });

  test('read: an absent entry, a digest of another form and an absent ref give null', async () => {
    const { approval } = freshApproval();
    const store = storeAt(FRESH);
    assert.equal(await readApproval(store, sha256('toy-never-stored')), null);
    assert.equal(await readApproval(store, digestOf(approval).toUpperCase()), null);
    assert.equal(await readApproval(store, digestOf(approval).slice(0, 40)), null);
    assert.equal(await readApproval(storeAt('refs/toy/none'), digestOf(approval)), null);
  });

  test('gc: the stored approval survives reflog expiry and git gc --prune=now; a loose blob does not', async () => {
    const s = sit();
    const approval = approvalOf(s, RUN_ALL, { approvedAt: '2026-12-04T13:00:00Z' });
    const digest = await put(s, approval);
    const loose = writeBlob('toy loose blob that nothing references\n');
    git(CAND, ['reflog', 'expire', '--expire=now', '--all']);
    git(CAND, ['gc', '--prune=now', '--quiet']);
    assert.throws(() => git(CAND, ['cat-file', '-e', loose]));
    assert.deepEqual(await readApproval(storeAt(APPROVAL_REF), digest), approval);
    assertAdmitted(await admit(s, digest), s, digest, ALL_GROUPS);
  });

  test('forged: entry named by a digest holding other bytes -> forged_record', async () => {
    const { s, approval } = freshApproval();
    const other = approvalOf(s, RUN_ALL, { approvedAt: '2026-12-04T14:00:00Z' });
    const tree = makeTree([
      { mode: '100644', type: 'blob', object: writeBlob(canon(other)), name: digestOf(approval) },
    ]);
    git(CAND, ['update-ref', 'refs/toy/forged-hash', makeCommit(tree)]);
    await assertCode(
      () => readApproval(storeAt('refs/toy/forged-hash'), digestOf(approval)),
      'forged_record',
    );
  });

  test('forged: entry whose bytes hash to its name but are not canonical -> forged_record', async () => {
    const { approval } = freshApproval();
    const pretty = JSON.stringify(approval, null, 2);
    const tree = makeTree([
      { mode: '100644', type: 'blob', object: writeBlob(pretty), name: sha256(pretty) },
    ]);
    git(CAND, ['update-ref', 'refs/toy/forged-pretty', makeCommit(tree)]);
    await assertCode(
      () => readApproval(storeAt('refs/toy/forged-pretty'), sha256(pretty)),
      'forged_record',
    );
  });

  test('forged: entry whose bytes are the canonical text after a byte-order mark -> forged_record', async () => {
    const { approval } = freshApproval();
    const bytes = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(canon(approval), 'utf8'),
    ]);
    const tree = makeTree([
      { mode: '100644', type: 'blob', object: writeBlob(bytes), name: sha256(bytes) },
    ]);
    git(CAND, ['update-ref', 'refs/toy/forged-bom', makeCommit(tree)]);
    await assertCode(
      () => readApproval(storeAt('refs/toy/forged-bom'), sha256(bytes)),
      'forged_record',
    );
  });

  test('forged: a stored scaffold read as an approval, an approval read as a scaffold -> forged_record', async () => {
    const { s, approval } = freshApproval();
    const store = storeAt(FRESH);
    await assertCode(() => readApproval(store, digestOf(scaffoldOf(s))), 'forged_record');
    await assertCode(
      () => readStoredRecord(store, digestOf(approval), 'plan-scaffold'),
      'forged_record',
    );
  });

  test('forged: admitPlan with a forged approval under the base ref starts nothing (thrown forged_record)', async () => {
    const s = sit();
    const approval = approvalOf(s, RUN_ALL, { approvedAt: '2026-12-04T15:00:00Z' });
    const other = approvalOf(s, RUN_ALL, { approvedAt: '2026-12-04T15:30:00Z' });
    const tree = makeTree([
      { mode: '100644', type: 'blob', object: writeBlob(canon(other)), name: digestOf(approval) },
    ]);
    await withApprovalRef(
      () => git(CAND, ['update-ref', APPROVAL_REF, makeCommit(tree)]),
      async () => {
        assertThrown(await admit(s, digestOf(approval)), 'forged_record');
      },
    );
  });

  const brokenStores: readonly { name: string; ref: string; make: () => void }[] = [
    {
      name: 'a symbolic ref',
      ref: 'refs/toy/broken-symbolic',
      make: () => git(CAND, ['symbolic-ref', 'refs/toy/broken-symbolic', FRESH]),
    },
    {
      name: 'a symbolic ref to a missing target',
      ref: 'refs/toy/broken-symbolic-missing',
      make: () =>
        git(CAND, ['symbolic-ref', 'refs/toy/broken-symbolic-missing', 'refs/toy/nowhere']),
    },
    {
      name: 'a ref to a tree',
      ref: 'refs/toy/broken-tree',
      make: () => git(CAND, ['update-ref', 'refs/toy/broken-tree', treeOf(W.B)]),
    },
    {
      name: 'a ref to a blob',
      ref: 'refs/toy/broken-blob',
      make: () => git(CAND, ['update-ref', 'refs/toy/broken-blob', writeBlob('toy blob\n')]),
    },
    {
      name: 'an entry of mode 100755',
      ref: 'refs/toy/broken-mode',
      make: () => {
        const { approval } = freshApproval();
        const tree = makeTree([
          {
            mode: '100755',
            type: 'blob',
            object: writeBlob(canon(approval)),
            name: digestOf(approval),
          },
        ]);
        git(CAND, ['update-ref', 'refs/toy/broken-mode', makeCommit(tree)]);
      },
    },
    {
      name: 'an entry that is a tree',
      ref: 'refs/toy/broken-type',
      make: () => {
        const { approval } = freshApproval();
        const inner = makeTree([
          { mode: '100644', type: 'blob', object: writeBlob(canon(approval)), name: 'toy.json' },
        ]);
        const tree = makeTree([
          { mode: '040000', type: 'tree', object: inner, name: digestOf(approval) },
        ]);
        git(CAND, ['update-ref', 'refs/toy/broken-type', makeCommit(tree)]);
      },
    },
    {
      name: 'an entry of another name form beside a valid one',
      ref: 'refs/toy/broken-name',
      make: () => {
        const { approval } = freshApproval();
        const tree = makeTree([
          {
            mode: '100644',
            type: 'blob',
            object: writeBlob(canon(approval)),
            name: digestOf(approval),
          },
          { mode: '100644', type: 'blob', object: writeBlob('toy note\n'), name: 'toy-note.txt' },
        ]);
        git(CAND, ['update-ref', 'refs/toy/broken-name', makeCommit(tree)]);
      },
    },
    { name: 'a ref name Git refuses', ref: 'refs/toy/bad..ref', make: () => undefined },
  ];
  for (const c of brokenStores) {
    test(`broken: ${c.name} -> approval_store_broken`, async () => {
      c.make();
      const { approval } = freshApproval();
      await assertCode(
        () => readApproval(storeAt(c.ref), digestOf(approval)),
        'approval_store_broken',
      );
    });
  }

  test('broken: admitPlan with a symbolic base approval ref starts nothing (thrown approval_store_broken)', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s));
    await withApprovalRef(
      () => git(CAND, ['symbolic-ref', APPROVAL_REF, FRESH]),
      async () => {
        assertThrown(await admit(s, digest), 'approval_store_broken');
      },
    );
  });

  // storeApproval boundary: records that do not name each other, or that the reader refuses.
  const invalidStores: readonly {
    name: string;
    records: () => {
      contract: ContractHead;
      basePlan: BasePlan;
      scaffold: PlanScaffold;
      approval: PlanApproval;
    };
  }[] = [
    {
      name: 'a scaffold the approval does not name',
      records: () => {
        const s = sit();
        return {
          contract: s.contract,
          basePlan: s.plan,
          scaffold: scaffoldOf(sit({ inventory: INV_2 })),
          approval: approvalOf(s),
        };
      },
    },
    {
      name: 'a base plan the binding does not name',
      records: () => {
        const s = sit();
        return {
          contract: s.contract,
          basePlan: expectedPlan({ adapterVersion: 2 }),
          scaffold: scaffoldOf(s),
          approval: approvalOf(s),
        };
      },
    },
    {
      name: 'a contract head the binding does not name',
      records: () => {
        const s = sit();
        return {
          contract: { ...CONTRACT, package: 'TOY-2' },
          basePlan: s.plan,
          scaffold: scaffoldOf(s),
          approval: approvalOf(s),
        };
      },
    },
    {
      name: 'a scaffold bound unlike the approval',
      records: () => {
        const s = sit();
        const scaffold = scaffoldOf(sit({ profile: PROFILE_2 }));
        return {
          contract: s.contract,
          basePlan: s.plan,
          scaffold,
          approval: { ...approvalOf(s), scaffold: digestOf(scaffold) },
        };
      },
    },
    {
      name: 'an approval with a date that does not exist',
      records: () => {
        const s = sit();
        return {
          contract: s.contract,
          basePlan: s.plan,
          scaffold: scaffoldOf(s),
          approval: approvalOf(s, RUN_ALL, { approvedAt: '2026-02-30T09:30:00Z' }),
        };
      },
    },
    {
      name: 'an approval with an unknown field',
      records: () => {
        const s = sit();
        return {
          contract: s.contract,
          basePlan: s.plan,
          scaffold: scaffoldOf(s),
          approval: { ...approvalOf(s), toyExtra: 1 } as unknown as PlanApproval,
        };
      },
    },
    {
      name: 'a team approval without a model profile',
      records: () => {
        const s = sit();
        return {
          contract: s.contract,
          basePlan: s.plan,
          scaffold: scaffoldOf(s),
          approval: approvalOf(s, RUN_ALL, { mode: 'team', profile: null }),
        };
      },
    },
    {
      name: 'a contract head of an unknown version',
      records: () => {
        const s = sit({ contract: { ...CONTRACT, schemaVersion: 2 } as unknown as ContractHead });
        return {
          contract: s.contract,
          basePlan: s.plan,
          scaffold: scaffoldOf(s),
          approval: approvalOf(s),
        };
      },
    },
  ];
  for (const c of invalidStores) {
    test(`store refusal: ${c.name} -> invalid_plan, the ref does not move`, async () => {
      const ref = 'refs/toy/invalid-store';
      const records = c.records();
      const before = refTip(ref);
      await assertCode(() => storeApproval(storeAt(ref), records), 'invalid_plan');
      assert.equal(refTip(ref), before);
    });
  }

  test('store twin: matching, readable records -> stored, digest returned', async () => {
    const s = sit();
    const approval = approvalOf(s, RUN_ALL, { approvedAt: '2026-12-04T16:00:00Z' });
    const digest = await put(s, approval, storeAt('refs/toy/invalid-store'));
    assert.deepEqual(await readApproval(storeAt('refs/toy/invalid-store'), digest), approval);
  });
});

// =============================================================================================
// Claim 8 at the plan boundary, REQ-VERIFY-001 and REQ-NFR-003
// =============================================================================================

describe('base plan, binding and scaffold (REQ-VERIFY-001, REQ-NFR-003, claim 8)', () => {
  test('canonical text and digest are the hand-written canonical form', () => {
    const plan = expectedPlan();
    assert.equal(canonicalText(plan), canon(plan));
    assert.equal(recordDigest(plan), sha256(canon(plan)));
    assert.equal(canonicalText(CONTRACT), canon(CONTRACT));
    assert.equal(recordDigest(CONTRACT), digestOf(CONTRACT));
  });

  test('basePlan gives the hand-written plan', () => {
    const plan = basePlan(planInput());
    assert.deepEqual(plan, expectedPlan());
    assert.equal(canonicalText(plan), canon(expectedPlan()));
  });

  test('basePlan is byte-identical under permuted paths, groups and steps', () => {
    const spec: PlanSpec = {
      changed: [P_ALPHA, P_REMOVED, P_UNMAPPED, P_README],
      unknown: [P_UNMAPPED, P_README],
    };
    const reversed: PlanSpec = {
      changed: [...(spec.changed ?? [])].reverse(),
      unknown: [...(spec.unknown ?? [])].reverse(),
    };
    const groupsReversed = [...STANDARD_GROUPS]
      .reverse()
      .map((g) => ({ group: g.group, steps: [...g.steps].reverse() }));
    const a = canonicalText(basePlan(planInput(spec)));
    const b = canonicalText(basePlan(planInput(reversed, groupsReversed)));
    const c = canonicalText(basePlan(planInput(spec)));
    assert.equal(a, b);
    assert.equal(a, c);
    assert.equal(a, canon(expectedPlan(spec)));
  });

  test('basePlan lists a step held by two groups once; the group holding the fixed step is fixed', () => {
    const groups: readonly AdapterGroup[] = [
      { group: 'toy-all', steps: [BUILD, ALPHA, BETA_UNIT] },
      { group: 'toy-alpha', steps: [ALPHA] },
    ];
    const plan = basePlan(planInput({}, groups));
    const expected: BasePlan = {
      ...expectedPlan(),
      groups: [
        { group: 'toy-all', steps: [ID.build, ID.alpha, ID.betaUnit].sort(), fixed: true },
        { group: 'toy-alpha', steps: [ID.alpha], fixed: false },
      ].sort((x, y) => (x.group < y.group ? -1 : 1)),
      steps: [BUILD, ALPHA, BETA_UNIT].map(stepOf).sort(byId),
    };
    assert.deepEqual(plan, expected);
  });

  const invalidInputs: readonly { name: string; input: () => unknown }[] = [
    {
      name: 'a changed path with a parent segment',
      input: () => planInput({ changed: ['../toy.ts'] }),
    },
    {
      name: 'a changed path that repeats',
      input: () => planInput({ changed: [P_ALPHA, P_ALPHA] }),
    },
    {
      name: 'an unmapped path outside the changed paths',
      input: () => planInput({ changed: [P_ALPHA], unknown: [P_UNMAPPED] }),
    },
    {
      name: 'a group name that repeats',
      input: () => planInput({}, [...STANDARD_GROUPS, { group: 'toy-beta', steps: [BETA_UNIT] }]),
    },
    {
      name: 'a group without steps',
      input: () => planInput({}, [...STANDARD_GROUPS, { group: 'toy-empty', steps: [] }]),
    },
    {
      name: 'a step argument with an absolute path',
      input: () =>
        planInput({}, [
          ...STANDARD_GROUPS,
          {
            group: 'toy-abs',
            steps: [
              {
                ...BETA_UNIT,
                label: 'toy-abs',
                command: { ...BETA_UNIT.command, args: ['/etc/toy'] },
              },
            ],
          },
        ]),
    },
    {
      name: 'two drafts of one identity that differ in a field',
      input: () =>
        planInput({}, [
          ...STANDARD_GROUPS,
          { group: 'toy-other', steps: [{ ...ALPHA, label: 'toy-alpha-other' }] },
        ]),
    },
    {
      name: 'a group name outside the identifier grammar',
      input: () => planInput({}, [{ group: 'Toy Group', steps: [BUILD] }]),
    },
  ];
  for (const c of invalidInputs) {
    test(`basePlan refusal: ${c.name} -> invalid_plan`, async () => {
      await assertCode(() => basePlan(c.input() as Parameters<typeof basePlan>[0]), 'invalid_plan');
    });
  }

  test('planBinding gives the hand-written binding', () => {
    const s = sit();
    assert.deepEqual(
      planBinding({
        head: s.head,
        tree: treeOf(s.head),
        base: s.base,
        contract: s.contract,
        profile: s.profile,
        basePlan: s.plan,
      }),
      bindingOf(s),
    );
  });

  test('planBinding refusal: a base plan of another base -> invalid_plan', async () => {
    const s = sit();
    await assertCode(
      () =>
        planBinding({
          head: s.head,
          tree: treeOf(s.head),
          base: W.B1,
          contract: s.contract,
          profile: s.profile,
          basePlan: s.plan,
        }),
      'invalid_plan',
    );
  });

  test('planScaffold gives the hand-written scaffold, the same under a permuted inventory', () => {
    const s = sit();
    const permuted: CaseInventory = {
      total: INV_1.total,
      kinds: [...INV_1.kinds].reverse(),
      groups: [...INV_1.groups].reverse(),
    };
    const a = planScaffold({ binding: bindingOf(s), basePlan: s.plan, inventory: INV_1 });
    const b = planScaffold({ binding: bindingOf(s), basePlan: s.plan, inventory: permuted });
    assert.deepEqual(a, scaffoldOf(s));
    assert.equal(canonicalText(a), canonicalText(b));
  });

  test('planScaffold refusal: a binding that names another base plan -> invalid_plan', async () => {
    const s = sit();
    await assertCode(
      () =>
        planScaffold({
          binding: { ...bindingOf(s), basePlan: sha256('toy-other-plan') },
          basePlan: s.plan,
          inventory: INV_1,
        }),
      'invalid_plan',
    );
  });

  test('readCanonicalRecord: the canonical text is read back', () => {
    assert.deepEqual(readCanonicalRecord(canon(CONTRACT), 'contract-head'), CONTRACT);
  });

  const unreadable: readonly {
    name: string;
    text: () => string;
    kind: 'contract-head' | 'base-plan';
    code: string;
  }[] = [
    {
      name: 'readable but not canonical',
      text: () => JSON.stringify(CONTRACT, null, 2),
      kind: 'contract-head',
      code: 'forged_record',
    },
    {
      name: 'an unknown version',
      text: () => canon({ ...CONTRACT, schemaVersion: 2 }),
      kind: 'contract-head',
      code: 'invalid_plan',
    },
    {
      name: 'an unknown field',
      text: () => canon({ ...CONTRACT, toyExtra: 1 }),
      kind: 'contract-head',
      code: 'invalid_plan',
    },
    { name: 'another kind', text: () => canon(CONTRACT), kind: 'base-plan', code: 'invalid_plan' },
    { name: 'no JSON', text: () => 'toy, not json', kind: 'contract-head', code: 'invalid_plan' },
  ];
  for (const c of unreadable) {
    test(`readCanonicalRecord refusal: ${c.name} -> ${c.code}`, async () => {
      await assertCode(() => readCanonicalRecord(c.text(), c.kind), c.code);
    });
  }
});

// =============================================================================================
// Claims 2 and 11: the changed paths are Git's, and rule changes do not travel with product code
// =============================================================================================

describe('claims 2 and 11: changed paths and the mixed-change guard at the start', () => {
  test('refusal: the base plan misses a path of the base-to-head diff -> stale_plan changed', async () => {
    const s = sit({ plan: expectedPlan({ changed: [P_ALPHA] }) });
    const digest = await put(s, approvalOf(s));
    assertRefused(await admit(s, digest), 'stale_plan', { fields: ['changed'] });
  });

  test('refusal: the base plan names a path outside the base-to-head diff -> stale_plan changed', async () => {
    const s = sit({ plan: expectedPlan({ changed: [P_README, P_ALPHA, P_REMOVED] }) });
    const digest = await put(s, approvalOf(s));
    assertRefused(await admit(s, digest), 'stale_plan', { fields: ['changed'] });
  });

  test('refusal order: a wrong changed list on a mixed change -> stale_plan changed before mixed_change', async () => {
    const s = sit({ head: W.HE, plan: expectedPlan({ changed: [P_CONFIG, P_ALPHA] }) });
    const digest = await put(s, approvalOf(s));
    assertRefused(await admit(s, digest), 'stale_plan', { fields: ['changed'] });
  });

  test('twin: the base plan names exactly the base-to-head diff, deleted path included -> admitted', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s));
    assertAdmitted(await admit(s, digest), s, digest, ALL_GROUPS);
  });

  test('refusal order: a CI rule with product code under policy block and an unmapped path -> mixed_change before selection_unknown', async () => {
    const spec: PlanSpec = {
      base: W.BB,
      configText: CONFIG_BLOCK,
      policy: 'block',
      changed: [P_CI, P_ALPHA, P_UNMAPPED],
      unknown: [P_UNMAPPED],
    };
    const s = sit({ head: W.HBM, base: W.BB, plan: expectedPlan(spec) });
    assertRefused(await admit(s, null), 'mixed_change', { rules: [P_CI], product: [P_ALPHA] });
  });

  test('refusal: a layout that misses a changed path -> layout_incomplete', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s));
    const outcome = await admit(s, digest, { layout: layoutOf([P_ALPHA]) });
    assertRefused(outcome, 'layout_incomplete');
  });

  test('refusal: a layout that names another path -> layout_incomplete', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s));
    const outcome = await admit(s, digest, {
      layout: layoutOf([P_ALPHA, P_REMOVED, 'toy/src/toy-other.ts']),
    });
    assertRefused(outcome, 'layout_incomplete');
  });

  test('refusal: a layout that names a path twice -> layout_incomplete', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s));
    const outcome = await admit(s, digest, { layout: layoutOf([P_ALPHA, P_REMOVED, P_ALPHA]) });
    assertRefused(outcome, 'layout_incomplete');
  });

  const RULE_KINDS: readonly [string, ReturnType<typeof ruleKindOf>][] = [
    ['temrax.config.json', 'configuration'],
    ['TEMRAX.CONFIG.JSON', 'configuration'],
    ['temrax.config.json. ', 'configuration'],
    ['temrax.pin.json', 'configuration'],
    ['toy/temrax.config.json', null],
    ['.temrax', 'configuration'],
    ['.temrax/toy/state.json', 'configuration'],
    ['.Temrax./toy.json', 'configuration'],
    ['.github', 'ci'],
    ['.GitHub', 'ci'],
    [P_CI, 'ci'],
    ['.githooks', 'hooks'],
    ['.husky/pre-commit', 'hooks'],
    ['.claude', 'rule_text'],
    ['.codex/toy.md', 'rule_text'],
    ['.agents', 'rule_text'],
    ['docs/AGENTS.md', 'rule_text'],
    ['toy/agents.override.md', 'rule_text'],
    ['CLAUDE.md ', 'rule_text'],
    ['toy/CLAUDE.local.md', 'rule_text'],
    ['docs/AGENTS.md.txt', null],
    [P_ALPHA, null],
    ['README.toy.md', null],
  ];
  for (const [file, kind] of RULE_KINDS) {
    test(`ruleKindOf(${JSON.stringify(file)}) -> ${String(kind)}`, () => {
      assert.equal(ruleKindOf(file), kind);
    });
  }

  test('twin: a layout of exactly the changed paths in another order -> admitted', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s));
    const outcome = await admit(s, digest, { layout: layoutOf([P_REMOVED, P_ALPHA]) });
    assertAdmitted(outcome, s, digest, ALL_GROUPS);
  });
});

// =============================================================================================
// Claim 11: configuration, rules and the approval ref come from the base
// =============================================================================================

describe('claim 11: configuration comes from the base, never from the candidate', () => {
  // HE2 rewrites only temrax.config.json (block, own approval ref, own adapter) and adds a path
  // the layout leaves unmapped; HE rewrites it together with product code.
  const ruleOnlySpec: PlanSpec = { changed: [P_CONFIG, P_UNMAPPED], unknown: [P_UNMAPPED] };
  const mixedSpec: PlanSpec = { changed: [P_CONFIG, P_ALPHA, P_UNMAPPED], unknown: [P_UNMAPPED] };
  const repo = (): { repository: string; git: string } => ({ repository: CAND, git: GIT });

  test('baseConfiguration reads the base commit, not the candidate head or its working tree', async () => {
    useHead(W.HE2);
    writeFiles(CAND, { [P_CONFIG]: CONFIG_CAND.replace('toy-evil', 'toy-evil-two') });
    try {
      const result = await baseConfiguration(repo(), W.B);
      assert.equal(result.digest, sha256(CONFIG_BASE));
      assert.equal(result.settings.verify.unknown, 'broad');
      assert.equal(result.settings.git.approvalRef, APPROVAL_REF);
      assert.equal(result.settings.stack.adapter, 'toy-stack');
    } finally {
      useHead(W.H);
    }
  });

  test('twin: baseConfiguration of another commit reads what that commit holds', async () => {
    const blocked = await baseConfiguration(repo(), W.BB);
    assert.equal(blocked.digest, sha256(CONFIG_BLOCK));
    assert.equal(blocked.settings.verify.unknown, 'block');
    const candidate = await baseConfiguration(repo(), W.HE2);
    assert.equal(candidate.digest, sha256(CONFIG_CAND));
    assert.equal(candidate.settings.verify.unknown, 'block');
    assert.equal(candidate.settings.git.approvalRef, CAND_REF);
    assert.equal(candidate.settings.stack.adapter, 'toy-evil');
  });

  test('refusal: baseConfiguration of a tree -> unsupported_source', async () => {
    await assertCode(() => baseConfiguration(repo(), treeOf(W.B)), 'unsupported_source');
  });

  test('refusal: baseConfiguration of an object the repository lacks -> unsupported_source', async () => {
    await assertCode(
      () => baseConfiguration(repo(), '0123456789abcdef0123456789abcdef01234567'),
      'unsupported_source',
    );
  });

  test('refusal: baseConfiguration of a base without the file -> source_unavailable', async () => {
    await assertCode(() => baseConfiguration(repo(), W.C0), 'source_unavailable');
  });

  test('twin: the candidate rewrites policy, approval ref and adapter; the plan from the base configuration starts', async () => {
    const config = await baseConfiguration(repo(), W.B);
    const plan = basePlan({
      ...planInput(ruleOnlySpec),
      configuration: { digest: config.digest, unknownPolicy: config.settings.verify.unknown },
      adapter: { name: config.settings.stack.adapter, version: 1 },
    });
    assert.deepEqual(plan, expectedPlan(ruleOnlySpec));
    assert.equal(plan.unknownPolicy, 'broad');
    const s = sit({ head: W.HE2, plan });
    const store = storeAt(config.settings.git.approvalRef);
    const digest = await put(s, approvalOf(s), store);
    assertAdmitted(await admit(s, digest, { store }), s, digest, ALL_GROUPS);
  });

  test('refusal: a plan built from the candidate configuration (digest and block) -> untrusted_configuration', async () => {
    const s = sit({
      head: W.HE2,
      plan: expectedPlan({ ...ruleOnlySpec, configText: CONFIG_CAND, policy: 'block' }),
    });
    const digest = await put(s, approvalOf(s));
    assertRefused(await admit(s, digest), 'untrusted_configuration');
  });

  test('refusal: a plan with the base digest but the candidate policy block -> untrusted_configuration', async () => {
    const s = sit({ head: W.HE2, plan: expectedPlan({ ...ruleOnlySpec, policy: 'block' }) });
    const digest = await put(s, approvalOf(s));
    assertRefused(await admit(s, digest), 'untrusted_configuration');
  });

  test('refusal: a plan with the candidate digest but the base policy -> untrusted_configuration', async () => {
    const s = sit({
      head: W.HE2,
      plan: expectedPlan({ ...ruleOnlySpec, configText: CONFIG_CAND }),
    });
    const digest = await put(s, approvalOf(s));
    assertRefused(await admit(s, digest), 'untrusted_configuration');
  });

  test('refusal: the store at the candidate approval ref -> untrusted_configuration', async () => {
    const s = sit({ head: W.HE2, plan: expectedPlan(ruleOnlySpec) });
    const approval = approvalOf(s, RUN_ALL, { approvedAt: '2026-12-04T17:00:00Z' });
    const digest = await put(s, approval, storeAt(CAND_REF));
    assertRefused(await admit(s, digest, { store: storeAt(CAND_REF) }), 'untrusted_configuration');
  });

  test('refusal: an approval written under the candidate ref is not read through the base ref -> unbound_plan', async () => {
    const s = sit({ head: W.HE2, plan: expectedPlan(ruleOnlySpec) });
    const approval = approvalOf(s, RUN_ALL, { approvedAt: '2026-12-04T17:00:00Z' });
    const digest = await put(s, approval, storeAt(CAND_REF));
    assertRefused(await admit(s, digest), 'unbound_plan');
  });

  test('refusal: the candidate changes its configuration together with product code -> mixed_change', async () => {
    const s = sit({ head: W.HE, plan: expectedPlan(mixedSpec) });
    const digest = await put(s, approvalOf(s));
    assertRefused(await admit(s, digest), 'mixed_change', {
      rules: [P_CONFIG],
      product: [P_ALPHA],
    });
  });

  test('refusal order: mixed change with the candidate configuration -> untrusted_configuration first', async () => {
    const s = sit({
      head: W.HE,
      plan: expectedPlan({ ...mixedSpec, configText: CONFIG_CAND, policy: 'block' }),
    });
    const digest = await put(s, approvalOf(s));
    assertRefused(await admit(s, digest), 'untrusted_configuration');
  });

  test('refusal order: candidate configuration with a wrong changed list -> untrusted_configuration first', async () => {
    const s = sit({
      head: W.HE2,
      plan: expectedPlan({ changed: [P_UNMAPPED], unknown: [P_UNMAPPED], configText: CONFIG_CAND }),
    });
    assertRefused(await admit(s, null), 'untrusted_configuration');
  });

  test('refusal: a base without a configuration file starts nothing (thrown source_unavailable)', async () => {
    const s = sit({
      base: W.C0,
      plan: expectedPlan({
        base: W.C0,
        changed: [
          P_README,
          'assets/toy.bin',
          'config/.ENVDIR/toy.txt',
          'config/.Env.toy',
          'config/toy.env',
          'docs/toy.md',
          P_ALPHA,
          'toy/test/alpha.test.ts',
          'toy/test/beta.test.ts',
          P_CONFIG,
        ],
      }),
    });
    const digest = await put(s, approvalOf(s));
    assertThrown(await admit(s, digest), 'source_unavailable');
  });

  test('refusal order: candidate configuration on a dirty tree -> dirty_tree', async () => {
    const s = sit({
      head: W.HE2,
      plan: expectedPlan({ ...ruleOnlySpec, configText: CONFIG_CAND, policy: 'block' }),
    });
    const outcome = await admit(s, null, {
      prepare: () => writeFiles(CAND, { [P_ALPHA]: 'export const toyAlpha = 5;\n' }),
    });
    assertRefused(outcome, 'dirty_tree');
  });

  test('refusal order: candidate configuration and block with no approval -> untrusted_configuration before selection_unknown', async () => {
    const s = sit({
      head: W.HE2,
      plan: expectedPlan({ ...ruleOnlySpec, configText: CONFIG_CAND, policy: 'block' }),
    });
    assertRefused(await admit(s, null), 'untrusted_configuration');
  });
});

// =============================================================================================
// Claim 11: checkers come from outside the candidate
// =============================================================================================

describe('claim 11: checker provenance', () => {
  type Role = 'verifier' | 'adapter' | 'plugin' | 'git';
  const sources = (overrides: Partial<Record<Role, string>> = {}) => {
    const located: Record<Role, string> = {
      verifier: verifierLocation,
      adapter: path.join(OUTSIDE, 'toy-adapter.mjs'),
      plugin: path.join(OUTSIDE, 'toy-plugin'),
      git: GIT,
      ...overrides,
    };
    return (Object.keys(located) as Role[]).map((role) => ({ role, location: located[role] }));
  };
  const inside = (...parts: string[]): string => path.join(CAND, ...parts);
  const adapterAt = (location: string) => ({ role: 'adapter' as const, location });
  const pluginAt = (location: string) => ({ role: 'plugin' as const, location });

  test('twin: every checker outside the candidate passes', async () => {
    await checkProvenance(CAND, sources());
  });

  test('twin: a sibling folder whose name starts with the candidate name passes', async () => {
    await checkProvenance(
      CAND,
      sources({ plugin: path.join(ROOT, 'toy-cand-sibling', 'toy-plugin.mjs') }),
    );
  });

  test('twin: the candidate named through a link, checkers outside -> passes', async () => {
    await checkProvenance(path.join(OUTSIDE, 'toy-link-to-cand'), sources());
  });

  const refusals: readonly {
    name: string;
    candidate?: () => string;
    over: () => Partial<Record<'verifier' | 'adapter' | 'plugin' | 'git', string>>;
    code: string;
  }[] = [
    {
      name: 'adapter is a file inside the candidate',
      over: () => ({ adapter: inside('toy', 'src', 'alpha.ts') }),
      code: 'candidate_source',
    },
    {
      name: 'plugin is a folder inside the candidate',
      over: () => ({ plugin: inside('toy') }),
      code: 'candidate_source',
    },
    {
      name: 'verifier is the candidate working tree',
      over: () => ({ verifier: CAND }),
      code: 'candidate_source',
    },
    {
      name: 'git is a file inside the candidate',
      over: () => ({ git: inside('toy', 'test', 'alpha.test.ts') }),
      code: 'candidate_source',
    },
    {
      name: 'verifier is the folder that holds the candidate',
      over: () => ({ verifier: ROOT }),
      code: 'candidate_source',
    },
    {
      name: 'plugin is the drive root',
      over: () => ({ plugin: path.parse(CAND).root }),
      code: 'candidate_source',
    },
    {
      name: 'plugin reached through a junction from outside into the candidate',
      over: () => ({ plugin: path.join(OUTSIDE, 'toy-link-into-cand', 'src') }),
      code: 'candidate_source',
    },
    {
      name: 'candidate named through a link, adapter inside the real candidate',
      candidate: () => path.join(OUTSIDE, 'toy-link-to-cand'),
      over: () => ({ adapter: inside('toy', 'src', 'alpha.ts') }),
      code: 'candidate_source',
    },
    {
      name: 'this installation checked as the candidate (verifier inside it)',
      candidate: () => INSTALLATION,
      over: () => ({}),
      code: 'candidate_source',
    },
    {
      name: 'plugin is a relative path',
      over: () => ({ plugin: 'toy-outside/toy-plugin' }),
      code: 'unresolvable_source',
    },
    {
      name: 'adapter does not exist',
      over: () => ({ adapter: path.join(OUTSIDE, 'toy-missing.mjs') }),
      code: 'unresolvable_source',
    },
    { name: 'git is an empty path', over: () => ({ git: '' }), code: 'unresolvable_source' },
  ];
  for (const c of refusals) {
    test(`refusal: ${c.name} -> ${c.code}`, async () => {
      await assertCode(() => checkProvenance(c.candidate?.() ?? CAND, sources(c.over())), c.code);
    });
  }

  test('refusal: a path inside the candidate in other letter case -> candidate_source (Windows and macOS)', async (t) => {
    if (process.platform !== 'win32' && process.platform !== 'darwin') {
      t.skip('case-insensitive comparison applies on Windows and macOS only');
      return;
    }
    const swapped = inside('toy').replace(/[a-z]/gu, (ch) => ch.toUpperCase());
    await assertCode(() => checkProvenance(CAND, sources({ plugin: swapped })), 'candidate_source');
  });

  // admitPlan, rule 1: provenance over this verifier, the Git executable and further checkers.
  test('admitPlan twin: further checkers outside the candidate -> admitted', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s));
    const outcome = await admit(s, digest, {
      checkers: [
        adapterAt(path.join(OUTSIDE, 'toy-adapter.mjs')),
        pluginAt(path.join(OUTSIDE, 'toy-plugin')),
      ],
    });
    assertAdmitted(outcome, s, digest, ALL_GROUPS);
  });

  test('admitPlan refusal: a further checker inside the candidate -> candidate_source', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s));
    const outcome = await admit(s, digest, {
      checkers: [
        adapterAt(path.join(OUTSIDE, 'toy-adapter.mjs')),
        pluginAt(inside('toy', 'src', 'alpha.ts')),
      ],
    });
    assertProvenanceRefused(outcome, 'candidate_source');
  });

  test('admitPlan refusal: a further checker through a junction into the candidate -> candidate_source', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s));
    const outcome = await admit(s, digest, {
      checkers: [pluginAt(path.join(OUTSIDE, 'toy-link-into-cand', 'src'))],
    });
    assertProvenanceRefused(outcome, 'candidate_source');
  });

  test('admitPlan refusal: a relative further checker -> unresolvable_source', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s));
    const outcome = await admit(s, digest, {
      checkers: [adapterAt('toy-outside/toy-adapter.mjs')],
    });
    assertProvenanceRefused(outcome, 'unresolvable_source');
  });

  test('admitPlan refusal: the Git executable inside the candidate -> candidate_source before Git runs', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s));
    const outcome = await admit(s, digest, { git: inside('toy', 'src', 'alpha.ts') });
    assertProvenanceRefused(outcome, 'candidate_source');
  });

  test('admitPlan refusal: the store Git executable inside the candidate -> candidate_source before Git runs', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s));
    const store = { ...storeAt(APPROVAL_REF), git: inside('toy', 'src', 'alpha.ts') };
    assertProvenanceRefused(await admit(s, digest, { store }), 'candidate_source');
  });

  test('admitPlan refusal: this installation as the candidate (verifier inside it) -> candidate_source', async () => {
    const s = sit();
    const outcome = await admit(s, null, { repository: INSTALLATION, skipCheckout: true });
    assertProvenanceRefused(outcome, 'candidate_source');
  });

  test('admitPlan refusal order: checker inside the candidate on a dirty tree without approval -> candidate_source first', async () => {
    const s = sit();
    const outcome = await admit(s, null, {
      checkers: [pluginAt(inside('toy'))],
      prepare: () => writeFiles(CAND, { 'toy/src/toy-new.ts': 'export {};\n' }),
    });
    assertProvenanceRefused(outcome, 'candidate_source');
  });
});
