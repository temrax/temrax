// A verdict follows its content through Git: moves, reverts and the latest round. What makes it
// stale is in review-content-stale.test.ts, a changed order or configuration in
// review-content-configuration.test.ts. The oracle: support/review-content.ts.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeCommit } from '@temrax/vcs-github';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { gitPath } from './support/world.ts';
import { source, unrelated, author, review, decide } from './support/review-content.ts';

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
