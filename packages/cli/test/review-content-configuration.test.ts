// Verdicts under another order, reviewer or profile. The oracle: support/review-content.ts.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeCommit } from '@temrax/vcs-github';
import { gitGovernanceStore, recordDigest, repositoryHead, storeContract } from '@temrax/verify';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { CONFIG } from './support/review-platform.ts';
import { gitPath } from './support/world.ts';
import { source, patch, review, decide } from './support/review-content.ts';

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
