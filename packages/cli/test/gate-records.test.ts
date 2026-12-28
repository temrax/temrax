// `temrax gate records` (`docs/design/published-records.md`): before the enqueue it writes the
// operator's contract choice for the pull request head and checks the published stores in the form
// they may be published in; it answers each published ref with its tip and never pushes. Each
// refusal has its twin. Files, records, accounts and repositories are invented.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalGovernanceText } from '@temrax/schema/governance';
import { canonicalText, gitGovernanceStore, sha256, storeContract } from '@temrax/verify';
import { GATE_RECORDS_OPTIONS } from '../src/gate-records.ts';
import { EXIT } from '../src/outcome.ts';
import { contractHead, screens, verdict } from '../../gate/test/support/world.ts';
import { APPROVER, teamGateConfig, gateWorld, git, NAME, PULL } from './support/gate-world.ts';
import type { GateWorld } from './support/gate-world.ts';
import { gitPath } from './support/world.ts';

const PUBLISHED = [
  'refs/temrax/approvals',
  'refs/temrax/choices',
  'refs/temrax/contracts',
  'refs/temrax/results',
  'refs/temrax/verdicts',
];
const CHOICES = 'refs/temrax/choices';

function recordsArgs(world: GateWorld, extra: Readonly<Record<string, string>> = {}): string[] {
  const values: Record<string, string> = {
    '--repository': world.bare,
    '--repository-name': NAME,
    '--pull-request': String(PULL),
    '--base': world.base,
    '--head': world.head,
    '--contract': world.contractFile,
    '--git': gitPath(),
    ...extra,
  };
  return ['gate', 'records', ...Object.entries(values).flat()];
}

/** A commit of `tree` in the store form: the stores' identity and the verdict message. */
function storeCommit(bare: string, tree: string, parent?: string): string {
  return execFileSync(
    gitPath(),
    ['-C', bare, 'commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', 'temrax verdict'],
    {
      encoding: 'utf8',
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
        ),
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
        GIT_AUTHOR_NAME: 'Temrax verify',
        GIT_AUTHOR_EMAIL: 'verify@temrax.invalid',
        GIT_COMMITTER_NAME: 'Temrax verify',
        GIT_COMMITTER_EMAIL: 'verify@temrax.invalid',
      },
    },
  ).trim();
}

test('no option of gate records skips a check: there is no force switch', async (t) => {
  assert.deepEqual(Object.keys(GATE_RECORDS_OPTIONS).sort(), [
    '--base',
    '--confirmed-tip',
    '--contract',
    '--git',
    '--head',
    '--pull-request',
    '--repository',
    '--repository-name',
  ]);
  const world = await gateWorld(t);
  for (const extra of [['--force'], ['--push'], ['--skip-check'], ['--ref', 'refs/temrax/x']]) {
    assert.equal(await world.run([...recordsArgs(world), ...extra]), EXIT.refused, extra[0]);
    assert.equal(world.last().refusal, 'invalid_option');
  }
  assert.equal(world.tip(CHOICES), null);
});

test('without a contract only a single-user base publishes, with no choice written', async (t) => {
  for (const team of [true, false]) {
    const world = await gateWorld(t, team ? { config: teamGateConfig } : {});
    const args = recordsArgs(world);
    args.splice(args.indexOf('--contract'), 2);
    assert.equal(
      await world.run(args),
      team ? EXIT.refused : EXIT.passed,
      JSON.stringify(world.last()),
    );
    if (!team) {
      assert.equal(world.last().choice, null);
      assert.equal(world.last().contract.package, 'REPOSITORY');
    }
    assert.equal(world.tip(CHOICES), null);
  }
});

test('the choice is written and every published ref answered with its tip; again changes nothing', async (t) => {
  const world = await gateWorld(t);
  assert.equal(await world.run(recordsArgs(world)), EXIT.passed);
  const first = world.last();
  assert.equal(first.outcome, 'checked');
  assert.equal(first.subcommand, 'records');
  assert.deepEqual(first.contract, { package: 'demo', digest: world.contract });
  assert.equal(first.choice.repeated, false);
  assert.deepEqual(
    first.tips.map((tip: { ref: string }) => tip.ref),
    PUBLISHED,
  );
  for (const tip of first.tips) assert.equal(tip.commit, world.tip(tip.ref), tip.ref);
  assert.deepEqual(first.counts, {
    'refs/temrax/approvals': 1,
    'refs/temrax/choices': 1,
    'refs/temrax/contracts': 1,
    'refs/temrax/results': 0,
    'refs/temrax/verdicts': 0,
  });
  const stored = await gitGovernanceStore(
    { repository: world.bare, git: gitPath() },
    'contract-choice',
  ).list();
  assert.deepEqual(
    stored.map((entry) => entry.record),
    [
      {
        schemaVersion: 1,
        kind: 'contract-choice',
        repository: NAME,
        pullRequest: PULL,
        head: world.head,
        contract: world.contract,
      },
    ],
  );
  const tip = world.tip(CHOICES);
  assert.equal(await world.run(recordsArgs(world)), EXIT.passed);
  assert.equal(world.last().choice.repeated, true);
  assert.equal(world.tip(CHOICES), tip);
});

test('a contract the contract store does not hold is not chosen; nothing is written', async (t) => {
  const world = await gateWorld(t);
  const unstored = join(world.world.root, 'unstored.json');
  writeFileSync(
    unstored,
    canonicalText({ ...contractHead({ surfaces: [screens] }), package: 'other' }),
  );
  assert.equal(await world.run(recordsArgs(world, { '--contract': unstored })), EXIT.domainBlocked);
  assert.equal(world.last().reason.code, 'contract_unstored');
  assert.equal(world.tip(CHOICES), null);
  // A version-1 head is no choice at all.
  const old = join(world.world.root, 'old.json');
  writeFileSync(
    old,
    JSON.stringify({
      schemaVersion: 1,
      kind: 'contract-head',
      package: 'demo',
      scope: 'repository',
      risks: [],
      criteria: [],
    }),
  );
  assert.equal(await world.run(recordsArgs(world, { '--contract': old })), EXIT.refused);
  assert.equal(world.tip(CHOICES), null);
});

test('another contract for a chosen head refuses; another head takes its own choice', async (t) => {
  const world = await gateWorld(t);
  assert.equal(await world.run(recordsArgs(world)), EXIT.passed);
  const narrowing = {
    ...contractHead({ risks: [], surfaces: [screens] }),
    revision: 2,
    previous: world.contract,
    authorizer: { role: 'approver' as const, account: APPROVER },
  };
  await storeContract(
    { repository: world.bare, git: gitPath(), ref: 'refs/temrax/contracts' },
    narrowing,
    [APPROVER],
  );
  const file = join(world.world.root, 'revision-2.json');
  writeFileSync(file, canonicalText(narrowing));
  const tip = world.tip(CHOICES);
  assert.equal(await world.run(recordsArgs(world, { '--contract': file })), EXIT.domainBlocked);
  assert.equal(world.last().reason.code, 'choice_conflict');
  assert.equal(world.tip(CHOICES), tip);
  // Twin: a new head of the pull request.
  const later = world.commitOn(world.head, { 'src/a.ts': 'export const a = 3;\n' }, 'Later');
  assert.equal(
    await world.run(recordsArgs(world, { '--contract': file, '--head': later })),
    EXIT.passed,
  );
});

test('base and head are full commit IDs of the repository', async (t) => {
  const world = await gateWorld(t);
  for (const [extra, refusal] of [
    [{ '--base': world.base.slice(0, 12) }, 'invalid_option'],
    [{ '--head': 'HEAD' }, 'invalid_option'],
    [{ '--head': 'f'.repeat(40) }, 'commit_unknown'],
    [{ '--base': 'f'.repeat(40) }, 'base_unresolved'],
  ] as const) {
    assert.equal(await world.run(recordsArgs(world, extra)), EXIT.refused, JSON.stringify(extra));
    assert.equal(world.last().refusal, refusal, JSON.stringify(extra));
  }
  assert.equal(world.tip(CHOICES), null);
});

test('a ref outside the list is never answered; a record its reader refuses refuses with its digest', async (t) => {
  const world = await gateWorld(t);
  // Outside the list: a review report tree and the acceptances store.
  const report = git(
    world.bare,
    ['mktree'],
    `100644 blob ${git(world.bare, ['hash-object', '-w', '--stdin'], 'finding text\n')}\treport.md\n`,
  );
  git(world.bare, ['update-ref', 'refs/temrax/reports/7', report]);
  git(world.bare, ['update-ref', 'refs/temrax/acceptances', world.base]);
  assert.equal(await world.run(recordsArgs(world)), EXIT.passed);
  assert.deepEqual(
    world.last().tips.map((tip: { ref: string }) => tip.ref),
    PUBLISHED,
  );
  // A verdict with an extra field, in the store form.
  const text = JSON.stringify({ ...verdict({ base: world.base, head: world.head }), extra: 1 });
  const blob = git(world.bare, ['hash-object', '-w', '--stdin'], text);
  const tree = git(world.bare, ['mktree'], `100644 blob ${blob}\t${sha256(text)}\n`);
  const commit = storeCommit(world.bare, tree);
  git(world.bare, ['update-ref', 'refs/temrax/verdicts', commit]);
  assert.equal(await world.run(recordsArgs(world)), EXIT.domainBlocked);
  assert.deepEqual(world.last().reason, {
    code: 'store_refused',
    ref: 'refs/temrax/verdicts',
    detail: { reason: 'record_unreadable', digest: sha256(text), refusal: 'invalid_document' },
  });
  // Twin: the canonical record.
  const good = canonicalGovernanceText(
    verdict({ base: world.base, head: world.head, repository: NAME }),
  );
  const goodBlob = git(world.bare, ['hash-object', '-w', '--stdin'], good);
  const goodTree = git(world.bare, ['mktree'], `100644 blob ${goodBlob}\t${sha256(good)}\n`);
  git(world.bare, ['update-ref', 'refs/temrax/verdicts', storeCommit(world.bare, goodTree)]);
  assert.equal(await world.run(recordsArgs(world)), EXIT.passed);
  assert.equal(world.last().counts['refs/temrax/verdicts'], 1);
});

test('V1.281a: --confirmed-tip verifies growth incrementally, refuses rewind/removal/invalid flags, and still enforces revoked approvers on unchanged refs', async (t) => {
  const world = await gateWorld(t);
  const v1 = canonicalGovernanceText(
    verdict({ base: world.base, head: world.head, repository: NAME }),
  );
  const b1 = git(world.bare, ['hash-object', '-w', '--stdin'], v1);
  const t1 = git(world.bare, ['mktree'], `100644 blob ${b1}\t${sha256(v1)}\n`);
  const c1 = storeCommit(world.bare, t1);
  git(world.bare, ['update-ref', 'refs/temrax/verdicts', c1]);
  const contractsTip = world.tip('refs/temrax/contracts')!;

  // Unchanged confirmed tips pass.
  assert.equal(
    await world.run([
      ...recordsArgs(world),
      '--confirmed-tip',
      `refs/temrax/verdicts=${c1}`,
      '--confirmed-tip',
      `refs/temrax/contracts=${contractsTip}`,
    ]),
    EXIT.passed,
  );
  assert.equal(world.last().counts['refs/temrax/verdicts'], 1);

  // Grown by one commit passes with c1 confirmed.
  const v2 = canonicalGovernanceText(
    verdict({ base: world.base, head: world.head, repository: NAME, round: 2 }),
  );
  const b2 = git(world.bare, ['hash-object', '-w', '--stdin'], v2);
  const t2 = git(
    world.bare,
    ['mktree'],
    [`100644 blob ${b1}\t${sha256(v1)}`, `100644 blob ${b2}\t${sha256(v2)}`]
      .sort((a, b) => a.slice(a.indexOf('\t')).localeCompare(b.slice(b.indexOf('\t'))))
      .join('\n') + '\n',
  );
  const c2 = storeCommit(world.bare, t2, c1);
  git(world.bare, ['update-ref', 'refs/temrax/verdicts', c2]);
  assert.equal(
    await world.run([...recordsArgs(world), '--confirmed-tip', `refs/temrax/verdicts=${c1}`]),
    EXIT.passed,
  );
  assert.equal(world.last().counts['refs/temrax/verdicts'], 2);

  // Rewound local tip against confirmed c2 refuses.
  git(world.bare, ['update-ref', 'refs/temrax/verdicts', c1]);
  assert.equal(
    await world.run([...recordsArgs(world), '--confirmed-tip', `refs/temrax/verdicts=${c2}`]),
    EXIT.domainBlocked,
  );
  assert.equal(world.last().reason.code, 'store_refused');
  assert.equal(world.last().reason.detail.growth, 'not_descendant');

  // Removed local ref against confirmed c2 refuses.
  git(world.bare, ['update-ref', '-d', 'refs/temrax/verdicts']);
  assert.equal(
    await world.run([...recordsArgs(world), '--confirmed-tip', `refs/temrax/verdicts=${c2}`]),
    EXIT.domainBlocked,
  );
  assert.equal(world.last().reason.code, 'store_refused');
  assert.equal(world.last().reason.detail.growth, 'tip_removed');
  git(world.bare, ['update-ref', 'refs/temrax/verdicts', c2]);

  // Malformed, duplicate, or unlisted --confirmed-tip refuses invalid_option.
  for (const bad of [
    ['--confirmed-tip', 'refs/temrax/verdicts'],
    ['--confirmed-tip', `refs/temrax/verdicts=${c1.slice(0, 12)}`],
    ['--confirmed-tip', `refs/temrax/acceptances=${c1}`],
    [
      '--confirmed-tip',
      `refs/temrax/verdicts=${c1}`,
      '--confirmed-tip',
      `refs/temrax/verdicts=${c2}`,
    ],
  ]) {
    assert.equal(await world.run([...recordsArgs(world), ...bad]), EXIT.refused);
    assert.equal(world.last().refusal, 'invalid_option');
  }

  // Revoked approver on an UNCHANGED confirmed contract ref still blocks immediately.
  const narrowing = {
    ...contractHead({ risks: [], surfaces: [screens] }),
    revision: 2,
    previous: world.contract,
    authorizer: { role: 'approver' as const, account: APPROVER },
  };
  const rev2Digest = await storeContract(
    { repository: world.bare, git: gitPath(), ref: 'refs/temrax/contracts' },
    narrowing,
    [APPROVER],
  );
  const rev2File = join(world.world.root, 'rev2-confirmed.json');
  writeFileSync(rev2File, canonicalText(narrowing));
  const rev2Tip = world.tip('refs/temrax/contracts')!;
  const newHead = world.commitOn(world.head, { 'src/a.ts': 'export const a = 4;\n' }, 'New head');
  // Base revokes APPROVER from mergeGovernance.approvers.
  const cfg = JSON.parse(git(world.bare, ['show', `${world.base}:temrax.config.json`]));
  cfg.mergeGovernance = { approvers: ['other-approver'] };
  const revokedBase = world.commitOn(
    world.base,
    { 'temrax.config.json': JSON.stringify(cfg, null, 2) + '\n' },
    'Revoke approver',
  );
  assert.equal(
    await world.run([
      ...recordsArgs(world, { '--base': revokedBase, '--head': newHead, '--contract': rev2File }),
      '--confirmed-tip',
      `refs/temrax/contracts=${rev2Tip}`,
    ]),
    EXIT.domainBlocked,
  );
  assert.equal(world.last().reason.code, 'contract_chain_unauthorized');
  assert.equal(world.last().reason.detail.revision, 2);
  assert.ok(rev2Digest.length === 64);
});
