import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { join } from 'node:path';
import { writeFileSync, unlinkSync } from 'node:fs';
import { judgeGate } from '@temrax/gate';
import { mergeCommit } from '@temrax/vcs-github';
import { recordDigest, repositoryHead } from '@temrax/verify';
import { run } from '../src/cli.ts';
import { decisionSummary } from '../src/gate.ts';
import { pairViews } from '../src/gate-views.ts';
import { placesOf } from '../src/places.ts';
import { gitPath } from './support/world.ts';
import { EXIT } from '../src/outcome.ts';
import { author, decide } from './support/review-content.ts';
import { CONFIG, git, onPlatform, NAME, PULL } from './support/review-platform.ts';

const one = 'Criterion sum: the order total => 2';
const two = 'Criterion code: the response code => ok';

function scenario(t: TestContext) {
  const p = onPlatform(t, {
    ...CONFIG,
    review: { ...CONFIG.review, required: [{ role: 'code-review', paths: ['example.ts'] }] },
  });
  const commit = (parent: string, message: string) =>
    git(p.world.repository, [
      ...author,
      'commit-tree',
      parent + '^{tree}',
      '-p',
      parent,
      '-m',
      message,
    ]);
  return { p, commit };
}

test('the gate reads the current criteria itself, including additions, changes and withdrawals', async (t) => {
  const { p, commit } = scenario(t);
  const work = p.head;
  p.head = commit(work, one + '\n' + two);
  assert.equal(await run(p.args('run'), p.host), EXIT.passed, JSON.stringify(p.last()));
  const digest = git(p.world.repository, ['ls-tree', '--name-only', 'refs/temrax/verdicts']);
  assert.match(digest, /^[0-9a-f]{64}$/u);
  assert.deepEqual((await decide(p)).inputs.verdicts, [digest]);
  const reversed = commit(work, two + '\n' + one);
  p.head = reversed;
  assert.deepEqual((await decide(p)).inputs.verdicts, [digest]);
  for (const message of [
    one + '0',
    'Criterion sum dropped: no longer needed',
    'Criterion price: price in cents => 5',
    'Criterion sum: another description => 2',
  ]) {
    p.head = commit(reversed, message);
    const decision = await decide(p);
    assert.ok(
      decision.reasons.some((r) => r.record === digest && r.code === 'record_stale'),
      message,
    );
    assert.deepEqual(decision.inputs.verdicts, []);
  }
  assert.equal(p.api.requests, 1);
});

test('a reworded criterion costs a round even when the files stay put', async (t) => {
  const { p, commit } = scenario(t);
  p.head = commit(p.head, one);
  p.api.answer = 'VERDICT: REQUEST_CHANGES';
  for (const message of [one, 'Criterion sum: the new total => 2']) {
    p.head = commit(p.head, message);
    assert.equal(await run(p.args('run'), p.host), EXIT.domainBlocked, JSON.stringify(p.last()));
    assert.equal(p.last().status, 'written');
    assert.equal(await run(p.args('run'), p.host), EXIT.domainBlocked);
    assert.equal(p.last().status, 'current');
  }
  p.head = commit(p.head, 'Criterion sum: third description => 2');
  assert.equal(await run(p.args('run'), p.host), EXIT.domainBlocked);
  assert.equal(p.last().reason.code, 'rounds_exhausted');
  assert.equal(p.api.requests, 2);
});

async function gateSummary(p: ReturnType<typeof scenario>['p']) {
  const repo = { git: gitPath(), repository: p.world.repository };
  const merged = await mergeCommit(repo, p.tip, p.head);
  assert.ok('commit' in merged);
  const result = await judgeGate({
    git: repo,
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
    viewOf: pairViews(p.host, placesOf(p.world.home), repo),
  });
  assert.equal(result.status, 'decided', JSON.stringify(result));
  return decisionSummary(result);
}

test('a matching approval without criteria still works in a shallow clone', async (t) => {
  const { p, commit } = scenario(t);
  p.tip = p.commitOn(p.tip, { 'intro.txt': 'base\n' });
  p.head = p.commitOn(p.tip, { 'example.ts': 'export const result = 12;\n' });
  assert.equal(await run(p.args('run'), p.host), EXIT.passed);
  const digest = p.last().record.digest;
  const shallow = join(git(p.world.repository, ['rev-parse', '--absolute-git-dir']), 'shallow');
  writeFileSync(shallow, p.tip + '\n');
  assert.deepEqual((await decide(p)).inputs.verdicts, [digest]);
  assert.equal(await run(p.args('run'), p.host), EXIT.passed);
  assert.equal(p.last().status, 'current');
  const expected =
    'This clone holds only a part of the history. Run "git fetch --unshallow" (in a workflow: fetch-depth: 0), then the same command again.';
  const original = p.head;
  for (const head of [
    p.commitOn(original, { 'example.ts': 'export const result = 10;\n' }),
    commit(original, one),
  ]) {
    p.head = head;
    const answer = await gateSummary(p);
    assert.ok(answer.reasons.some((r) => r.code === 'validity_unknown' && r.record === digest));
    assert.equal(answer.message, expected);
    assert.equal(await run(p.args('run'), p.host), EXIT.refused);
    assert.equal(p.last().message, expected);
  }
  unlinkSync(shallow);
  const complete = await gateSummary(p);
  assert.ok(complete.reasons.some((r) => r.code === 'record_stale' && r.record === digest));
  assert.notEqual(complete.message, expected);
  assert.equal(p.api.requests, 1);
});
