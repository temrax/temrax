// Published records in the queue run: missing, superseded, refused and moving inputs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { storeContract } from '@temrax/verify';
import { QueueRunSeamRefusal, writeContractChoice, type PublishedTip } from '../src/index.ts';
import {
  bothReviews,
  codes,
  CONTRACTS,
  decisionCodes,
  NAME,
  PULL,
  queueWorld,
  tipsOf,
} from './support/queue-run-world.ts';
import { contractHead } from './support/world.ts';

test('the claim 1 table holds unchanged in the run: missing verdicts, a later blocking round, a superseded contract', async (t) => {
  const missing = await queueWorld(t);
  assert.deepEqual(decisionCodes(await missing.run()), [
    ['assignment_missing', 'review'],
    ['assignment_missing', 'second-review'],
    ['verify_missing', null],
  ]);

  const blocking = await queueWorld(t);
  await bothReviews(blocking);
  await blocking.addVerdict({ round: 2, line: 'VERDICT: REQUEST_CHANGES', job: 'job-2' });
  assert.deepEqual(decisionCodes(await blocking.run()), [
    ['changes_requested', 'review'],
    // The second review counts only beside a counted first review.
    ['first_review_missing', 'second-review'],
    ['verify_missing', null],
  ]);

  const superseded = await queueWorld(t);
  await bothReviews(superseded);
  // Revision 2 of the package adds a risk tag: the chosen revision 1 is no longer its contract.
  const first = contractHead();
  await storeContract(
    { ...superseded.repository.git, ref: CONTRACTS },
    { ...first, risks: ['regression', 'security'], revision: 2, previous: superseded.contract },
    ['Owner-One'],
  );
  const answer = await superseded.run();
  assert.equal(answer.contract, superseded.contract);
  assert.deepEqual(decisionCodes(answer), [
    ['contract_unauthorized', null],
    ['verify_missing', null],
  ]);
});

test('without a contract choice for H the run judges nothing; a choice for another head does not count', async (t) => {
  const world = await queueWorld(t, { choose: false });
  await bothReviews(world);
  const other = await writeContractChoice(world.repository.git, world.config, {
    repository: NAME,
    pullRequest: PULL,
    head: world.base,
    contract: world.contract,
  });
  assert.equal(other.status, 'written');
  const answer = await world.run();
  assert.equal(answer.outcome, 'void');
  assert.equal(answer.decision, null);
  assert.deepEqual(codes(answer), ['contract_unchosen']);
  assert.equal(answer.contract, null);
});

test('records the reader refuses report nothing: a record of another repository', async (t) => {
  const world = await queueWorld(t);
  await world.addVerdict({ repository: 'temrax/other' });
  const answer = await world.run();
  assert.equal(answer.outcome, 'void');
  assert.equal(answer.reasons[0]!.code, 'records_refused');
  assert.equal(answer.reasons[0]!.detail.code, 'foreign_record');
  assert.equal(answer.reasons[0]!.detail.ref, 'refs/temrax/verdicts');
  // A transport refusal is the run's too.
  const unfetched = await world.run({
    fetchRecords: async () => {
      throw new QueueRunSeamRefusal('listing_unreadable');
    },
  });
  assert.deepEqual(unfetched.reasons, [
    { code: 'records_unfetched', detail: { code: 'listing_unreadable' } },
  ]);
});

test('moving tips are judged again, at most three times; a fetch that saw the remote move counts as one', async (t) => {
  const world = await queueWorld(t);
  await bothReviews(world);
  const moved = (tips: readonly PublishedTip[]) =>
    tips.map((tip) =>
      tip.ref === 'refs/temrax/verdicts' ? { ...tip, commit: 'd'.repeat(40) } : tip,
    );
  let lists = 0;
  const once = await world.run({
    listRecords: async (refs) => {
      lists += 1;
      const tips = await tipsOf(world.repository.git, refs);
      return lists === 1 ? moved(tips) : tips;
    },
  });
  assert.equal(once.judgements, 2);
  assert.notEqual(once.decision, null);
  assert.deepEqual(once.reasons, []);

  const always = await world.run({
    listRecords: async (refs) => moved(await tipsOf(world.repository.git, refs)),
  });
  assert.equal(always.outcome, 'void');
  assert.equal(always.decision, null);
  assert.deepEqual(always.reasons, [{ code: 'not_current', detail: { judgements: 3 } }]);

  let fetches = 0;
  const remoteMoved = await world.run({
    fetchRecords: async (refs) => {
      fetches += 1;
      if (fetches === 1) throw new QueueRunSeamRefusal('remote_moved');
      return tipsOf(world.repository.git, refs);
    },
  });
  assert.equal(remoteMoved.judgements, 2);
  assert.notEqual(remoteMoved.decision, null);
});

test('stage 1b: a store tip that did not only grow since the donor read it voids the run; grown tips judge on', async (t) => {
  const world = await queueWorld(t);
  await bothReviews(world);
  const seen: string[][] = [];
  const rewritten = await world.run({
    storeTips: async (tips) => {
      seen.push(tips.map((tip) => tip.ref));
      return { outcome: 'rewritten', ref: 'refs/temrax/verdicts', reason: 'not_descendant' };
    },
  });
  // The check sees the tips the judgement fetched and checked.
  assert.ok(seen.length === 1 && seen[0]!.includes('refs/temrax/verdicts'), JSON.stringify(seen));
  assert.equal(rewritten.outcome, 'void');
  assert.deepEqual(codes(rewritten), ['records_rewritten']);
  assert.equal(rewritten.decision, null);
  // Its twin: tips that only grew judge on as without the check.
  const grown = await world.run({ storeTips: async () => ({ outcome: 'grown' }) });
  assert.deepEqual(codes(grown), []);
  assert.notEqual(grown.decision, null);
});

test('V1.281a: storeHistory verifies incrementally, enforces pin-switch full check + rewind refusal, discloses missing prior group, refuses corrupt artifacts, and preserves broken-store-first precedence', async (t) => {
  const world = await queueWorld(t);
  await bothReviews(world);
  const currentTips = await tipsOf(world.repository.git, [
    'refs/temrax/approvals',
    'refs/temrax/choices',
    'refs/temrax/contracts',
    'refs/temrax/results',
    'refs/temrax/verdicts',
  ]);

  // 1. Confirmed incremental: passes with verified incremental continuity.
  const incremental = await world.run({
    storeHistory: async () => ({
      status: 'confirmed',
      tips: currentTips,
      incremental: true,
      check: async () => ({ outcome: 'grown' }),
    }),
  });
  assert.deepEqual(codes(incremental), []);
  assert.deepEqual(incremental.continuity, { status: 'verified', incremental: true });
  assert.notEqual(incremental.decision, null);

  // 2. Pin-switch (incremental: false) + rewind still refuses records_rewritten; grown twin passes.
  const pinRewind = await world.run({
    storeHistory: async () => ({
      status: 'confirmed',
      tips: currentTips,
      incremental: false,
      check: async () => ({
        outcome: 'rewritten',
        ref: 'refs/temrax/verdicts',
        reason: 'not_descendant',
      }),
    }),
  });
  assert.equal(pinRewind.outcome, 'void');
  assert.deepEqual(codes(pinRewind), ['records_rewritten']);
  assert.equal(pinRewind.continuity, undefined);
  assert.equal(pinRewind.decision, null);

  const pinGrown = await world.run({
    storeHistory: async () => ({
      status: 'confirmed',
      tips: currentTips,
      incremental: false,
      check: async () => ({ outcome: 'grown' }),
    }),
  });
  assert.deepEqual(codes(pinGrown), []);
  assert.deepEqual(pinGrown.continuity, { status: 'verified', incremental: false });
  assert.notEqual(pinGrown.decision, null);

  // 3. Missing/expired prior group falls back to full check with visible unverified disclosure
  // and MUST NOT call legacy storeTips or re-query storeHistory.
  let missingLookups = 0;
  const missing = await world.run({
    storeHistory: async () => {
      missingLookups += 1;
      return { status: 'missing', reason: 'artifact_expired' };
    },
    storeTips: async () => assert.fail('must not call legacy storeTips when storeHistory is set'),
  });
  assert.equal(missingLookups, 1);
  assert.deepEqual(codes(missing), []);
  assert.deepEqual(missing.continuity, { status: 'unverified', reason: 'artifact_expired' });
  assert.notEqual(missing.decision, null);

  // 4. Corrupt prior artifact is a hard refusal, never downgraded to missing.
  const corrupt = await world.run({
    storeHistory: async () => ({ status: 'corrupt', reason: 'tips_unreadable' }),
    storeTips: async () => assert.fail('must not call legacy storeTips on corrupt storeHistory'),
  });
  assert.equal(corrupt.outcome, 'void');
  assert.deepEqual(codes(corrupt), ['records_history_unreadable']);
  assert.equal(corrupt.continuity, undefined);
  assert.equal(corrupt.decision, null);

  // 5. Retry after remote move: if attempt 1 grows and attempt 2 rewrites, continuity is reset and not verified.
  let retryAttempt = 0;
  let listAttempt = 0;
  const retryRewind = await world.run({
    storeHistory: async () => ({
      status: 'confirmed',
      tips: currentTips,
      incremental: true,
      check: async () => {
        retryAttempt += 1;
        return retryAttempt === 1
          ? { outcome: 'grown' }
          : { outcome: 'rewritten', ref: 'refs/temrax/verdicts', reason: 'not_descendant' };
      },
    }),
    listRecords: async (refs) => {
      listAttempt += 1;
      const live = await tipsOf(world.repository.git, refs);
      if (listAttempt === 1)
        return live.map((tip) =>
          tip.ref === 'refs/temrax/verdicts' ? { ...tip, commit: 'f'.repeat(40) } : tip,
        );
      return live;
    },
  });
  assert.equal(retryAttempt, 2);
  assert.equal(retryRewind.outcome, 'void');
  assert.deepEqual(codes(retryRewind), ['records_rewritten']);
  assert.equal(retryRewind.continuity, undefined);
  assert.equal(retryRewind.decision, null);

  // 6. Combined fault: a broken store alongside a rewound confirmed tip still reports records_refused first
  // and does not report verified continuity.
  const brokenWorld = await queueWorld(t);
  await bothReviews(brokenWorld);
  const brokenTip = (await tipsOf(brokenWorld.repository.git, ['refs/temrax/verdicts']))[0]!
    .commit!;
  // Overwrite verdicts ref with a foreign commit (non-store message) that does not descend from brokenTip.
  const badCommit = brokenWorld.repository.commitOn(
    brokenWorld.base,
    { 'bad.txt': 'not a store\n' },
    'Foreign',
  );
  brokenWorld.repository.run('update-ref', 'refs/temrax/verdicts', badCommit);
  const combined = await brokenWorld.run({
    storeHistory: async () => ({
      status: 'confirmed',
      tips: [{ ref: 'refs/temrax/verdicts', commit: brokenTip }],
      incremental: true,
      check: async () => ({
        outcome: 'rewritten',
        ref: 'refs/temrax/verdicts',
        reason: 'not_descendant',
      }),
    }),
  });
  assert.equal(combined.outcome, 'void');
  assert.deepEqual(codes(combined), ['records_refused']);
  assert.equal(combined.continuity, undefined);
  assert.equal(combined.decision, null);
});
