// G's judgement of V in the queue run (stage 1b, row M7.6a): P's plan and its records, V's artifact
// of G's own run, the scaffold and server approval derived from V's inventory, and the confirmation
// applied once more. A toy world makes every record consistent; each refusal beside its twin.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import type { CiVerifyPlan } from '@temrax/schema/ci';
import { resolveConfig } from '@temrax/core/config';
import type { CaseInventory, Confirmation } from '@temrax/schema/verify';
import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import {
  canonicalJson,
  canonicalText,
  planBinding,
  planScaffold,
  planServerRun,
  chooseBasis,
  readHistory,
  recordDigest,
  serverApproval,
  type History,
} from '@temrax/verify';
import { builtEntry, historyArtifact } from '../../verify/test/support/history.ts';
import {
  judgeServerVerify as judgeServerVerifyWith,
  judgeVerifyRun as judgeVerifyRunWith,
  planArtifactName,
  verifyArtifactName,
  verifyInputOf,
  type PlanRecords,
  type RunArtifact,
  type RunContext,
  type ServerGrowth,
} from '../src/index.ts';
import { approvalOf, decisions, toyWorld } from '../../verify/test/support/approved.ts';
import { toyProfile } from '../../verify/test/support/world.ts';

const teamConfiguration = { schemaVersion: 5, ...teamProject };

/**
 * A donor's history that holds no entry of the package (row M7.6b): the case `first`, so this run
 * sets the basis and G's own growth check passes. The judgements below use it.
 */
const firstRun: ServerGrowth = {
  config: resolveConfig({ project: JSON.stringify(teamConfiguration) }),
  history: {
    manifest: {} as History['manifest'],
    index: {
      schemaVersion: 1,
      kind: 'history-index',
      repository: 'toy-owner/toy-repo',
      entries: [],
      recordTips: [],
    },
    texts: new Map(),
    scaffolds: new Map(),
    plans: new Map(),
    greens: new Map(),
    steps: new Map(),
  },
  threshold: 0,
};
const judgeVerifyRun = (
  context: RunContext,
  plan: CiVerifyPlan,
  records: PlanRecords,
  artifacts: readonly RunArtifact[],
) => judgeVerifyRunWith(context, plan, records, artifacts, firstRun);
const judgeServerVerify = (
  context: RunContext,
  digest: string,
  plans: readonly RunArtifact[],
  artifacts: readonly RunArtifact[],
) => judgeServerVerifyWith(context, digest, plans, artifacts, firstRun);

type Json = Record<string, any>;
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const Q = 'a'.repeat(40);
const plannedAt = '2026-12-10T20:00:00Z';

async function runWorld(
  t: TestContext,
  excluded: readonly string[] = [],
  decision: 'within' | 'approved' = 'within',
) {
  const world = await toyWorld(t, { configuration: teamConfiguration });
  const tree = world.scaffold.binding.tree;
  const original = approvalOf(world.scaffold);
  const actor = { role: 'architect', profile: 'toy-architect', account: 'toy-owner' } as const;
  const confirmation: Confirmation = {
    ...original,
    schemaVersion: 3,
    mode: 'team',
    decisions: decisions(
      world.scaffold,
      Object.fromEntries(excluded.map((group) => [group, 'exclude'])),
    ),
    approver: actor,
    subject: { base: world.base, head: world.head, tree },
    growth: {
      initial: original.scaffold,
      previous: null,
      ...(decision === 'approved' ? { decision, approver: actor } : { decision, approver: null }),
    },
  };
  const confirmed = { approval: confirmation, scaffold: world.scaffold, basePlan: world.plan };
  const binding = planBinding({
    head: Q,
    tree,
    base: world.base,
    contract: world.contract,
    profile: toyProfile,
    basePlan: world.plan,
  });
  const decided = planServerRun(confirmed, { binding, basePlan: world.plan, head: world.head });
  assert.equal(decided.outcome, 'run');
  const run = decided as Extract<typeof decided, { outcome: 'run' }>;
  const records = new Map<string, string>();
  for (const record of [world.plan, confirmation, world.scaffold, world.contract])
    records.set(recordDigest(record), canonicalText(record));
  const context: RunContext = {
    repository: 'toy-owner/toy-repo',
    run: { id: '4711', attempt: 1 },
    workflow: {
      ref: 'toy-owner/toy-repo/.github/workflows/queue-gate.yml@refs/heads/main',
      sha: world.base,
    },
    subject: { base: world.base, head: world.head, group: Q, tree, pullRequest: 7 },
    pin: { tag: 'pin-12', commit: 'e'.repeat(40) },
  };
  const plan: CiVerifyPlan = {
    schemaVersion: 1,
    kind: 'ci-verify-plan',
    repository: context.repository,
    run: context.run,
    workflow: context.workflow,
    subject: context.subject,
    pin: context.pin,
    plannedAt,
    binding,
    confirmation: recordDigest(confirmation),
    path: run.path,
    groups: run.groups,
    obligations: run.obligations,
    records: [...records.keys()].sort(),
  };
  return { world, confirmation, binding, records, context, plan };
}

/** V's artifact for the run: everything consistent with the inventory V reports. */
function artifactFor(
  setup: Awaited<ReturnType<typeof runWorld>>,
  inventory: CaseInventory,
  options: { readonly green?: boolean; readonly history?: History | null } = {},
): RunArtifact {
  const { world, confirmation, binding, plan, context } = setup;
  const scaffold = planScaffold({ binding, basePlan: world.plan, inventory: world.inventory });
  const approval = serverApproval(confirmation, scaffold, {
    head: context.subject.head,
    plannedAt,
    // V's basis, from the same history G judges with (P carries it).
    basis: chooseBasis(
      options.history === undefined ? firstRun.history : options.history,
      binding.package,
      plannedAt,
    ),
  });
  const files = new Map<string, string>();
  const add = (record: Json) => {
    const text = JSON.stringify(record);
    files.set(sha256(text), text);
    return sha256(text);
  };
  // Each step record has the class the step has in the server's base plan.
  const classOf = new Map(world.plan.steps.map((step) => [step.id, step.class]));
  const steps = plan.obligations.map((step, sequence) => {
    const test = classOf.get(step) === 'test';
    const dispatch = add({
      schemaVersion: 1,
      kind: 'dispatch',
      run: '9'.repeat(32),
      sequence,
      step,
      attempt: 1,
      binding,
      approval: recordDigest(approval),
      effective: { inputs: 'a'.repeat(64), environment: 'b'.repeat(64), tool: 'c'.repeat(64) },
      acquisition: null,
      startedAt: '2026-12-10T20:01:00Z',
    });
    const record = add({
      schemaVersion: 1,
      kind: 'step-record',
      run: '9'.repeat(32),
      step,
      class: classOf.get(step),
      attempt: 1,
      outcome: 'passed',
      origin: 'fresh',
      receipt: {
        dispatch,
        endedAt: '2026-12-10T20:02:00Z',
        exit: 0,
        report: test ? 'd'.repeat(64) : null,
        cases: test ? { total: 3, passed: 3, failed: 0, skipped: 0 } : null,
        outputs: null,
      },
      original: null,
    });
    return { step, record };
  });
  const green =
    options.green === false
      ? null
      : add({
          schemaVersion: 1,
          kind: 'green-record',
          binding,
          scaffold: recordDigest(scaffold),
          approval: recordDigest(approval),
          run: '9'.repeat(32),
          mode: 'observing',
          steps,
          finishedAt: '2026-12-10T20:03:00Z',
        });
  const manifest = {
    schemaVersion: 1,
    kind: 'ci-verify-run',
    repository: context.repository,
    run: context.run,
    workflow: context.workflow,
    subject: context.subject,
    pin: context.pin,
    plan: {
      basePlan: binding.basePlan,
      serverApproval: recordDigest(approval),
      confirmation: plan.confirmation,
      contract: binding.contract,
      profile: binding.profile,
    },
    obligations: plan.obligations,
    inventory,
    green,
    records: [...files.keys()].sort(),
  };
  return {
    name: verifyArtifactName(1),
    content: {
      manifest: JSON.stringify(manifest),
      files: new Map([...files].map(([digest, text]) => [digest, new TextEncoder().encode(text)])),
    },
  };
}

test('judge: V on the confirmed tree, bound to the derived server approval, is verified', async (t) => {
  const setup = await runWorld(t);
  const answer = judgeVerifyRun(setup.context, setup.plan, setup.records, [
    artifactFor(setup, setup.world.inventory),
  ]);
  assert.equal(answer.status, 'verified', JSON.stringify(answer));
  assert.equal(answer.status === 'verified' && answer.serverApproval.mode, 'team');
  // The confirmation excluded a group: V ran the other groups, and the run still corresponds.
  const narrow = await runWorld(t, ['toy-beta']);
  assert.ok(!narrow.plan.groups.includes('toy-beta'));
  assert.equal(
    judgeVerifyRun(narrow.context, narrow.plan, narrow.records, [
      artifactFor(narrow, narrow.world.inventory),
    ]).status,
    'verified',
  );
});

test('judge: an inventory other than the one V ran under binds nothing', async (t) => {
  const setup = await runWorld(t);
  const other: CaseInventory = {
    ...setup.world.inventory,
    total: setup.world.inventory.total + 3,
    groups: setup.world.inventory.groups.map((group, index) =>
      index === 0 ? { ...group, cases: group.cases + 3 } : group,
    ),
    kinds: setup.world.inventory.kinds.map((kind) => ({ ...kind, cases: kind.cases + 3 })),
  };
  const answer = judgeVerifyRun(setup.context, setup.plan, setup.records, [
    artifactFor(setup, other),
  ]);
  assert.deepEqual(answer, { status: 'refused', code: 'artifact_plan_mismatch' });
});

test('judge: a plan whose records are not carried is unreadable; a V without a green record failed', async (t) => {
  const setup = await runWorld(t);
  const missing = new Map(setup.records);
  missing.delete(setup.plan.confirmation);
  assert.deepEqual(
    judgeVerifyRun(setup.context, setup.plan, missing, [artifactFor(setup, setup.world.inventory)]),
    { status: 'refused', code: 'plan_unreadable' },
  );
  assert.deepEqual(
    judgeVerifyRun(setup.context, setup.plan, setup.records, [
      artifactFor(setup, setup.world.inventory, { green: false }),
    ]),
    { status: 'failed' },
  );
});

test('judge: a plan that claims the transfer path for an excluding confirmation is stale', async (t) => {
  const setup = await runWorld(t, ['toy-beta']);
  const claimed: CiVerifyPlan = { ...setup.plan, path: 'transfer' };
  const answer = judgeVerifyRun(setup.context, claimed, setup.records, [
    artifactFor({ ...setup, plan: claimed }, setup.world.inventory),
  ]);
  assert.deepEqual(answer, { status: 'confirmation_stale', detail: 'group_excluded' });
});

/** P's plan artifact as P writes it: the canonical manifest and the records under their digests. */
function planArtifactOf(
  setup: Awaited<ReturnType<typeof runWorld>>,
  name = planArtifactName(1),
  plan: CiVerifyPlan = setup.plan,
): { artifact: RunArtifact; digest: string } {
  const manifest = canonicalJson(plan);
  const files = new Map(
    [...setup.records].map(([digest, text]) => [digest, new TextEncoder().encode(text)]),
  );
  return { artifact: { name, content: { manifest, files } }, digest: sha256(manifest) };
}

test('server verify: P’s artifact is the one whose manifest P’s job output names', async (t) => {
  const setup = await runWorld(t);
  const v = artifactFor(setup, setup.world.inventory);
  const { artifact, digest } = planArtifactOf(setup);
  const answer = judgeServerVerify(setup.context, digest, [artifact], [v]);
  assert.equal(answer.status, 'verified', JSON.stringify(answer));
  // V uploads P's manifest under another name of P's prefix, with a record changed: refused,
  // never judged from the changed record.
  const forged = planArtifactOf(setup, planArtifactName(2)).artifact;
  const content = forged.content as { manifest: string; files: Map<string, Uint8Array> };
  const changed = new Map(content.files);
  changed.set(setup.plan.confirmation, new TextEncoder().encode('{}'));
  assert.deepEqual(
    judgeServerVerify(
      setup.context,
      digest,
      [artifact, { name: forged.name, content: { ...content, files: changed } }],
      [v],
    ),
    { status: 'refused', code: 'plan_unreadable' },
  );
  // A plan with another manifest, however named, is not P's; nothing matches: missing.
  assert.deepEqual(judgeServerVerify(setup.context, 'f'.repeat(64), [artifact], [v]), {
    status: 'refused',
    code: 'plan_missing',
  });
  assert.deepEqual(
    judgeServerVerify(setup.context, digest, [{ name: artifact.name, content: 'unreadable' }], [v]),
    { status: 'refused', code: 'plan_missing' },
  );
  // P's plan of another subject is foreign to the run, even under the named digest.
  const other = planArtifactOf(setup, planArtifactName(1), {
    ...setup.plan,
    subject: { ...setup.plan.subject, pullRequest: 8 },
  });
  assert.deepEqual(judgeServerVerify(setup.context, other.digest, [other.artifact], [v]), {
    status: 'refused',
    code: 'plan_foreign',
  });
  // P ran in an earlier attempt (a rerun of the failed jobs): its plan still binds V's attempt.
  const rerun = { ...setup.context, run: { ...setup.context.run, attempt: 2 } };
  const v2 = artifactFor(setup, setup.world.inventory);
  const manifest2 = JSON.parse((v2.content as { manifest: string }).manifest);
  manifest2.run = rerun.run;
  const current = {
    name: verifyArtifactName(2),
    content: {
      ...(v2.content as { files: ReadonlyMap<string, Uint8Array> }),
      manifest: JSON.stringify(manifest2),
    },
  };
  assert.equal(judgeServerVerify(rerun, digest, [artifact], [current]).status, 'verified');
  // Review round 1: the earlier attempt's artifact, readable and listed first (a V that failed),
  // never supplies the files of the judgement; they are the admitted artifact's, this attempt's,
  // which G's history writer keeps.
  const earlier = artifactFor(setup, setup.world.inventory, { green: false });
  const judged = judgeServerVerify(rerun, digest, [artifact], [earlier, current]);
  assert.equal(judged.status, 'verified');
  assert.equal(judged.status === 'verified' && judged.files, current.content.files);
  const earlierFiles = (earlier.content as { files: ReadonlyMap<string, Uint8Array> }).files;
  assert.notDeepEqual([...earlierFiles.keys()].sort(), [...current.content.files.keys()].sort());
});

test('server verify: only a verified judgement gives the gate a verify input', async (t) => {
  const setup = await runWorld(t);
  const { artifact, digest } = planArtifactOf(setup);
  const verified = judgeServerVerify(
    setup.context,
    digest,
    [artifact],
    [artifactFor(setup, setup.world.inventory)],
  );
  const input = verifyInputOf(verified);
  assert.ok(input !== null && verified.status === 'verified');
  assert.equal(input.digest, verified.digest);
  assert.equal(input.contract, setup.binding.contract);
  assert.deepEqual(input.recheck, { outcome: 'holds' });
  // Its twins: a failed, a refused and a stale judgement give none (`verify_missing`).
  for (const judgement of [
    { status: 'failed' },
    { status: 'refused', code: 'plan_missing' },
    { status: 'confirmation_stale', detail: 'tree' },
  ] as const)
    assert.equal(verifyInputOf(judgement), null);
});

test('growth: G decides from its own donor; zero to positive, above and at the threshold, a missing inventory', async (t) => {
  const entry = (inventoryCases: number) =>
    readHistory(
      ...(Object.values(
        historyArtifact([
          builtEntry({ head: 'a1'.repeat(20), finishedAt: '2026-12-01T00:00:00Z', inventoryCases }),
        ]),
      ) as [string, Map<string, Uint8Array>]),
    );
  const judged = (
    setup: Awaited<ReturnType<typeof runWorld>>,
    history: History | null,
    threshold: number,
  ) =>
    judgeVerifyRunWith(
      setup.context,
      setup.plan,
      setup.records,
      [artifactFor(setup, setup.world.inventory, { history })],
      { ...firstRun, history, threshold },
    );
  const within = await runWorld(t);
  const approved = await runWorld(t, [], 'approved');
  // The run counts 3 cases per group against the basis entry's inventory.
  const rows: [string, History | null, number, string][] = [
    ['zero to positive', entry(0), 0, 'growth_unapproved'],
    ['above the threshold', entry(1), 50, 'growth_unapproved'],
    ['exactly at the threshold', entry(2), 50, 'verified'],
    ['a missing inventory (no donor)', null, 0, 'inventory_missing'],
  ];
  for (const [label, history, threshold, expected] of rows) {
    const answer = judged(within, history, threshold);
    const got = answer.status === 'growth_blocked' ? answer.reason : answer.status;
    assert.equal(got, expected, label);
    // Its twin: the approval's growth decision 'approved' passes every one of them.
    assert.equal(judged(approved, history, threshold).status, 'verified', `${label}, approved`);
  }
  // The same history without growth: the basis entry counts what the run counts.
  assert.equal(judged(within, entry(3), 0).status, 'verified');
  // A basis chosen from another history than V's: V's approval names another basis.
  const other = within;
  assert.deepEqual(
    judgeVerifyRunWith(
      other.context,
      other.plan,
      other.records,
      [artifactFor(other, other.world.inventory, { history: entry(3) })],
      { ...firstRun, history: null, threshold: 0 },
    ),
    { status: 'refused', code: 'artifact_plan_mismatch' },
  );
});
