// The published records (`docs/design/published-records.md`): the allow-list of whole stores, the
// projection check that runs before the stores are published and after a run fetched them, the
// contract choice and the growth check against recorded tips. Each refusal has its twin. In stage
// 1a every decision also carries `verify_missing`, so a twin of a judged case is the absence of
// the reason, never an open gate. Repositories, records and accounts are invented.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  canonicalGovernanceText,
  canonicalRecordTipsText,
  governanceRefs,
  parseRecordTips,
} from '@temrax/schema/governance';
import { resolveConfig } from '@temrax/core/config';
import {
  approvalStoreMessage,
  canonicalText,
  checkContract,
  contractStoreMessage,
  gitGovernanceStore,
  recordDigest,
  sha256,
  storeContract,
  storeMessage,
} from '@temrax/verify';
import {
  checkGrowth,
  checkPublishedRecords,
  judgeDelivery,
  publishedKinds,
  publishedRefs,
  recordTipsOf,
  writeContractChoice,
} from '../src/index.ts';
import type { PublishedAnswer, PublishedTip } from '../src/index.ts';
import { testGit } from '../../supervisor/test/support/real-git.ts';
import { gateRepository, type GateRepository } from './support/repository.ts';
import {
  configOf,
  contractHead,
  greenVerify,
  headTree,
  projectText,
  roleResult,
  strict,
  subject,
  verdict,
} from './support/world.ts';

const repositoryName = subject.repository;
const contracts = 'refs/temrax/contracts';
const config = configOf();
const allowList = [
  'refs/temrax/approvals',
  'refs/temrax/choices',
  'refs/temrax/contracts',
  'refs/temrax/results',
  'refs/temrax/verdicts',
];
const storeIdentity = {
  GIT_AUTHOR_NAME: 'Temrax verify',
  GIT_AUTHOR_EMAIL: 'verify@temrax.invalid',
  GIT_COMMITTER_NAME: 'Temrax verify',
  GIT_COMMITTER_EMAIL: 'verify@temrax.invalid',
};

/** Adds texts to a store by hand in the store form: the store's identity and message. */
function plantInStoreForm(
  repository: GateRepository,
  ref: string,
  message: string,
  texts: readonly string[],
): string {
  const entries = texts.map((text) => `100644 blob ${hashText(repository, text)}\t${sha256(text)}`);
  let parent: string | null = null;
  try {
    parent = repository.run('rev-parse', '--verify', '--quiet', `${ref}^{commit}`);
  } catch {
    parent = null;
  }
  const kept = parent === null ? [] : repository.run('ls-tree', parent).split('\n').filter(Boolean);
  const tree = git(repository, ['mktree'], [...new Set([...kept, ...entries])].join('\n') + '\n');
  const commit = git(
    repository,
    ['commit-tree', tree, ...(parent === null ? [] : ['-p', parent]), '-m', message],
    undefined,
    storeIdentity,
  );
  repository.run('update-ref', ref, commit);
  return commit;
}

function git(
  repository: GateRepository,
  args: readonly string[],
  input?: string,
  identity: Readonly<Record<string, string>> = {},
): string {
  return execFileSync(testGit, ['-C', repository.git.repository, ...args], {
    input,
    encoding: 'utf8',
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
      ),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      ...identity,
    },
  }).trim();
}

const hashText = (repository: GateRepository, text: string) =>
  git(repository, ['hash-object', '-w', '--stdin'], text);

/** A repository with records in every published store, written through the stores. */
async function world(t: TestContext) {
  const repository = gateRepository(t);
  const pair = { base: repository.base, head: repository.head };
  const verdicts = gitGovernanceStore(repository.git, 'verdict');
  const results = gitGovernanceStore(repository.git, 'role-result');
  await verdicts.add(verdict(pair));
  await results.add(roleResult(pair));
  const contract = await storeContract({ ...repository.git, ref: contracts }, contractHead(), [
    'Owner-One',
  ]);
  const chosen = await writeContractChoice(repository.git, config, {
    repository: repositoryName,
    pullRequest: subject.pullRequest,
    head: repository.head,
    contract,
  });
  assert.equal(chosen.status, 'written');
  // The approval store in its store form: a record of a kind it holds.
  plantInStoreForm(repository, 'refs/temrax/approvals', approvalStoreMessage, [
    canonicalText(contractHead()),
  ]);
  return { repository, pair, verdicts, results, contract };
}

const check = (repository: GateRepository): Promise<PublishedAnswer> =>
  checkPublishedRecords(repository.git, config, repositoryName);

function refusedWith(answer: PublishedAnswer, code: string, ref: string | null): void {
  assert.equal(answer.status, 'refused', JSON.stringify(answer));
  if (answer.status === 'refused') {
    assert.equal(answer.reason.code, code, JSON.stringify(answer.reason));
    assert.equal(answer.reason.ref, ref);
  }
}

function tipsOf(answer: PublishedAnswer): readonly PublishedTip[] {
  assert.equal(answer.status, 'checked', JSON.stringify(answer));
  return answer.status === 'checked' ? answer.tips : [];
}

test('the allow-list is the three governance refs, the contract store and the approval store, sorted', () => {
  assert.deepEqual(publishedKinds, ['verdict', 'role-result', 'contract-choice']);
  assert.deepEqual(
    publishedRefs(config).map((entry) => [entry.ref, entry.holds]),
    [
      ['refs/temrax/approvals', 'plan-approval'],
      ['refs/temrax/choices', 'contract-choice'],
      ['refs/temrax/contracts', 'contract-head'],
      ['refs/temrax/results', 'role-result'],
      ['refs/temrax/verdicts', 'verdict'],
    ],
  );
  // Acceptances and decisions are never published.
  for (const ref of [governanceRefs.acceptance, governanceRefs['gate-decision']])
    assert.ok(!publishedRefs(config).some((entry) => entry.ref === ref), ref);
});

test('a configuration before version 5 or with a colliding ref publishes nothing', async (t) => {
  const old = configOf({ version: 4 });
  assert.throws(() => publishedRefs(old));
  const { repository } = await world(t);
  refusedWith(
    await checkPublishedRecords(repository.git, old, repositoryName),
    'configuration_unsupported',
    null,
  );
  // The contract store configured at the choices ref collides with a governance ref.
  const colliding = resolveConfig({
    project: projectText({ extra: { evidence: { git: { contractRef: 'refs/temrax/choices' } } } }),
  });
  refusedWith(
    await checkPublishedRecords(repository.git, colliding, repositoryName),
    'ref_collision',
    null,
  );
  const written = await writeContractChoice(repository.git, colliding, {
    repository: repositoryName,
    pullRequest: 8,
    head: repository.head,
    contract: 'c'.repeat(64),
  });
  assert.equal(written.status, 'refused');
});

test('the projection answers exactly the listed refs; a ref outside the list is never answered', async (t) => {
  const { repository, contract } = await world(t);
  // Refs outside the list, with content: a report tree, the observation root, a ref beside the
  // approval store, and the decisions and acceptances stores.
  const report = git(
    repository,
    ['mktree'],
    `100644 blob ${hashText(repository, 'report text of a review, free text\n')}\treport.md\n`,
  );
  repository.run('update-ref', 'refs/temrax/reports/7', report);
  repository.run('update-ref', 'refs/temrax/observation', repository.head);
  repository.run('update-ref', 'refs/temrax/approvals-old', repository.head);
  repository.run('update-ref', governanceRefs['gate-decision'], repository.head);
  repository.run('update-ref', governanceRefs.acceptance, repository.head);
  const answer = await check(repository);
  const tips = tipsOf(answer);
  assert.deepEqual(
    tips.map((tip) => tip.ref),
    allowList,
  );
  for (const tip of tips) assert.equal(tip.commit, repository.run('rev-parse', tip.ref), tip.ref);
  assert.equal(answer.status === 'checked' && answer.counts['refs/temrax/verdicts'], 1);
  assert.equal(answer.status === 'checked' && answer.counts['refs/temrax/choices'], 1);
  assert.equal(answer.status === 'checked' && answer.counts[contracts], 1);
  assert.ok(contract.length === 64);
  // An empty store answers its ref with no tip.
  const empty = gateRepository(t);
  await storeContract({ ...empty.git, ref: contracts }, contractHead(), ['Owner-One']);
  assert.deepEqual(
    tipsOf(await check(empty)).map((tip) => [tip.ref, tip.commit === null]),
    allowList.map((ref) => [ref, ref !== contracts]),
  );
});

test('a record its reader refuses refuses the projection with its ref and digest; its twin reads', async (t) => {
  const { repository } = await world(t);
  const extra = JSON.stringify({ ...verdict(), extra: true });
  plantInStoreForm(repository, governanceRefs.verdict, storeMessage('verdict'), [extra]);
  const answer = await check(repository);
  refusedWith(answer, 'store_refused', governanceRefs.verdict);
  assert.deepEqual(answer.status === 'refused' && answer.reason.detail, {
    reason: 'record_unreadable',
    digest: sha256(extra),
    refusal: 'invalid_document',
  });
  // Twin: the same record without the extra field, in the store form.
  const twin = gateRepository(t);
  plantInStoreForm(twin, governanceRefs.verdict, storeMessage('verdict'), [
    canonicalGovernanceText(verdict({ base: twin.base, head: twin.head })),
  ]);
  await storeContract({ ...twin.git, ref: contracts }, contractHead(), ['Owner-One']);
  assert.equal((await check(twin)).status, 'checked');
});

test('a chain not in the store form, or one that dropped an entry, refuses the projection', async (t) => {
  const { repository, pair } = await world(t);
  const tip = repository.run('rev-parse', governanceRefs['role-result']);
  // A commit by hand with another identity and message (`plant`).
  repository.run('update-ref', governanceRefs['role-result'], tip);
  const planted = git(
    repository,
    ['commit-tree', repository.run('rev-parse', `${tip}^{tree}`), '-p', tip, '-m', 'plant'],
    undefined,
    {
      GIT_AUTHOR_NAME: 'Toy',
      GIT_AUTHOR_EMAIL: 't@example.invalid',
      GIT_COMMITTER_NAME: 'Toy',
      GIT_COMMITTER_EMAIL: 't@example.invalid',
    },
  );
  repository.run('update-ref', governanceRefs['role-result'], planted);
  const answer = await check(repository);
  refusedWith(answer, 'store_refused', governanceRefs['role-result']);
  assert.equal(answer.status === 'refused' && answer.reason.detail.reason, 'store_broken');
  // A store that shrank: a second verdict, then a commit in the store form without the first.
  repository.run('update-ref', governanceRefs['role-result'], tip);
  const verdicts = gitGovernanceStore(repository.git, 'verdict');
  await verdicts.add(verdict({ ...pair, round: 2 }));
  const grown = repository.run('rev-parse', governanceRefs.verdict);
  const second = canonicalGovernanceText(verdict({ ...pair, round: 2 }));
  const kept = repository
    .run('ls-tree', grown)
    .split('\n')
    .filter((line) => line.endsWith(sha256(second)));
  const shrunk = git(
    repository,
    [
      'commit-tree',
      git(repository, ['mktree'], kept.join('\n') + '\n'),
      '-p',
      grown,
      '-m',
      'temrax verdict',
    ],
    undefined,
    storeIdentity,
  );
  repository.run('update-ref', governanceRefs.verdict, shrunk);
  const shrank = await check(repository);
  refusedWith(shrank, 'store_refused', governanceRefs.verdict);
  assert.equal(shrank.status === 'refused' && shrank.reason.detail.reason, 'store_broken');
  // Twin: the grown store.
  repository.run('update-ref', governanceRefs.verdict, grown);
  assert.equal((await check(repository)).status, 'checked');
});

test('a record of another repository is no record of this projection', async (t) => {
  const { repository, verdicts, pair } = await world(t);
  await verdicts.add(verdict({ ...pair, repository: 'other/repository' }));
  const answer = await check(repository);
  refusedWith(answer, 'foreign_record', governanceRefs.verdict);
  // Twin: the same projection checked for nothing but its own records.
  const twin = await world(t);
  assert.equal((await check(twin.repository)).status, 'checked');
});

test('one choice per head: another contract for a chosen head refuses; the same choice again changes nothing', async (t) => {
  const { repository, contract } = await world(t);
  const choice = {
    repository: repositoryName,
    pullRequest: subject.pullRequest,
    head: repository.head,
    contract,
  };
  const again = await writeContractChoice(repository.git, config, choice);
  assert.deepEqual(again.status === 'written' && again.repeated, true);
  const tip = repository.run('rev-parse', governanceRefs['contract-choice']);
  // A contract the contract store does not hold is never chosen.
  const unstored = await writeContractChoice(repository.git, config, {
    ...choice,
    contract: 'd'.repeat(64),
  });
  assert.equal(unstored.status === 'refused' && unstored.reason.code, 'contract_unstored');
  assert.equal(repository.run('rev-parse', governanceRefs['contract-choice']), tip);
  // Another held contract for the chosen head: refused.
  const revision = await storeContract(
    { ...repository.git, ref: contracts },
    { ...contractHead({ risks: ['data-release', 'security'] }), revision: 2, previous: contract },
    ['Owner-One'],
  );
  const other = await writeContractChoice(repository.git, config, {
    ...choice,
    contract: revision,
  });
  assert.equal(other.status, 'refused');
  assert.equal(other.status === 'refused' && other.reason.code, 'choice_conflict');
  assert.equal(repository.run('rev-parse', governanceRefs['contract-choice']), tip);
  // Twin: another head of the same pull request takes its own choice.
  const later = repository.commitOn(repository.head, { 'src/b.ts': 'export const b = 3;\n' });
  const own = await writeContractChoice(repository.git, config, {
    ...choice,
    head: later,
    contract: revision,
  });
  assert.equal(own.status, 'written');
  assert.equal((await check(repository)).status, 'checked');
  // A store holding two choices for one head (written by hand) is refused.
  plantInStoreForm(repository, governanceRefs['contract-choice'], storeMessage('contract-choice'), [
    canonicalGovernanceText({
      schemaVersion: 1,
      kind: 'contract-choice',
      ...choice,
      contract: 'e'.repeat(64),
    }),
  ]);
  refusedWith(await check(repository), 'choice_conflict', governanceRefs['contract-choice']);
});

test('a listed person can authorize a narrowing, a bot cannot enter the v2 store', async (t) => {
  const repository = gateRepository(t);
  const store = { ...repository.git, ref: contracts };
  const contract = await storeContract(store, contractHead(), []);
  const narrowing = {
    ...contractHead({ risks: [] }),
    revision: 2,
    previous: contract,
    authorizer: { role: 'approver' as const, account: 'owner-one' },
  };
  const bot = {
    ...narrowing,
    authorizer: { role: 'approver' as const, account: 'owner-one[bot]' },
  };
  await assert.rejects(storeContract(store, bot, ['owner-one[bot]']), { code: 'invalid_contract' });
  const tip = repository.run('rev-parse', contracts);
  plantInStoreForm(repository, contracts, contractStoreMessage, [canonicalText(bot)]);
  const answer = await check(repository);
  refusedWith(answer, 'store_refused', contracts);
  assert.deepEqual(answer.status === 'refused' && answer.reason.detail, {
    reason: 'record_unreadable',
    digest: recordDigest(bot),
    refusal: 'invalid_document',
  });
  repository.run('update-ref', contracts, tip);
  const approved = await storeContract(store, narrowing, ['Owner-One']);
  assert.equal((await check(repository)).status, 'checked');

  // Removing the approver from the base must not hide a later narrowing by the architect.
  const third = { ...contractHead({ risks: [], surfaces: [] }), revision: 3, previous: approved };
  plantInStoreForm(repository, contracts, contractStoreMessage, [canonicalText(third)]);
  const broken = await checkPublishedRecords(
    repository.git,
    configOf({ approvers: [] }),
    repositoryName,
  );
  refusedWith(broken, 'contract_chain_unauthorized', contracts);
  assert.deepEqual(broken.status === 'refused' && broken.reason.detail, {
    package: 'demo',
    revision: 3,
    reason: 'narrowing_unapproved',
  });
});

test('a chain the readers would not authorize is not published', async (t) => {
  const { repository, contract } = await world(t);
  // Revision 2 drops the risk tag without an approver: written by hand in the store form.
  const narrowing = {
    ...contractHead({ risks: [] }),
    revision: 2,
    previous: contract,
  };
  plantInStoreForm(repository, contracts, contractStoreMessage, [canonicalText(narrowing)]);
  const answer = await check(repository);
  refusedWith(answer, 'contract_chain_unauthorized', contracts);
  assert.deepEqual(answer.status === 'refused' && answer.reason.detail, {
    package: 'demo',
    revision: 2,
    reason: 'narrowing_unapproved',
  });
});

test('a superseded contract: the published chain lets the run tell an older revision from the latest', async (t) => {
  const { repository, contract } = await world(t);
  const store = { ...repository.git, ref: contracts };
  const first = contractHead();
  const second = {
    ...contractHead({ risks: ['data-release', 'security'] }),
    revision: 2,
    previous: contract,
  };
  assert.equal(recordDigest(first), contract);
  assert.deepEqual(await checkContract(store, first, []), { outcome: 'bound', digest: contract });
  await storeContract(store, second, []);
  assert.equal((await check(repository)).status, 'checked');
  // The choice names revision 1: it is superseded; revision 2 is bound.
  assert.deepEqual(await checkContract(store, first, []), {
    outcome: 'refused',
    reason: 'contract_superseded',
  });
  assert.deepEqual(await checkContract(store, second, []), {
    outcome: 'bound',
    digest: recordDigest(second),
  });
});

test('a later blocking round at the same head is in the published store and decides', async (t) => {
  const { repository, verdicts, pair } = await world(t);
  const before = await check(repository);
  // Round 1 approves (written by the world). Round 2 at the same head requests changes.
  await verdicts.add(verdict({ ...pair, round: 2, line: 'VERDICT: REQUEST_CHANGES' }));
  const after = await check(repository);
  const verdictTip = (answer: PublishedAnswer) =>
    tipsOf(answer).find((tip) => tip.ref === governanceRefs.verdict)!.commit;
  assert.notEqual(verdictTip(after), verdictTip(before));
  assert.equal(after.status === 'checked' && after.counts[governanceRefs.verdict], 2);
  // The records of the published store, judged: the highest round alone decides.
  const judged = async () => {
    const stored = await gitGovernanceStore(repository.git, 'verdict').list();
    return judgeDelivery(
      {
        subject: { ...subject, base: repository.base, head: repository.head },
        changed: ['src/a.ts'],
        contract: { digest: 'c'.repeat(64), head: contractHead(), authorized: true },
        verify: greenVerify,
        verdicts: stored.map((entry) => ({
          ...entry,
          validity: { status: 'effective' as const },
          standing: strict,
        })),
        results: [],
        acceptances: [],
        landing: { headTree, images: [] },
      },
      configOf({ required: [{ role: 'review', paths: 'repository' }] }),
    );
  };
  assert.ok((await judged()).reasons.some((reason) => reason.code === 'changes_requested'));
  // Twin: round 1 alone gives no such reason.
  repository.run('update-ref', governanceRefs.verdict, verdictTip(before)!);
  assert.ok(!(await judged()).reasons.some((reason) => reason.code === 'changes_requested'));
});

test('growth: a recorded tip that is the current tip or an ancestor passes; a removed or rewound store is named', async (t) => {
  const { repository, verdicts, pair } = await world(t);
  const recorded = recordTipsOf(repositoryName, tipsOf(await check(repository)));
  // The record tips read back through their exact reader.
  assert.deepEqual(parseRecordTips(canonicalRecordTipsText(recorded)), recorded);
  assert.deepEqual(
    recorded.tips.map((tip) => tip.ref),
    allowList,
  );
  assert.deepEqual(
    await checkGrowth(repository.git, recorded, tipsOf(await check(repository))),
    [],
  );
  // Grown: a later round.
  await verdicts.add(verdict({ ...pair, round: 2 }));
  const grown = tipsOf(await check(repository));
  assert.deepEqual(await checkGrowth(repository.git, recorded, grown), []);
  // Rewound: the verdict store back before the recorded tip.
  const recordedVerdicts = recorded.tips.find((tip) => tip.ref === governanceRefs.verdict)!.commit;
  const empty = git(repository, ['mktree'], '');
  const older = git(
    repository,
    ['commit-tree', empty, '-m', 'temrax verdict'],
    undefined,
    storeIdentity,
  );
  repository.run('update-ref', governanceRefs.verdict, older);
  assert.deepEqual(await checkGrowth(repository.git, recorded, tipsOf(await check(repository))), [
    {
      ref: governanceRefs.verdict,
      reason: 'store_rewound',
      recorded: recordedVerdicts,
      current: older,
    },
  ]);
  // Removed: the results ref deleted.
  repository.run('update-ref', governanceRefs.verdict, recordedVerdicts);
  repository.run('update-ref', '-d', governanceRefs['role-result']);
  assert.deepEqual(
    (await checkGrowth(repository.git, recorded, tipsOf(await check(repository)))).map(
      (finding) => [finding.ref, finding.reason],
    ),
    [[governanceRefs['role-result'], 'store_removed']],
  );
  // A recorded tip the repository does not hold is no ancestor.
  const unknown = { ...recorded, tips: [{ ref: governanceRefs.verdict, commit: 'f'.repeat(40) }] };
  assert.deepEqual(
    (await checkGrowth(repository.git, unknown, tipsOf(await check(repository)))).map(
      (finding) => finding.reason,
    ),
    ['store_rewound'],
  );
});

test('a Git failure while a store is read is git_failed, named by its ref', async (t) => {
  const { repository } = await world(t);
  // The tree of the results store's tip goes missing: Git cannot list it.
  const tip = repository.run('rev-parse', governanceRefs['role-result']);
  const tree = repository.run('rev-parse', `${tip}^{tree}`);
  const objects = repository.run('rev-parse', '--git-path', 'objects');
  rmSync(join(repository.git.repository, objects, tree.slice(0, 2), tree.slice(2)));
  refusedWith(await check(repository), 'git_failed', governanceRefs['role-result']);
});

test('the approval store is published whole: another message or a record of another kind refuses it; its twin reads', async (t) => {
  const { repository } = await world(t);
  // The twin: the store as written, in its form, with a record of a kind it holds.
  const answer = await check(repository);
  assert.equal(answer.status, 'checked', JSON.stringify(answer));
  assert.equal(answer.status === 'checked' && answer.counts['refs/temrax/approvals'], 1);
  // A commit with another store's message on the approval store.
  const foreign = gateRepository(t);
  await storeContract({ ...foreign.git, ref: contracts }, contractHead(), ['Owner-One']);
  plantInStoreForm(foreign, 'refs/temrax/approvals', 'temrax verdict', [
    canonicalText(contractHead()),
  ]);
  refusedWith(await check(foreign), 'store_refused', 'refs/temrax/approvals');
  // A record of a kind the approval store does not hold, in its store form.
  const other = gateRepository(t);
  await storeContract({ ...other.git, ref: contracts }, contractHead(), ['Owner-One']);
  const text = canonicalGovernanceText(verdict({ base: other.base, head: other.head }));
  plantInStoreForm(other, 'refs/temrax/approvals', approvalStoreMessage, [text]);
  const refused = await check(other);
  refusedWith(refused, 'store_refused', 'refs/temrax/approvals');
  assert.equal(
    refused.status === 'refused' && refused.reason.detail['reason'],
    'record_unreadable',
  );
});

test('a configuration of version 6 publishes the refs of version 5; version 4 publishes nothing', () => {
  assert.deepEqual(publishedRefs(configOf({ version: 6 })), publishedRefs(configOf()));
  assert.throws(() => publishedRefs(configOf({ version: 4 })));
});

test('concurrent store check keeps deterministic sorted-ref refusal and safe afterChoice reuse', async (t) => {
  const { repository, contract } = await world(t);
  // 1. Concurrent check with afterChoice reuses contracts when unchanged, and re-reads if contracts move.
  const written = await writeContractChoice(repository.git, configOf(), {
    repository: repositoryName,
    pullRequest: 7,
    head: repository.head,
    contract,
  });
  assert.equal(written.status, 'written');
  const checked = await checkPublishedRecords(repository.git, configOf(), repositoryName, {
    afterChoice: written,
  });
  assert.equal(checked.status, 'checked');
  // Replacing the contract ref with a symbolic ref pointing to the exact same tip must still refuse
  // (afterChoice reuse must require a direct ref and never mask readStoreTip's symref refusal).
  const contractsTip = repository.run('rev-parse', contracts);
  repository.run('update-ref', 'refs/heads/contracts-alias', contractsTip);
  repository.run('symbolic-ref', contracts, 'refs/heads/contracts-alias');
  refusedWith(
    await checkPublishedRecords(repository.git, configOf(), repositoryName, {
      afterChoice: written,
    }),
    'store_refused',
    contracts,
  );
  repository.run('update-ref', '--no-deref', '-d', contracts);
  repository.run('update-ref', contracts, contractsTip);
  // Break contracts after writeContractChoice: afterChoice must NOT mask the moved/broken ref.
  plantInStoreForm(repository, contracts, 'temrax verdict', [canonicalText(contractHead())]);
  refusedWith(
    await checkPublishedRecords(repository.git, configOf(), repositoryName, {
      afterChoice: written,
    }),
    'store_refused',
    contracts,
  );
  // 2. When two stores are both broken simultaneously, sorted-ref order decides deterministically.
  plantInStoreForm(repository, 'refs/temrax/approvals', 'temrax verdict', [
    canonicalText(contractHead()),
  ]);
  refusedWith(await check(repository), 'store_refused', 'refs/temrax/approvals');
});
