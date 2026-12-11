// Row M7.7a: the preliminary answer and its exit after the judgement. The paths outside the scope
// are read after the judgement; a Git failure there is `refused` with `git_failed` and exit 2, never
// a refusal of the command line (exit 3). Each case with its twin.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { GateReason, PreliminaryJudged } from '@temrax/gate';
import { LocalGitFailure } from '@temrax/vcs-github';
import { VerifyRefusal } from '@temrax/verify';
import { preliminaryOutcome } from '../src/gate.ts';
import { EXIT } from '../src/outcome.ts';

const reason = (code: string): GateReason =>
  ({ code, role: null, surface: null, record: null }) as GateReason;

const judged = (...reasons: GateReason[]): PreliminaryJudged => ({
  status: 'judged',
  subject: {
    repository: 'temrax/demo',
    pullRequest: 7,
    base: 'a'.repeat(40),
    head: 'b'.repeat(40),
    tree: 'c'.repeat(40),
  },
  judgement: {
    open: reasons.length === 0,
    required: { assignments: [], acceptances: [] } as never,
    counted: { verdicts: [], results: [], acceptances: [] },
    verify: null,
    disclosures: [],
    reasons,
  },
  unknownValidity: [],
});

test('a Git failure while reading the scope after the judgement is refused with git_failed, exit 2', async () => {
  for (const failure of [new VerifyRefusal('git_failed'), new LocalGitFailure('diff failed')]) {
    const { answer, exit } = await preliminaryOutcome(judged(reason('verify_missing')), () =>
      Promise.reject(failure),
    );
    assert.equal(exit, EXIT.jobBlocked);
    assert.deepEqual(answer, {
      state: 'refused',
      refusal: { code: 'git_failed', detail: { step: 'scope' } },
    });
  }
  // The twin: the read answers, and the judgement decides the state and the exit.
  const pending = await preliminaryOutcome(judged(reason('verify_missing')), async () => []);
  assert.equal(pending.exit, EXIT.passed);
  assert.equal(pending.answer.state, 'evidence_pending');
  const stopped = await preliminaryOutcome(judged(reason('verify_missing')), async () => ['x.ts']);
  assert.equal(stopped.exit, EXIT.domainBlocked);
  assert.equal(stopped.answer.state, 'stopped');
});

test('the scope is the tree the judgement judged; a refused judgement reads no scope', async () => {
  let asked: string | null = null;
  await preliminaryOutcome(judged(), async (tree) => {
    asked = tree;
    return [];
  });
  assert.equal(asked, 'c'.repeat(40));
  let read = false;
  const refused = await preliminaryOutcome(
    { status: 'refused', reason: { code: 'store_refused', detail: {} } },
    async () => {
      read = true;
      return ['x.ts'];
    },
  );
  assert.equal(read, false);
  assert.equal(refused.exit, EXIT.jobBlocked);
  assert.equal(refused.answer.state, 'refused');
});

test('any other failure in the scope read is unexpected and propagates', async () => {
  await assert.rejects(
    preliminaryOutcome(judged(), () => Promise.reject(new Error('a defect'))),
    /a defect/u,
  );
});
