// Who can permit one more review round and how it is spent. The count itself is in
// review-rounds.test.ts, the oracle in support/review-rounds.ts.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { judgeGate } from '@temrax/gate';
import { pairViews } from '../src/gate-views.ts';
import { placesOf } from '../src/places.ts';
import { recordDigest, repositoryHead, gitGovernanceStore } from '@temrax/verify';
import { mergeCommit } from '@temrax/vcs-github';
import { EXIT } from '../src/outcome.ts';
import { NAME, git } from './support/review-platform.ts';
import { gitPath } from './support/world.ts';
import { file, other, edit, ref, setup } from './support/review-rounds.ts';

test('terminal grant uses the base list and a failed start still spends it', async (t) => {
  const { p, state, read, records, invoke, check, exhausted, host, config } = setup(t);
  await check(1, 1);
  p.head = p.commitOn(p.head, edit(2));
  await check(2, 2);
  p.head = p.commitOn(p.head, {
    ...edit(3),
    'temrax.config.json': JSON.stringify({
      ...config,
      mergeGovernance: { ...config.mergeGovernance, approvers: ['head-only'] },
    }),
  });
  assert.equal(
    (await invoke('authorize', EXIT.refused, [], { ...host, terminal: () => null })).refusal,
    'terminal_required',
  );
  assert.equal((await invoke('authorize', EXIT.refused, ['--yes'])).refusal, 'invalid_option');
  assert.equal(
    (await invoke('authorize', EXIT.refused, ['--account', 'toy-owner'])).refusal,
    'invalid_option',
  );
  assert.equal(state.asked, 0);
  state.reply = null;
  await invoke('authorize', EXIT.domainBlocked);
  state.reply = 'head-only';
  const refusal = await invoke('authorize', EXIT.domainBlocked);
  assert.equal(refusal.reason.code, 'approver_unlisted');
  assert.ok(!JSON.stringify(refusal).includes(state.reply));
  state.reply = '';
  await invoke('authorize', EXIT.domainBlocked);
  assert.deepEqual(records(), []);
  state.reply = '  Toy-Owner  ';
  state.shown = '';
  await invoke('authorize', EXIT.passed);
  const [grant] = records();
  assert.equal(grant.account, 'Toy-Owner');
  assert.equal(grant.provenance, 'interactive-text-rule');
  assert.equal(grant.repository, NAME);
  assert.equal(grant.role, 'code-review');
  assert.equal(grant.operation, 'review');
  assert.equal(grant.claim, null);
  const calls = state.calls;
  assert.equal(
    (await invoke('run', EXIT.refused, ['--profile', 'claude-author'])).refusal,
    'profile_not_eligible',
  );
  state.invalidPrompt = true;
  const refused = await invoke('run', EXIT.jobBlocked);
  assert.equal(refused.cause, 'request_refused', JSON.stringify(refused));
  // The answer says where the refused text stands, never the text.
  assert.equal(
    refused.message,
    'The prompt file holds a diff header, line 1. Remove it from that file.',
  );
  state.invalidPrompt = false;
  assert.equal(state.calls, calls);
  assert.deepEqual(records(), [grant]);
  const granted = p.head;
  p.head = p.commitOn(p.head, edit(4));
  await exhausted();
  p.head = granted;
  state.expectClaim = true;
  const prior = p.verdicts();
  state.fail = true;
  const started = state.calls;
  await invoke('run', EXIT.jobBlocked);
  assert.ok(state.calls > started);
  assert.deepEqual(p.verdicts(), prior);
  state.fail = false;
  assert.equal(p.api.requests, 2);
  assert.equal(records().length, 2);
  await exhausted();
  await invoke('authorize', EXIT.domainBlocked);
  assert.equal(records().length, 2);
  read('update-ref', ref, p.head);
  await exhausted();
  assert.equal(p.api.requests, 2);
});

test('only a listed personal account can authorize the team follow-up and its red result stands', async (t) => {
  const { p, state, records, invoke, check, exhausted } = setup(t, true, 1);
  state.reply = 'yes';
  await check(1, 1);
  p.head = p.commitOn(p.head, edit(2));
  await exhausted();
  for (const account of ['other', 'automation[bot]']) {
    state.login = account;
    assert.equal((await invoke('authorize', EXIT.domainBlocked)).reason.code, 'approver_unlisted');
    assert.deepEqual(records(), []);
  }
  state.login = 'Toy-Owner';
  await invoke('authorize', EXIT.passed);
  assert.equal(records()[0].account, state.login);
  state.expectClaim = true;
  p.api.answer =
    'VERDICT: REQUEST_CHANGES\nFINDING: major | in-scope | T1 | x.ts:1 | wrong value | fix';
  const result = await invoke('run', EXIT.domainBlocked);
  assert.equal(result.status, 'written');
  assert.deepEqual(result.reasons, ['changes_required']);
  assert.equal(p.api.requests, 2);
  const second = p.verdicts().find((v) => v.binding.assignment.round === 2);
  assert.equal(second?.team?.account, state.login);
  assert.equal(second?.verdictLine, 'VERDICT: REQUEST_CHANGES');
});

test('role budgets span replacements and a team grant requires the acting approver', async (t) => {
  const { p, state, records, invoke, check } = setup(t, true);
  state.role = true;
  p.api.answer = 'finished\nChecks completed.';
  await check(1, 1);
  const reports = gitGovernanceStore(
    { repository: p.world.repository, git: gitPath() },
    'role-result',
  );
  const first = (await reports.list())[0]!.record;
  assert.equal(first.schemaVersion, 4);
  const side = (commit: string) => {
    const row = git(p.world.repository, ['ls-tree', commit, '--', file]);
    const [mode, , id] = row.split(/[ \t]/);
    assert.ok(mode && id);
    return createHash('sha256')
      .update(JSON.stringify([file, mode, id]))
      .digest('hex');
  };
  assert.deepEqual(first.contentKey.judged, [
    { path: file, base: side(p.tip), candidate: side(p.head) },
  ]);
  state.number = 8;
  await check(2, 1);
  state.number = 7;
  const { contentKey: _content, ...legacy } = first;
  await reports.add({
    ...legacy,
    operation: 'qa',
    schemaVersion: 3,
    team: { account: state.login },
  });
  assert.equal((await invoke('status', EXIT.passed)).records.length, 1);
  p.head = p.commitOn(p.head, edit(2));
  await check(3, 2);
  p.head = p.commitOn(p.head, edit(3));
  assert.equal((await invoke('run', EXIT.domainBlocked)).reason.code, 'rounds_exhausted');
  state.number = 8;
  assert.equal((await invoke('status', EXIT.passed)).plan.reason.code, 'rounds_exhausted');
  state.role = false;
  assert.equal((await invoke('status', EXIT.passed)).plan.round, 1);
  state.role = true;
  state.reply = 'toy-owner';
  await invoke('authorize', EXIT.domainBlocked);
  state.reply = 'yes';
  assert.equal((await invoke('authorize', EXIT.domainBlocked)).reason.code, 'approver_unlisted');
  assert.deepEqual(records(), []);
  state.login = 'Toy-Owner';
  await invoke('authorize', EXIT.passed);
  assert.equal(records()[0].account, state.login);
  assert.equal(records()[0].provenance, 'interactive-vcs-account');
  assert.equal(p.api.requests, 3);
});

test('only the changed file is required and an unused permission cannot be replaced', async (t) => {
  const { p, read, state, records, invoke, check, exhausted } = setup(t);
  assert.equal(
    (await invoke('authorize', EXIT.domainBlocked)).reason.code,
    'authorization_unavailable',
  );
  assert.deepEqual(records(), []);
  p.head = p.commitOn(p.head, { [other]: 'export const z = 1;\n' });
  await check(1, 1);
  assert.equal(
    (await invoke('authorize', EXIT.domainBlocked)).reason.code,
    'authorization_unavailable',
  );
  p.head = p.commitOn(p.head, edit(2));
  await check(2, 2);
  p.head = p.commitOn(p.head, edit(3));
  const granted = p.head;
  await invoke('authorize', EXIT.passed);
  const refs = () => read('for-each-ref', '--format=%(refname) %(objectname)', 'refs/temrax/');
  const before = refs();
  for (const changed of [edit(4), { [other]: 'export const z = 2;\n' }]) {
    p.head = p.commitOn(granted, changed);
    await exhausted();
    assert.equal((await invoke('authorize', EXIT.domainBlocked)).reason.code, 'rounds_exhausted');
    assert.equal(refs(), before);
  }
  p.head = granted;
  for (let i = 0; i < 2; i++) {
    const plan = (await invoke('status', EXIT.passed)).plan;
    assert.equal(plan.shortCheck, true);
    assert.deepEqual(plan.scope, ['base:' + file, 'candidate:' + file]);
    assert.equal(refs(), before);
  }
  state.expectClaim = true;
  const beforeCalls = state.calls;
  const different = p.world.file(
    'other-order.json',
    JSON.stringify({
      ...repositoryHead(),
      package: 'different',
      criteria: [{ id: 'other', tests: ['test/other.ts'] }],
    }),
  );
  assert.equal(
    (await invoke('run', EXIT.domainBlocked, ['--contract', different])).reason.code,
    'rounds_exhausted',
  );
  assert.equal(state.calls, beforeCalls);
  assert.equal(refs(), before);
  await check(3, 3);
  assert.ok(
    p.api.body.includes(
      ['Required items of the view:', '- base:' + file, '- candidate:' + file].join('\\n'),
    ),
  );
  assert.ok(!p.api.body.includes('- candidate:' + other));
  const repo = { repository: p.world.repository, git: gitPath() };
  const merged = await mergeCommit(repo, p.tip, p.head);
  assert.ok('commit' in merged);
  const answer = await judgeGate({
    git: repo,
    subject: { repository: NAME, pullRequest: 7, base: p.tip, head: p.head, merge: merged.commit },
    contract: recordDigest(repositoryHead()),
    green: null,
    verification: null,
    viewOf: pairViews(p.host, placesOf(p.world.home), repo),
  });
  assert.equal(answer.status, 'decided', JSON.stringify(answer));
  assert.deepEqual(answer.decision.inputs.verdicts, [p.last().record.digest]);
  assert.equal(records().length, 2);
  assert.equal((await invoke('run', EXIT.passed)).status, 'current');
  assert.equal(p.api.requests, 3);
});
