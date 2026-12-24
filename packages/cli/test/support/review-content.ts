// The world of review-content.test.ts, review-content-stale.test.ts and
// review-content-configuration.test.ts. The oracle is Git's topology and the original store entry,
// never a second implementation of the review key. A provider call or a new verdict ref is
// observable even on a passing exit.
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { judgeGate } from '@temrax/gate';
import { mergeCommit } from '@temrax/vcs-github';
import { recordDigest, repositoryHead, storeContract } from '@temrax/verify';
import { run } from '../../src/cli.ts';
import { pairViews } from '../../src/gate-views.ts';
import { EXIT } from '../../src/outcome.ts';
import { placesOf } from '../../src/places.ts';
import { CONFIG, git, NAME, onPlatform, PULL, type Platform } from './review-platform.ts';
import { gitPath } from './world.ts';

export const source = 'packages/a/src/x.ts';
export const dependency = 'packages/b/src/y.ts';
export const unrelated = 'packages/a/src/other.ts';
export const patch = { [source]: "import { y } from '../../b/src/y.ts';\nexport const x = y;\n" };
export const author = ['-c', 'user.name=Example', '-c', 'user.email=example@example.invalid'];

export async function review(
  t: TestContext,
  paths: string[] = [source],
  extra: Record<string, string> = {},
  options: { rounds?: number; contract?: ReturnType<typeof repositoryHead>; red?: boolean } = {},
) {
  const p = onPlatform(t, {
    ...CONFIG,
    review: {
      ...CONFIG.review,
      rounds: options.rounds ?? 2,
      required: [{ role: 'code-review', paths }],
    },
  });
  p.tip = p.commitOn(p.world.base, {
    [source]: 'export const x = 0;\n',
    [dependency]: 'export const y = 1;\n',
    [unrelated]: 'export const a = 1;\n',
  });
  p.head = p.commitOn(p.tip, { ...patch, ...extra });
  const contract = options.contract;
  const declared = contract
    ? ['--contract', p.world.file('order.json', JSON.stringify(contract))]
    : [];
  if (contract)
    await storeContract(
      { git: gitPath(), repository: p.world.repository, ref: 'refs/temrax/contracts' },
      contract,
      [],
    );
  if (options.red) p.api.answer = 'VERDICT: REQUEST_CHANGES';
  const exit = options.red ? EXIT.domainBlocked : EXIT.passed;
  assert.equal(await run(p.args('run', declared), p.host), exit, JSON.stringify(p.last()));
  assert.equal(p.last().status, 'written');
  assert.equal(p.api.requests, 1);
  const read = (...args: string[]) => git(p.world.repository, args);
  const tip = () => read('rev-parse', 'refs/temrax/verdicts');
  const original = tip();
  const digest = read('ls-tree', '--name-only', original);
  assert.match(digest, /^[a-f0-9]{64}$/u);
  assert.deepEqual(
    (await decide(p, { contract: recordDigest(contract ?? repositoryHead()) })).inputs.verdicts,
    options.red ? [] : [digest],
  );
  if (contract) {
    assert.equal(await run(p.args('status', declared), p.host), EXIT.passed);
    assert.equal(p.last().plan.status, 'current');
    assert.equal(await run(p.args('status'), p.host), EXIT.passed);
    assert.equal(p.last().plan.status, 'review');
  }
  const refs = () => read('for-each-ref', '--format=%(refname)', 'refs/temrax/');
  const originalRefs = refs();
  const current = async () => {
    assert.equal(await run(p.args('status'), p.host), EXIT.passed);
    assert.equal(p.last().plan.status, 'current');
    assert.equal(p.last().plan.digest, digest);
    assert.equal(await run(p.args('run'), p.host), exit, JSON.stringify(p.last()));
    assert.equal(p.last().status, 'current');
    if (options.red) assert.deepEqual(p.last().reasons, ['changes_required']);
    assert.equal(p.last().record.digest, digest);
    assert.equal(p.last().report.status, 'repeated');
    assert.equal(p.api.requests, 1);
    assert.equal(tip(), original);
    assert.equal(refs(), originalRefs);
    assert.equal(p.verdicts()[0]?.schemaVersion, 4);
    assert.equal(p.verdicts().length, 1);
    const decision = await decide(p);
    assert.deepEqual(
      decision.inputs.verdicts,
      options.red ? [] : [digest],
      JSON.stringify(decision.reasons),
    );
    assert.deepEqual(decision.subject, {
      repository: NAME,
      pullRequest: PULL,
      base: p.tip,
      head: p.head,
      tree: read('rev-parse', p.head + '^{tree}'),
    });
  };
  const rebase = () => {
    read('checkout', '--quiet', '--detach', p.tip);
    read(...author, 'cherry-pick', p.head);
    p.head = read('rev-parse', 'HEAD');
  };
  const forget = (head: string) => {
    // The test repository owns only this disposable branch pointing to the original head.
    read('update-ref', '-d', 'refs/heads/moved-2', head);
    read('reflog', 'expire', '--expire=now', '--all');
    read('prune', '--expire=now');
    assert.equal(
      read('cat-file', '--batch-check', '--batch-all-objects').includes(head + ' commit '),
      false,
    );
  };
  return { p, read, digest, current, rebase, forget };
}

export async function decide(p: Platform, fields: Partial<Parameters<typeof judgeGate>[0]> = {}) {
  const git = { repository: p.world.repository, git: gitPath() };
  const merged = await mergeCommit(git, p.tip, p.head);
  assert.ok('commit' in merged);
  const answer = await judgeGate({
    git,
    subject: {
      repository: NAME,
      pullRequest: PULL,
      base: p.tip,
      head: p.head,
      merge: merged.commit,
    },
    contract: recordDigest(repositoryHead()),
    green: null,
    verification: null,
    viewOf: pairViews(p.host, placesOf(p.world.home), git),
    ...fields,
  });
  assert.equal(answer.status, 'decided', JSON.stringify(answer));
  return answer.decision;
}
