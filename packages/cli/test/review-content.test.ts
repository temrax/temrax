// The oracle is Git's topology and the original store entry, never a second implementation
// of the review key. A provider call or a new verdict ref is observable even on a passing exit.
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { judgeGate } from '@temrax/gate';
import { ok, platform, pullAnswer } from '../../vcs-github/test/support/world.ts';
import { mergeCommit } from '@temrax/vcs-github';
import { gitGovernanceStore, recordDigest, repositoryHead, storeContract } from '@temrax/verify';
import { run } from '../src/cli.ts';
import { pairViews } from '../src/gate-views.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { CONFIG, git, NAME, onPlatform, PULL, type Platform } from './support/review-platform.ts';
import { gitPath, RELEASE } from './support/world.ts';

const source = 'packages/a/src/x.ts';
const dependency = 'packages/b/src/y.ts';
const unrelated = 'packages/a/src/other.ts';
const patch = { [source]: "import { y } from '../../b/src/y.ts';\nexport const x = y;\n" };
const author = ['-c', 'user.name=Example', '-c', 'user.email=example@example.invalid'];

async function review(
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

async function decide(p: Platform, fields: Partial<Parameters<typeof judgeGate>[0]> = {}) {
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

for (const operation of ['empty commit', 'rebase', 'merge of main'] as const) {
  test('review keeps its original digest and starts no job after ' + operation, async (t) => {
    const { p, read, current, rebase, forget } = await review(t);
    const head = p.head;
    if (operation === 'empty commit') {
      p.head = read(...author, 'commit-tree', head + '^{tree}', '-p', head, '-m', 'same tree');
    } else {
      p.tip = p.commitOn(p.tip, {
        'package.json': '{}\n',
        'packages/c/src/other.ts': 'export {};\n',
        [unrelated]: 'export const a = 2;\n',
      });
      if (operation === 'rebase') rebase();
      else {
        const merged = await mergeCommit(
          { repository: p.world.repository, git: gitPath() },
          p.tip,
          head,
        );
        assert.ok('commit' in merged);
        p.head = merged.commit;
      }
    }
    assert.notEqual(p.head, head);
    assert.equal(read('diff', '--name-only', p.tip, p.head), source);
    assert.equal(read('rev-parse', head + ':' + source), read('rev-parse', p.head + ':' + source));
    await current();
    if (operation === 'rebase') {
      forget(head);
      await current();
      // An approval never reopens for a file outside the judged list, so its head is not needed.
      p.head = p.commitOn(p.head, { 'docs/note.md': 'added' });
      await current();
    }
  });
}

test('a red review survives a rebase and names the cause once its head is needed and gone', async (t) => {
  const note = 'docs/note.md';
  const { p, digest, current, rebase, forget } = await review(
    t,
    [source],
    { [note]: 'wrong' },
    { red: true },
  );
  const reviewed = p.head;
  p.tip = p.commitOn(p.tip, { 'docs/elsewhere.md': 'unrelated' });
  rebase();
  await current();
  forget(reviewed);
  await current();
  p.head = p.commitOn(p.head, { [note]: 'corrected' });
  for (const action of ['status', 'run'] as const) {
    assert.equal(await run(p.args(action), p.host), EXIT.jobBlocked, JSON.stringify(p.last()));
    assert.equal(p.last().cause, 'git_read_failed');
    if (action === 'status') assert.equal(p.last().plan, null);
    else assert.equal(p.last().status, 'job_blocked');
  }
  assert.equal(p.api.requests, 1);
  assert.equal(p.verdicts().length, 1);
  const decision = await decide(p);
  assert.ok(decision.reasons.some((r) => r.record === digest && r.code === 'changes_requested'));
});

for (const redRound of [true, false])
  test('the latest round wins after a revert, changes requested: ' + redRound, async (t) => {
    const { p, read, digest } = await review(t, [source], {}, { rounds: redRound ? 3 : 2 });
    const approved = p.head;
    p.head = p.commitOn(p.head, { [source]: 'export const x = -1;\n' });
    if (redRound) p.api.answer = 'VERDICT: REQUEST_CHANGES';
    assert.equal(
      await run(p.args('run'), p.host),
      redRound ? EXIT.domainBlocked : EXIT.passed,
      JSON.stringify(p.last()),
    );
    const red = p.last().record.digest;
    p.head = read(...author, 'commit-tree', approved + '^{tree}', '-p', p.head, '-m', 'restore');
    assert.equal(await run(p.args('status'), p.host), EXIT.passed);
    assert.notEqual(p.last().plan.status, 'current');
    const decision = await decide(p);
    assert.deepEqual(decision.inputs.verdicts, []);
    assert.ok(decision.reasons.some((r) => r.record === red && r.code === 'record_stale'));
    assert.equal(
      decision.reasons.some((r) => r.record === digest),
      false,
    );
    if (redRound) {
      assert.ok(decision.reasons.some((r) => r.record === red && r.code === 'changes_requested'));
      assert.equal(p.last().plan.status, 'review');
      assert.equal(p.last().plan.round, 3);
      p.api.answer = 'VERDICT: APPROVE';
      assert.equal(await run(p.args('run'), p.host), EXIT.passed, JSON.stringify(p.last()));
      assert.equal(p.api.requests, 3);
      assert.equal(p.last().record.round, 3);
      assert.deepEqual((await decide(p)).inputs.verdicts, [p.last().record.digest]);
      return;
    }
    assert.equal(await run(p.args('run'), p.host), EXIT.domainBlocked);
    assert.equal(p.last().reason.code, 'rounds_exhausted');
    assert.equal(p.api.requests, 2);
  });

test('a change to a direct import survives neither a merge nor a new head', async (t) => {
  const { p, digest } = await review(t);
  p.tip = p.commitOn(p.tip, { [dependency]: 'export const y = 4;\n' });
  const merged = await mergeCommit(
    { repository: p.world.repository, git: gitPath() },
    p.tip,
    p.head,
  );
  assert.ok('commit' in merged);
  p.head = merged.commit;
  const decision = await decide(p);
  assert.deepEqual(decision.inputs.verdicts, []);
  assert.ok(decision.reasons.some((r) => r.record === digest && r.code === 'record_stale'));
});

test('a changed reviewed path gets a fresh round', async (t) => {
  const { p, digest } = await review(t);
  p.head = p.commitOn(p.head, { [source]: patch[source].replace('x = y', 'x = y + 1') });
  assert.equal(await run(p.args('status'), p.host), EXIT.passed);
  assert.equal(p.last().plan.status, 'review');
  assert.equal(p.last().plan.round, 2);
  assert.deepEqual(p.last().plan.delta, [source]);
  const decision = await decide(p);
  assert.deepEqual(decision.inputs.verdicts, []);
  assert.ok(decision.reasons.some((r) => r.record === digest && r.code === 'record_stale'));
  assert.equal(await run(p.args('run'), p.host), EXIT.passed);
  assert.equal(p.last().record.round, 2);
  assert.equal(p.api.requests, 2);
});

for (const rounds of [1, 2])
  test(
    'adding a withheld required path invalidates a released approval, limit ' + rounds,
    async (t) => {
      const hidden = 'hidden.ts';
      const p = onPlatform(t, {
        ...CONFIG,
        security: { providerData: RELEASE.map((entry) => ({ ...entry, exclude: [hidden] })) },
        review: {
          ...CONFIG.review,
          rounds,
          required: [{ role: 'code-review', paths: 'repository' }],
        },
      });

      const args = p.args('run');
      assert.equal(await run(args, p.host), EXIT.passed, JSON.stringify(p.last()));
      const digest = p.last().record.digest;
      assert.ok(!p.verdicts()[0]!.binding.view.paths.includes(hidden));
      p.head = p.commitOn(p.head, { [hidden]: 'two' });
      assert.equal(await run(p.args('status'), p.host), EXIT.passed);
      if (rounds === 1) {
        assert.equal(p.last().plan.reason.code, 'rounds_exhausted');
        const before = p.api.calls;
        assert.equal(await run(p.args('run'), p.host), EXIT.domainBlocked);
        assert.equal(p.last().reason.code, 'rounds_exhausted');
        assert.equal(p.api.calls, before);
        assert.equal(p.api.requests, 1);
      } else {
        assert.equal(p.last().plan.status, 'review');
        assert.equal(p.last().plan.round, 2);
      }
      assert.ok(
        (await decide(p)).reasons.some((r) => r.code === 'record_stale' && r.record === digest),
      );
    },
  );

test('the gate rebuilds the order and checks declarations and unreadable inputs', async (t) => {
  const order = {
    ...repositoryHead(),
    package: 'initial',
    criteria: [{ id: 'original', tests: ['test/check.ts'] }],
  };
  const { p, digest } = await review(t, [source], {}, { contract: order });
  const git = { repository: p.world.repository, git: gitPath() };
  for (const [label, criteria] of [
    ['label', order.criteria],
    ['criterion', [{ id: 'works', tests: ['test/one.ts'] }]],
  ] as const) {
    const contract = await storeContract(
      { ...git, ref: 'refs/temrax/contracts' },
      { ...repositoryHead(), package: label, criteria },
      [],
    );
    const decision = await decide(p, { contract });
    if (label === 'label') assert.deepEqual(decision.inputs.verdicts, [digest]);
    else assert.ok(decision.reasons.some((r) => r.record === digest && r.code === 'record_stale'));
  }
  const unknown = await decide(p, {
    contract: recordDigest(order),
    viewOf: async () => {
      throw new Error('unreadable');
    },
  });
  assert.ok(unknown.reasons.some((r) => r.record === digest && r.code === 'validity_unknown'));
  const v = p.verdicts()[0]!;
  const { family, model } = v.profile.used;
  for (const kind of ['author', 'co-author', 'writer'] as const) {
    const answer = await decide(p, {
      contract: recordDigest(order),
      authors: { candidate: p.head, entries: [{ kind, family, model }] },
    });
    assert.ok(answer.reasons.some((r) => r.record === digest && r.code === 'family_ineligible'));
  }
  await gitGovernanceStore(git, 'verdict').add({
    ...v,
    binding: {
      ...v.binding,
      assignment: { round: 1, role: 'another' },
      authors: [...v.binding.authors, { kind: 'co-author', family, model }],
    },
  });
  const again = p.world.file('same-order.json', JSON.stringify(order));
  assert.equal(await run(p.args('status', ['--contract', again]), p.host), EXIT.refused);
  assert.equal(p.api.requests, 1);
  const conflict = await decide(p, { contract: recordDigest(order) });
  assert.ok(conflict.reasons.some((r) => r.record === digest && r.code === 'family_ineligible'));
});

test('identical trees in another pull request or repository carry no credit', async (t) => {
  const { p } = await review(t);
  const merged = await mergeCommit(
    { git: gitPath(), repository: p.world.repository },
    p.tip,
    p.head,
  );
  assert.ok('commit' in merged);
  for (const [repository, pullRequest] of [
    ['example-org/second', PULL],
    [NAME, PULL + 1],
  ] as const) {
    const args = p.args('status');
    args[args.indexOf('--pull-request') + 1] = String(pullRequest);
    args[args.indexOf('--repository-name') + 1] = repository;
    const other = platform({
      read: () =>
        ok(
          pullAnswer({
            number: pullRequest,
            headRefOid: p.head,
            baseRef: { target: { oid: p.tip } },
          }),
        ),
    });
    assert.equal(
      await run(args, { ...p.host, github: () => other.runner }),
      EXIT.passed,
      JSON.stringify(p.last()),
    );
    assert.equal(p.last().plan.status, 'review');
    assert.equal(p.last().plan.round, 1);
    assert.deepEqual(p.last().records, []);
    const result = await decide(p, {
      subject: { repository, pullRequest, base: p.tip, head: p.head, merge: merged.commit },
    });
    assert.deepEqual(result.inputs.verdicts, []);
    assert.ok(
      result.reasons.some((reason) => reason.code === 'assignment_missing'),
      JSON.stringify(result.reasons),
    );
  }
});

test('a legacy verdict needs its original pair as well as matching current content', async (t) => {
  const { p, read } = await review(t);
  const recorded = p.verdicts()[0]!;
  assert.equal(recorded.schemaVersion, 4);
  const { toolRevision: _version, contentKey: _key, ...old } = recorded;
  const store = gitGovernanceStore({ repository: p.world.repository, git: gitPath() }, 'verdict');
  const legacy = (round: number, head: string) =>
    store.add({
      ...old,
      schemaVersion: 1,
      team: null,
      binding: { ...old.binding, head, assignment: { ...old.binding.assignment, round } },
    });
  const original = await legacy(2, p.head);
  p.head = read(...author, 'commit-tree', p.head + '^{tree}', '-p', p.head, '-m', 'same files');
  const counted = await decide(p);
  assert.deepEqual(counted.inputs.verdicts, [original.digest], JSON.stringify(counted.reasons));
  const thin = await decide(p, { viewOf: async () => old.binding.view });
  assert.deepEqual(thin.inputs.verdicts, []);
  assert.ok(
    thin.reasons.some((r) => r.record === original.digest && r.code === 'validity_unknown'),
  );
  p.head = p.commitOn(p.head, { [source]: 'export const x=7;' });
  const stale = await decide(p);
  assert.deepEqual(stale.inputs.verdicts, []);
  assert.ok(stale.reasons.some((r) => r.record === original.digest && r.code === 'record_stale'));
  const missing = await legacy(3, 'e'.repeat(p.head.length));
  const unavailable = await decide(p);
  assert.deepEqual(unavailable.inputs.verdicts, []);
  assert.ok(
    unavailable.reasons.some((r) => r.record === missing.digest && r.code === 'validity_unknown'),
  );
});

test('a broader required list on the base brings a previously incidental doc into scope', async (t) => {
  const doc = 'docs/design.md';
  const { p, digest } = await review(t, [source], { [doc]: 'description' });
  const config = {
    ...CONFIG,
    review: { ...CONFIG.review, required: [{ role: 'code-review', paths: ['docs/', source] }] },
  };
  p.tip = p.commitOn(p.tip, { 'temrax.config.json': JSON.stringify(config) });
  const current = await decide(p);
  assert.deepEqual(current.inputs.verdicts, []);
  assert.ok(
    current.reasons.some((r) => r.code === 'record_stale' && r.record === digest),
    JSON.stringify(current.reasons),
  );
});

test('the gate retains an earlier author conflict only for matching work', async (t) => {
  const { p, digest } = await review(t);
  const original = p.verdicts()[0]!;
  assert.equal(original.schemaVersion, 4);
  const store = gitGovernanceStore({ repository: p.world.repository, git: gitPath() }, 'verdict');
  const { family, model } = original.profile.used;
  const conflict = {
    ...original,
    binding: {
      ...original.binding,
      authors: [...original.binding.authors, { kind: 'co-author' as const, family, model }],
      assignment: { round: 2, role: 'review-sibling' },
    },
  };
  const key = original.contentKey;
  await store.add({
    ...conflict,
    contentKey: {
      ...key,
      judged: key.judged.map((unit) => ({ ...unit, candidate: 'b'.repeat(64) })),
    },
  });
  assert.deepEqual((await decide(p)).inputs.verdicts, [digest]);
  const addRound = (round: number, withConflict: boolean) =>
    store.add({
      ...original,
      binding: {
        ...(withConflict ? conflict : original).binding,
        assignment: { ...original.binding.assignment, round },
      },
    });
  await addRound(2, true);
  const latest = await addRound(3, false);
  const blocked = await decide(p);
  assert.deepEqual(blocked.inputs.verdicts, []);
  assert.ok(
    blocked.reasons.some((r) => r.code === 'family_ineligible' && r.record === latest.digest),
  );
});

const retired = JSON.stringify({
  ...CONFIG,
  models: CONFIG.models.map((model) => (model.id === 'sol' ? { ...model, id: 'next' } : model)),
  router: { ...CONFIG.router, assignments: [{ role: 'code-review', profiles: ['next'] }] },
  review: { ...CONFIG.review, required: [{ role: 'code-review', paths: [source] }] },
});

test('a red refresh by a new reviewer survives the merge of its base and costs nothing later', async (t) => {
  const note = 'docs/note.md';
  const { p } = await review(t, [source], { [note]: 'wrong' }, { red: true });
  p.tip = p.commitOn(p.tip, { 'temrax.config.json': retired });
  assert.equal(await run(p.args('run'), p.host), EXIT.domainBlocked, JSON.stringify(p.last()));
  const { digest } = p.last().record;
  const refresh = p.verdicts().find((v) => v.binding.assignment.round === 2)!;
  assert.deepEqual([refresh.binding.base, refresh.binding.head], [p.tip, p.head]);
  const merged = await mergeCommit(
    { repository: p.world.repository, git: gitPath() },
    p.tip,
    p.head,
  );
  assert.ok('commit' in merged);
  p.head = merged.commit;
  assert.equal(await run(p.args('status'), p.host), EXIT.passed);
  assert.deepEqual([p.last().plan.status, p.last().plan.digest], ['current', digest]);
  // Only the first assessment was charged, so the correction is the second of two units.
  p.head = p.commitOn(p.head, { [note]: 'corrected' });
  assert.equal(await run(p.args('status'), p.host), EXIT.passed);
  const { status, round, delta } = p.last().plan;
  assert.deepEqual([status, round, delta], ['review', 3, [note]]);
});

test('retiring a reviewer ID stales the verdict and admits the replacement', async (t) => {
  const { p, digest } = await review(t);
  p.tip = p.commitOn(p.tip, { 'temrax.config.json': retired });
  const current = await decide(p);
  assert.ok(
    current.reasons.some((r) => r.code === 'record_stale' && r.record === digest),
    JSON.stringify(current.reasons),
  );
  assert.equal(await run(p.args('status'), p.host), EXIT.passed, JSON.stringify(p.last()));
  assert.equal(p.last().plan.round, 2);
  assert.equal(await run(p.args('run'), p.host), EXIT.passed, JSON.stringify(p.last()));
  assert.equal(p.api.requests, 2);
  assert.deepEqual((await decide(p)).inputs.verdicts, [p.last().record.digest]);
});

for (const integrated of [false, true])
  test('retired profile and changed head, base integrated: ' + integrated, async (t) => {
    const { p } = await review(t, ['packages/a/src/']);
    const config = {
      ...CONFIG,
      models: CONFIG.models.map((model) => (model.id === 'sol' ? { ...model, id: 'next' } : model)),
      router: { ...CONFIG.router, assignments: [{ role: 'code-review', profiles: ['next'] }] },
      review: {
        ...CONFIG.review,
        shortCheck: true,
        required: [{ role: 'code-review', paths: ['packages/a/src/'] }],
      },
    };
    const extra = 'packages/a/src/extra.ts';
    p.tip = p.commitOn(p.tip, { 'temrax.config.json': JSON.stringify(config) });
    p.head = p.commitOn(p.head, {
      [source]: patch[source].replace('x = y', 'x = y + 1'),
      [extra]: 'export const extra = 1;\n',
    });
    if (!integrated) {
      for (const action of ['status', 'run'] as const) {
        assert.equal(await run(p.args(action), p.host), EXIT.refused, JSON.stringify(p.last()));
        assert.equal(p.last().refusal, 'base_moved_in_view');
      }
      assert.equal(p.api.requests, 1);
      assert.equal(p.verdicts().length, 1);
      return;
    }
    const merged = await mergeCommit(
      { git: gitPath(), repository: p.world.repository },
      p.tip,
      p.head,
    );
    assert.ok('commit' in merged);
    p.head = merged.commit;
    assert.equal(await run(p.args('status'), p.host), EXIT.passed, JSON.stringify(p.last()));
    const plan = p.last().plan;
    assert.equal(plan.round, 2);
    assert.equal(plan.shortCheck, false);
    assert.deepEqual(
      plan.scope,
      ['base:' + source, 'candidate:' + extra, 'candidate:' + source].sort(),
    );
    assert.equal(await run(p.args('run'), p.host), EXIT.passed, JSON.stringify(p.last()));
    assert.equal(p.api.requests, 2);
    assert.deepEqual((await decide(p)).inputs.verdicts, [p.last().record.digest]);
  });
