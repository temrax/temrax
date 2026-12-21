// Expected outcomes from the account table in docs/design/bot-accounts.md.
import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import {
  actingAccount,
  isListedPerson,
  isVcsAccount,
  matchesReviewAccount,
  reportReview,
  reviewAccount,
  sameVcsAccount,
  vcsAccountKind,
} from '@temrax/core/vcs';

test('acting logins keep their spelling and only people can appear in configuration', async () => {
  for (const [login, kind] of [
    ['Builder._-1', 'person'],
    ['1'.repeat(100), 'person'],
    ['1'.repeat(101), null],
    ['0[bot]', 'bot'],
    ['a'.repeat(95) + '[bot]', 'bot'],
    ['a'.repeat(96) + '[bot]', null],
    ['[bot]', null],
    ['-a[bot]', null],
    ['Builder[bot]', null],
    ['a_b[bot]', null],
    ['a[Bot]', null],
    ['a[bot][bot]', null],
    ['a[bot]\n', null],
    [' a', null],
  ] as const) {
    assert.equal(vcsAccountKind(login), kind, login);
    assert.equal(isVcsAccount(login), kind === 'person', login);
    assert.equal(
      await actingAccount({ currentAccount: async () => login }),
      kind ? login : null,
      login,
    );
  }
  const project = (login: string) =>
    JSON.stringify({ schemaVersion: 7, mergeGovernance: { approvers: [login] } });
  assert.doesNotThrow(() => resolveConfig({ project: project('Builder') }));
  assert.throws(() => resolveConfig({ project: project('builder[bot]') }), {
    code: 'invalid_document',
  });
});

test('the identity and authority oracles detect suffix removal and membership alone', () => {
  const bot = 'builder[bot]';
  const listed = ['Builder', bot];
  const identities = (same: (a: string, b: string) => boolean) => [
    same('Builder', 'builder'),
    same(bot, bot),
    same(bot, 'builder'),
    same('builder', bot),
    same('Builder[bot]', bot),
  ];
  const approvals = (allowed: (account: string, names: readonly string[]) => boolean) =>
    ['builder', bot, 'other'].map((login) => allowed(login, listed));

  const expectedIdentities = [true, true, false, false, false];
  const expectedApprovals = [true, false, false];
  assert.deepEqual(identities(sameVcsAccount), expectedIdentities);
  assert.deepEqual(approvals(isListedPerson), expectedApprovals);

  const strip = (login: string) => login.replace(/\[bot\]$/u, '');
  assert.notDeepEqual(
    identities((a, b) => sameVcsAccount(strip(a), strip(b))),
    expectedIdentities,
  );
  assert.notDeepEqual(
    approvals((login, names) => names.some((name) => name.toLowerCase() === login.toLowerCase())),
    expectedApprovals,
  );
});

test('reuse and publication require the exact developer identity allowed by the record version', async () => {
  let login = 'builder[bot]';
  let reports = 0;
  const vcs = {
    currentAccount: async () => login,
    async report() {
      reports++;
      return { repeated: false };
    },
  };
  const record = { schemaVersion: 3, team: { account: login } } as const;
  const publish = () =>
    reportReview(
      vcs,
      'team',
      { id: 1, head: 'a'.repeat(40) },
      { record, digest: 'b'.repeat(64) },
      'review',
    );
  assert.equal(await matchesReviewAccount(vcs, { ...record, schemaVersion: 2 }), false);
  assert.equal(await matchesReviewAccount(vcs, record), true);
  assert.equal(
    await matchesReviewAccount(
      { currentAccount: async () => 'builder' },
      { schemaVersion: 4, team: { account: 'builder' } },
    ),
    true,
  );
  assert.equal(await matchesReviewAccount(vcs, { ...record, schemaVersion: 4 }), true);
  assert.equal(await matchesReviewAccount(vcs, { schemaVersion: 4, team: null }), false);
  assert.equal(
    await matchesReviewAccount(vcs, { schemaVersion: 4, team: { account: 'builder[Bot]' } }),
    false,
  );
  await publish();
  login = 'Builder';
  assert.equal(await matchesReviewAccount(vcs, record), false);
  assert.equal(
    await matchesReviewAccount(vcs, { schemaVersion: 2, team: { account: 'builder' } }),
    true,
  );
  await assert.rejects(publish(), { reason: 'account_mismatch' });
  assert.equal(reports, 1);
});

test('reviewAccount returns only a valid team login for a keyed verdict', () => {
  for (const [login, expected] of [
    ['Alice', 'Alice'],
    ['builder[bot]', 'builder[bot]'],
    ['Builder[bot]', null],
    ['writer!', null],
  ] as const) {
    assert.equal(reviewAccount({ schemaVersion: 4, team: { account: login } }), expected);
  }
  assert.equal(reviewAccount({ schemaVersion: 4, team: null }), null);
  assert.equal(reviewAccount({ schemaVersion: 2, team: { account: 'builder[bot]' } }), null);
});
