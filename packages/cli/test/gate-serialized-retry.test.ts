// REQ-GATE-017. Force movement in the interval between judgement and publication.
// Use the actual lock and target refs, with a scripted decision for each acquisition.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MergeCandidate } from '@temrax/core/vcs';
import { decisionRecord, type GateAnswer, type Judgement } from '@temrax/gate';
import { governanceRecordDigest } from '@temrax/schema/governance';
import { fixture } from '../../vcs-local/test/fixture.ts';
import { runSerializedStep } from '../src/gate-merge.ts';

const main = 'refs/heads/main';
const lock = 'refs/temrax/merge-locks/main';

function answer({ id, base, head, tree }: MergeCandidate, open: boolean): GateAnswer {
  const judgement: Judgement = {
    open,
    required: { assignments: [], acceptances: [] },
    counted: { verdicts: [], results: [], acceptances: [] },
    verify: null,
    disclosures: [],
    reasons: open ? [] : [{ code: 'verify_missing', role: null, surface: null, record: null }],
  };
  const decision = decisionRecord({
    judgement,
    effectLevel: 'required',
    subject: { repository: 'example-org/example-repo', pullRequest: id, base, head, tree },
    inputs: { contract: 'c'.repeat(64), configuration: 'd'.repeat(64), diff: 'e'.repeat(64) },
  });
  return {
    status: 'decided',
    decision,
    judgement,
    digest: governanceRecordDigest(decision),
    repeated: false,
    current: true,
    report: decision.decision,
  };
}

type Action = 'lose' | 'tips' | 'move-head' | 'move-base' | 'block' | 'pass';

test('every retry judges afresh under its own lock within a shared three-attempt limit', async (t) => {
  const { git, commit, pair, vcs, replaceFile } = await fixture(t);
  const pull = { ...pair, version: 1, state: 'ready' } as const;
  const later = commit('next delivery', pull.head);
  const tokens = new Set<string>();
  const tip = (ref: string) => git(['rev-parse', ref]).trim();
  const replay = async (...actions: Action[]) => {
    let revision = 0;
    let count = 0;
    replaceFile(pull.id, pull);
    const { result } = await runSerializedStep({
      pull,
      vcs,
      withMergeLock: vcs.withMergeLock,
      async prepare(candidate) {
        const token = tip(lock);
        assert.ok(!tokens.has(token));
        tokens.add(token);
        return {
          tips: async () => [String(revision)],
          async judge() {
            assert.equal(tip(lock), token);
            const action = actions[count++];
            assert.ok(action, 'unexpected judgement');
            const decision = answer(candidate, action !== 'block');
            if (action === 'lose') git(['update-ref', '-d', lock, token]);
            if (action === 'tips') revision++;
            if (action === 'move-head') replaceFile(pull.id, { ...pull, head: later });
            if (action === 'move-base') {
              git(['update-ref', main, pull.head, pull.base]);
              replaceFile(pull.id, { ...pull, base: pull.head, head: later });
            }
            return decision;
          },
        };
      },
    });
    assert.equal(count, actions.length);
    assert.equal(result.judgements, count);
    assert.equal(git(['for-each-ref', lock]), '');
    return result;
  };

  // A second decision can close the gate even for the very same tree.
  assert.equal((await replay('lose', 'block')).outcome, 'blocked');
  assert.equal(tip(main), pull.base);
  const exhausted = await replay('tips', 'lose', 'lose');
  assert.equal(exhausted.outcome, 'merge_refused');
  assert.equal(exhausted.reason, 'lock_lost');
  assert.equal(tip(main), pull.base);

  // The report notices the head change. The conditional update notices the target change.
  const last = await replay('move-head', 'move-base', 'pass');
  assert.equal(last.outcome, 'merged');
  assert.equal(git(['show', '-s', '--format=%P', main]).trim(), `${pull.head} ${later}`);
});
