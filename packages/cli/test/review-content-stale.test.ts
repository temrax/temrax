// What makes a verdict stale or leaves it without credit. The oracle: support/review-content.ts.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ok, platform, pullAnswer } from '../../vcs-github/test/support/world.ts';
import { mergeCommit } from '@temrax/vcs-github';
import { gitGovernanceStore } from '@temrax/verify';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { CONFIG, NAME, onPlatform, PULL } from './support/review-platform.ts';
import { gitPath, RELEASE } from './support/world.ts';
import { source, dependency, patch, author, review, decide } from './support/review-content.ts';

test('an upstream edit to an unprotected import keeps the stored approval', async (t) => {
  const { p, current, digest } = await review(t);
  const record = p.verdicts()[0]!;
  assert.equal(record.schemaVersion, 4);
  assert.deepEqual(
    record.contentKey.imports.map((unit) => unit.path),
    [dependency],
  );
  p.tip = p.commitOn(p.tip, { [dependency]: 'export const y = 4;\n' });
  assert.equal(await run(p.args('status'), p.host), EXIT.passed);
  assert.equal(p.last().plan.status, 'current');
  const merged = await mergeCommit(
    { repository: p.world.repository, git: gitPath() },
    p.tip,
    p.head,
  );
  assert.ok('commit' in merged);
  p.head = merged.commit;
  await current();
  p.head = p.commitOn(p.head, { [dependency]: 'export const y = 5;\n' });
  assert.equal(await run(p.args('status'), p.host), EXIT.passed);
  assert.equal(p.last().plan.status, 'review');
  assert.deepEqual(p.last().plan.delta, [dependency]);
  assert.ok(
    (await decide(p)).reasons.some((r) => r.record === digest && r.code === 'record_stale'),
  );
  assert.equal(p.api.requests, 1);
});

test('restoring an import edited in the approved pair ends the approval', async (t) => {
  const { p, digest } = await review(t, [source], { [dependency]: 'export const y = 3;\n' });
  p.head = p.commitOn(p.head, { [dependency]: 'export const y = 1;\n' });
  assert.ok(
    (await decide(p)).reasons.some((r) => r.record === digest && r.code === 'record_stale'),
  );
});

test('a later push to an unprotected import ends the approval', async (t) => {
  const { p, digest } = await review(t);
  p.head = p.commitOn(p.head, { [dependency]: 'export const y = 4;\n' });
  assert.equal(await run(p.args('status'), p.host), EXIT.passed);
  assert.equal(p.last().plan.status, 'review');
  assert.equal(p.last().plan.round, 2);
  const decision = await decide(p);
  assert.deepEqual(decision.inputs.verdicts, []);
  assert.ok(decision.reasons.some((r) => r.record === digest && r.code === 'record_stale'));
});

for (const added of [true, false]) {
  test('changing an unrelated review path stales the approval, added: ' + added, async (t) => {
    const other = 'z-other.ts';
    const { p, digest } = await review(t, added ? [source] : [source, other]);
    const paths = added ? [source, other] : [source];
    const reviewRules = { ...CONFIG.review, required: [{ role: 'code-review', paths }] };
    p.tip = p.commitOn(p.tip, {
      'temrax.config.json': JSON.stringify({ ...CONFIG, review: reviewRules }),
    });
    const decision = await decide(p);
    assert.ok(decision.reasons.some((r) => r.record === digest && r.code === 'record_stale'));
    assert.equal(await run(p.args('status'), p.host), EXIT.passed);
    assert.equal(p.last().plan.status, 'review');
  });
}

for (const edit of [source, dependency])
  test('changed rules and a new head require integration and a full review: ' + edit, async (t) => {
    const note = 'docs/note.md';
    const { p, digest } = await review(t, [source], { [note]: 'first' });
    const required = [{ role: 'code-review', paths: [source, 'z-other.ts'] }];
    const config = { ...CONFIG, review: { ...CONFIG.review, required, shortCheck: true } };
    p.tip = p.commitOn(p.tip, { 'temrax.config.json': JSON.stringify(config) });
    p.head = p.commitOn(p.head, {
      [edit]:
        edit === source ? patch[source].replace('x = y', 'x = y + 1') : 'export const y = 2;\n',
      [note]: 'second',
    });
    for (const action of ['status', 'run'] as const) {
      assert.equal(await run(p.args(action), p.host), EXIT.refused, JSON.stringify(p.last()));
      assert.equal(p.last().refusal, 'base_moved_in_view');
    }
    assert.equal(p.api.requests, 1);
    assert.equal(p.verdicts().length, 1);
    const merged = await mergeCommit(
      { repository: p.world.repository, git: gitPath() },
      p.tip,
      p.head,
    );
    assert.ok('commit' in merged);
    p.head = merged.commit;
    assert.ok(
      (await decide(p)).reasons.some((r) => r.record === digest && r.code === 'record_stale'),
    );
    assert.equal(await run(p.args('status'), p.host), EXIT.passed, JSON.stringify(p.last()));
    const plan = p.last().plan;
    assert.equal(plan.round, 2);
    assert.equal(plan.shortCheck, false);
    assert.ok(plan.scope.includes('candidate:' + note));
    assert.ok(plan.scope.includes('candidate:' + edit));
    assert.ok(plan.delta.includes(edit));
    assert.equal(await run(p.args('run'), p.host), EXIT.passed, JSON.stringify(p.last()));
    assert.equal(p.api.requests, 2);
    assert.deepEqual((await decide(p)).inputs.verdicts, [p.last().record.digest]);
  });

test('a newly protected import edited on the base stays in the full review', async (t) => {
  const { p } = await review(t);
  const required = [{ role: 'code-review', paths: [source, dependency] }];
  const config = { ...CONFIG, review: { ...CONFIG.review, required, shortCheck: true } };
  p.tip = p.commitOn(p.tip, {
    'temrax.config.json': JSON.stringify(config),
    [dependency]: 'export const y = 42;\n',
  });
  const merged = await mergeCommit(
    { repository: p.world.repository, git: gitPath() },
    p.tip,
    p.head,
  );
  assert.ok('commit' in merged);
  for (const head of [p.head, merged.commit]) {
    p.head = head;
    assert.equal(await run(p.args('status'), p.host), EXIT.passed, JSON.stringify(p.last()));
    const plan = p.last().plan;
    assert.equal(plan.shortCheck, false);
    assert.ok(plan.delta.includes(dependency));
    assert.ok(plan.scope.includes('candidate:' + dependency));
    assert.ok(plan.scope.includes('candidate:' + source));
  }
  assert.equal(p.api.requests, 1);
});

test('a change to a protected direct import survives neither a merge nor a new head', async (t) => {
  const { p, digest } = await review(t, ['PACKAGES/B/', source]);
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
  p.tip = p.commitOn(p.tip, { [dependency]: 'export const y = 4;\n' });
  const moved = await decide(p);
  assert.deepEqual(moved.inputs.verdicts, []);
  assert.ok(moved.reasons.some((r) => r.record === original.digest && r.code === 'record_stale'));
  p.tip = recorded.binding.base;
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
