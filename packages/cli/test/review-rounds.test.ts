// Which review rounds a change is charged for. The permission for one more is in
// review-rounds-permission.test.ts, the oracle in support/review-rounds.ts.
import assert from 'node:assert/strict';
import test from 'node:test';
import { judgeGate } from '@temrax/gate';
import { pairViews } from '../src/gate-views.ts';
import { placesOf } from '../src/places.ts';
import { recordDigest, repositoryHead, gitGovernanceStore } from '@temrax/verify';
import { mergeCommit } from '@temrax/vcs-github';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { CONFIG, NAME, onPlatform } from './support/review-platform.ts';
import { gitPath } from './support/world.ts';
import { file, other, dependency, edit, author, setup } from './support/review-rounds.ts';

test('review counts changes across Git movements and a replacement, then spends one narrow round', async (t) => {
  const { p, read, records, invoke, check, exhausted, state } = setup(t);
  await check(1, 1);
  const first = p.head;
  p.head = read(...author, 'commit-tree', first + '^{tree}', '-p', first, '-m', 'unchanged');
  assert.equal((await invoke('run', EXIT.passed)).status, 'current');
  p.tip = p.commitOn(p.tip, { 'elsewhere.txt': 'unrelated' });
  read('checkout', '--quiet', '--detach', p.tip);
  read(...author, 'cherry-pick', first);
  p.head = read('rev-parse', 'HEAD');
  assert.equal((await invoke('run', EXIT.passed)).status, 'current');
  assert.equal(p.api.requests, 1);
  p.tip = p.commitOn(p.tip, { 'elsewhere.txt': 'a second unrelated edit' });
  const disjoint = await mergeCommit(
    { repository: p.world.repository, git: gitPath() },
    p.tip,
    p.head,
  );
  assert.ok('commit' in disjoint);
  p.head = disjoint.commit;
  assert.equal((await invoke('run', EXIT.passed)).status, 'current');
  assert.equal(p.api.requests, 1);
  p.tip = p.commitOn(p.tip, { [dependency]: 'export const y = 1;\n' });
  const merged = await mergeCommit(
    { repository: p.world.repository, git: gitPath() },
    p.tip,
    p.head,
  );
  assert.ok('commit' in merged);
  p.head = merged.commit;
  await check(2, 2);
  const old = p.head;
  p.head = p.commitOn(old, edit(2));
  await check(3, 3);
  const second = p.head;
  p.head = old;
  assert.equal((await invoke('status', EXIT.passed)).plan.reason.code, 'rounds_exhausted');
  await exhausted();
  state.number = 8;
  p.head = second;
  await check(4, 1);
  p.head = p.commitOn(second, edit(3));
  assert.equal((await invoke('status', EXIT.passed)).plan.reason.code, 'rounds_exhausted');
  await exhausted();
  assert.deepEqual(records(), []);
  const third = p.head;
  state.number = 9;
  p.head = p.commitOn(p.tip, { [other]: 'export const z = 1;\n' });
  await check(5, 1);
  state.number = 8;
  p.head = third;
  await invoke('authorize', EXIT.passed);
  for (const word of ['#8', 'code-review', 'review', file]) assert.ok(state.shown.includes(word));
  for (let i = 0; i < 2; i++) {
    const plan = (await invoke('status', EXIT.passed)).plan;
    assert.equal(plan.shortCheck, true);
    assert.deepEqual(plan.delta, [file]);
  }
  assert.equal(records().length, 1);
  assert.equal(p.api.requests, 5);
  state.expectClaim = true;
  p.api.answer =
    'VERDICT: REQUEST_CHANGES\nFINDING: major | in-scope | T1 | x.ts:1 | wrong value | fix';
  const result = await invoke('run', EXIT.domainBlocked);
  assert.deepEqual(result.reasons, ['changes_required']);
  assert.equal(result.record.round, 2);
  assert.equal(p.api.requests, 6);
  assert.equal(records().length, 2);
  assert.equal(p.verdicts().length, 6);
  p.head = p.commitOn(third, edit(4));
  await exhausted();
  await invoke('authorize', EXIT.domainBlocked);
  assert.equal(records().length, 2);
  state.number = 11;
  await exhausted();
  await invoke('authorize', EXIT.domainBlocked);
  assert.equal(records().length, 2);
  state.number = 10;
  state.expectClaim = false;
  p.api.answer = 'VERDICT: APPROVE';
  p.tip = second;
  p.head = p.commitOn(second, edit(4));
  await check(7, 1);
});

test('a correction outside the judged files reopens a red verdict for one unit each', async (t) => {
  const { p, state, read, records, invoke, check, exhausted, config } = setup(t);
  const note = 'docs/note.md';
  const finding = '\nFINDING: major | docs/note.md:1 | wrong statement';
  const repo = { repository: p.world.repository, git: gitPath() };
  const decide = async () => {
    const merged = await mergeCommit(repo, p.tip, p.head);
    assert.ok('commit' in merged);
    const answer = await judgeGate({
      git: repo,
      subject: {
        repository: NAME,
        pullRequest: 7,
        base: p.tip,
        head: p.head,
        merge: merged.commit,
      },
      contract: recordDigest(repositoryHead()),
      green: null,
      verification: null,
      viewOf: pairViews(p.host, placesOf(p.world.home), repo),
    });
    assert.equal(answer.status, 'decided', JSON.stringify(answer));
    return answer.decision;
  };
  const blocked = async (digest: string) => {
    const { inputs, reasons } = await decide();
    assert.deepEqual(inputs.verdicts, []);
    const own = reasons.filter((reason) => reason.record === digest);
    assert.deepEqual(
      own.map((reason) => reason.code),
      ['changes_requested'],
    );
  };
  const finds = async (round: number, line: string) => {
    p.api.answer = line + finding;
    const answer = await invoke('run', EXIT.domainBlocked);
    assert.equal(answer.status, 'written');
    assert.equal(answer.record.round, round);
    assert.equal(p.api.requests, round);
    return answer.record.digest as string;
  };

  p.head = p.commitOn(p.head, { [note]: 'wrong' });
  const first = await finds(1, 'VERDICT: REQUEST_CHANGES');
  const judged = p.head;
  const same = async () => {
    const answer = await invoke('run', EXIT.domainBlocked);
    assert.deepEqual([answer.status, answer.record.digest], ['current', first]);
    assert.equal(p.api.requests, 1);
  };
  p.head = read(...author, 'commit-tree', judged + '^{tree}', '-p', judged, '-m', 'unchanged');
  await same();
  p.head = judged;
  const land = async (path: string, text: string) => {
    p.tip = p.commitOn(p.tip, { [path]: text });
    const merged = await mergeCommit(repo, p.tip, p.head);
    assert.ok('commit' in merged);
    p.head = merged.commit;
  };
  await land('docs/elsewhere.md', 'unrelated');
  await same();

  p.head = p.commitOn(p.head, { [note]: 'corrected' });
  await blocked(first);
  // The base assigns another reviewer but keeps the first one configured, so round 2 counts.
  const next = { ...config.models.find((model) => model.id === 'sol')!, id: 'next' };
  const assigned = {
    ...config,
    models: [...config.models, next],
    router: { ...config.router, assignments: [{ role: 'code-review', profiles: ['next'] }] },
  };
  await land('temrax.config.json', JSON.stringify(assigned));
  const plan = (await invoke('status', EXIT.passed)).plan;
  assert.deepEqual([plan.status, plan.round, plan.delta], ['review', 2, [note]]);
  // An approving line with a finding of a fix level asks for changes too.
  const second = await finds(2, 'VERDICT: APPROVE');
  await blocked(second);

  const reopened = p.head;
  p.head = p.commitOn(reopened, edit(2));
  await exhausted();
  p.head = p.commitOn(reopened, { [note]: 'corrected twice' });
  const granted = p.head;
  await exhausted();
  state.delta = note;
  await invoke('authorize', EXIT.passed);
  p.head = p.commitOn(granted, { [note]: 'corrected after the permission' });
  await exhausted();
  await invoke('authorize', EXIT.domainBlocked);
  p.head = granted;
  assert.deepEqual((await invoke('status', EXIT.passed)).plan.scope, [`candidate:${note}`]);
  p.api.answer = 'VERDICT: APPROVE';
  state.expectClaim = true;
  await check(3, 3);
  assert.equal(records().length, 2);
  const approved = p.last().record.digest;
  p.head = p.commitOn(p.head, { [note]: 'edited after the approval' });
  const answer = await invoke('run', EXIT.passed);
  assert.deepEqual([answer.status, answer.record.digest], ['current', approved]);
  assert.equal(p.api.requests, 3);
  assert.deepEqual((await decide()).inputs.verdicts, [approved]);
});

test('the fix levels of the base decide whether a verdict reopens, not whether it was charged', async (t) => {
  const { p, config, invoke, exhausted } = setup(t);
  const note = 'docs/note.md';
  const levels = async (...fixLevels: string[]) => {
    const review = { ...config.review, fixLevels };
    p.tip = p.commitOn(p.tip, { 'temrax.config.json': JSON.stringify({ ...config, review }) });
    const merged = await mergeCommit(
      { repository: p.world.repository, git: gitPath() },
      p.tip,
      p.head,
    );
    assert.ok('commit' in merged);
    p.head = merged.commit;
  };
  p.head = p.commitOn(p.head, { [note]: 'wrong' });
  p.api.answer = 'VERDICT: APPROVE\nFINDING: major | docs/note.md:1 | wrong statement';
  await invoke('run', EXIT.domainBlocked);
  await levels('blocker', 'minor');
  p.head = p.commitOn(p.head, { [note]: 'corrected' });
  assert.equal((await invoke('run', EXIT.passed)).status, 'current');
  await levels('blocker', 'major');
  p.api.answer = 'VERDICT: REQUEST_CHANGES';
  const again = await invoke('run', EXIT.domainBlocked);
  assert.deepEqual([again.status, again.record.round], ['written', 2]);
  await levels('blocker', 'minor');
  p.head = p.commitOn(p.head, { [note]: 'corrected twice' });
  await exhausted();
});

test('the limit holds while a withheld configuration on the base names another reviewer effort', async (t) => {
  const withheld = (effort: string) => ({
    ...CONFIG,
    models: CONFIG.models.map((model) => (model.id === 'sol' ? { ...model, effort } : model)),
    security: { ...CONFIG.security, exclude: ['temrax.config.json'] },
    review: { ...CONFIG.review, rounds: 2, required: [{ role: 'code-review', paths: [file] }] },
  });
  const p = onPlatform(t, withheld('medium'));
  const fork = p.commitOn(p.world.base, { [file]: 'export const x = 0;\n' });
  p.head = p.commitOn(fork, { ...edit(1), 'docs/note.md': 'wrong' });
  p.tip = p.commitOn(fork, { 'temrax.config.json': JSON.stringify(withheld('high')) });
  p.api.answer = 'VERDICT: REQUEST_CHANGES';
  const seen = [];
  for (const round of [1, 2, 3]) {
    assert.equal(await run(p.args('run'), p.host), EXIT.domainBlocked, JSON.stringify(p.last()));
    seen.push(p.last().record?.round ?? p.last().reason.code);
    p.head = p.commitOn(p.head, { 'docs/note.md': 'correction ' + round });
  }
  assert.deepEqual(seen, [1, 2, 'rounds_exhausted']);
});

test('pre-key pairs still cost units on this PR and cannot identify another PR', async (t) => {
  const { p, read, invoke, check, state, exhausted } = setup(t);
  await check(1, 1);
  p.head = p.commitOn(p.head, edit(2));
  await check(2, 2);
  await rewriteAsLegacy(p, read);
  p.head = read(...author, 'commit-tree', p.head + '^{tree}', '-p', p.head, '-m', 'same files');
  assert.equal((await invoke('run', EXIT.passed)).status, 'current');
  p.head = p.commitOn(p.head, edit(3));
  await exhausted();
  assert.equal(p.api.requests, 2);
  state.number = 8;
  assert.equal((await invoke('status', EXIT.passed)).plan.round, 1);
  assert.equal(p.api.requests, 2);
});

async function rewriteAsLegacy(
  p: ReturnType<typeof setup>['p'],
  read: ReturnType<typeof setup>['read'],
) {
  const current = p
    .verdicts()
    .sort((a, b) => a.binding.assignment.round - b.binding.assignment.round);
  const name = 'refs/temrax/verdicts';
  // Only this disposable repository changes fixture format.
  read('update-ref', '-d', name, read('rev-parse', name));
  const store = gitGovernanceStore({ repository: p.world.repository, git: gitPath() }, 'verdict');
  for (const record of current) {
    assert.equal(record.schemaVersion, 4);
    const { contentKey: _key, toolRevision: _tool, ...rest } = record;
    await store.add({ ...rest, schemaVersion: 1, team: null });
  }
}

test('returning to a legacy PR cannot import a charge via its reconstructed paths', async (t) => {
  const { p, read, invoke, check, state } = setup(t);
  await check(1, 1);
  await rewriteAsLegacy(p, read);
  state.number = 8;
  p.head = p.commitOn(p.tip, edit(2));
  await check(2, 1);
  state.number = 7;
  p.head = p.commitOn(p.tip, { [other]: 'export const z = 3;\n' });
  const plan = (await invoke('status', EXIT.passed)).plan;
  assert.equal(plan.status, 'review');
  assert.equal(plan.round, 2);
  await check(3, 2);
});
