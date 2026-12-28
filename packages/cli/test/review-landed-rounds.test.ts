import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { roundBudget, type RoundWork } from '@temrax/review';
import { ok, platform, pullAnswer } from '../../vcs-github/test/support/world.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { author, file, setup } from './support/review-rounds.ts';

function values(x: number, y: number) {
  return { [file]: `export const x = ${x};\n\nexport const y = ${y};\n` };
}

async function parallel(t: TestContext) {
  const fixture = setup(t);
  const { p, state, check, host, invoke } = fixture;
  const base = p.commitOn(p.tip, values(0, 0));
  p.tip = base;
  p.head = p.commitOn(base, values(0, 1));
  await check(1, 1);
  state.number = 8;
  const reviewed = p.commitOn(base, values(1, 0));
  p.head = reviewed;
  await check(2, 1);

  // #8 lands. #7 keeps its own edit to y on the new base.
  state.number = 7;
  p.tip = reviewed;
  p.head = p.commitOn(p.tip, values(1, 1));
  const merged = {
    number: 8,
    headRefOid: reviewed,
    state: 'MERGED',
    baseRef: { target: { oid: p.tip } },
    mergeCommit: { oid: reviewed, parents: { nodes: [{ oid: base }] } },
  };
  function surface(changes: Record<string, unknown> = {}): Host {
    const peer = platform({ read: () => ok(pullAnswer({ ...merged, ...changes })) });
    return {
      ...host,
      github: (gh) => ({
        run: (args, input, limit) => {
          const runner = args.includes('number=8') ? peer.runner : host.github!(gh);
          return runner.run(args, input, limit);
        },
      }),
    };
  }
  const plan = async (changes?: Record<string, unknown>) =>
    (await invoke('status', EXIT.passed, [], surface(changes))).plan;
  return { ...fixture, base, reviewed, merged, surface, plan };
}

test('a parallel review that landed on the new base leaves the second review available', async (t) => {
  const { p, plan, invoke, surface } = await parallel(t);
  const next = await plan();
  assert.deepEqual([next.status, next.round, next.delta], ['review', 2, [file]]);
  assert.equal(p.api.requests, 2);
  const result = await invoke('run', EXIT.passed, [], surface());
  assert.equal(result.record.round, 2);
  assert.equal(p.api.requests, 3);
  p.head = p.commitOn(p.head, values(1, 2));
  assert.equal((await plan()).reason.code, 'rounds_exhausted');
});

test('only a confirmed landing of the reviewed head on this target and base counts', async (t) => {
  const { p, plan, base, reviewed, merged, read } = await parallel(t);
  const open = { state: 'OPEN', mergeCommit: null };
  const elsewhere = p.commitOn(base, values(2, 0));
  for (const [name, change] of [
    ['open', open],
    ['queued', { ...open, mergeQueueEntry: { id: 'MQE_kwDOExample0001' } }],
    ['closed', { state: 'CLOSED', mergeCommit: null }],
    ['other branch', { baseRefName: 'release' }],
    ['other final head', { headRefOid: elsewhere }],
    ['other pull', { number: 9 }],
    ['missing landing', { mergeCommit: null }],
    ['unknown commit', { mergeCommit: { ...merged.mergeCommit, oid: 'a'.repeat(40) } }],
    ['conflicting queue state', { mergeQueueEntry: { id: 'MQE_kwDOExample0001' } }],
    ['outside the base', { mergeCommit: { ...merged.mergeCommit, oid: elsewhere } }],
  ] as const) {
    assert.equal((await plan(change)).reason.code, 'rounds_exhausted', name);
  }

  // The new base descends from a squash with its own commit ID.
  const squash = read(...author, 'commit-tree', reviewed + '^{tree}', '-p', base, '-m', 'squash');
  p.tip = p.commitOn(squash, { 'README.md': 'later change' });
  p.head = p.commitOn(p.tip, values(1, 1));
  const after = await plan({
    baseRef: { target: { oid: p.tip } },
    mergeCommit: { ...merged.mergeCommit, oid: squash },
  });
  assert.equal(after.round, 2);
  assert.equal(p.api.requests, 2);
});

test('a later landing cannot renew an extra review already spent', async (t) => {
  const { p, invoke, state, surface, records } = await parallel(t);
  const open = surface({ state: 'OPEN', mergeCommit: null });
  await invoke('authorize', EXIT.passed, [], open);
  state.expectClaim = true;
  await invoke('run', EXIT.passed, [], open);
  assert.equal(records().filter((entry) => entry.claim !== null).length, 1);
  p.head = p.commitOn(p.head, values(1, 3));
  const again = await invoke('authorize', EXIT.domainBlocked, [], surface());
  assert.equal(again.reason.code, 'rounds_exhausted');
  assert.equal(state.asked, 1);
});

test('completed work stays in the history linking replacements and grants', () => {
  const x = { path: 'x', base: 'old', candidate: 'one' };
  const y = { path: 'y', base: 'old', candidate: 'two' };
  const work: RoundWork = {
    repository: 'example/project',
    operation: 'review',
    role: 'reader',
    order: 'order',
    pullRequest: 7,
    judged: [x],
  };
  const own = { ...work, digest: 'own' };
  const bridge = { ...work, pullRequest: 8, judged: [x, y], digest: 'bridge' };
  const other = { ...work, pullRequest: 9, judged: [y], digest: 'other' };
  const current = { ...work, judged: [{ ...x, candidate: 'three' }] };
  const before = roundBudget(current, [own, bridge, other]);
  const landed = { ...bridge, landed: true };
  const after = roundBudget(current, [own, landed, other]);
  assert.equal(before.units, 4);
  assert.equal(after.units, 3);
  assert.deepEqual(after.links, before.links);
  assert.deepEqual(after.history, ['own', 'bridge', 'other']);
  assert.deepEqual(after.delta, ['x', 'y']);
  const earlier = { ...bridge, judged: [x], digest: 'earlier' };
  assert.equal(roundBudget(current, [own, earlier, landed]).units, 2);
  const dropped = { ...landed, judged: [y], digest: 'later' };
  assert.equal(roundBudget(current, [own, bridge, dropped]).units, 4);
  const replacement = { ...dropped, order: 'different', judged: [x, y] };
  assert.equal(roundBudget(current, [own, earlier, replacement]).units, 3);
  assert.equal(roundBudget(current, [{ ...own, landed: true }]).units, 2);
});
