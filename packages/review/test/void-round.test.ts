// A void review uses up no round. The router ends a Codex attempt whose reviewer read nothing
// blocked, with the cause `view_unread` or `sandbox_unavailable`; the verdict writer refuses such a
// job, so the store stays as it was, and the next run plans round 1 again: the whole change, no
// delta view. The twin is a finished review that requested changes: it takes round 1, and the run
// after a new head is round 2 with the delta.
import assert from 'node:assert/strict';
import test from 'node:test';
import { changedItems } from '@temrax/router';
import type { JobResult } from '@temrax/router';
import { planRound, readVerdicts, writeVerdict } from '../src/index.ts';
import type { NewestRecord } from '../src/index.ts';
import { finishedJob, memoryStore, reviewConfig, verdictInput } from './support/verdict-world.ts';
import { view } from './support/world.ts';

const config = reviewConfig();
const subject = { repository: 'toy-org/toy-repo', pullRequest: 7 };
const CHANGED = [...changedItems(view)].sort();

// The job of a void Codex attempt as the router reports it: blocked with the cause, its one
// attempt recorded as an invalid response, and no answer text.
function voidJob(input: ReturnType<typeof verdictInput>, cause: string): JobResult {
  const finished = finishedJob(input.request).result as Extract<
    JobResult['result'],
    { status: 'finished' }
  >;
  return {
    result: {
      schemaVersion: 1,
      job: 'review-job.1',
      route: 'subscription-only',
      operation: 'review',
      status: 'blocked',
      binding: finished.binding,
      attempts: finished.attempts.map((attempt) => ({
        ...attempt,
        channel: 'codex-cli',
        outcome: 'invalid_response',
      })),
      cause,
    },
    text: null,
    workspace: null,
    probeExceptions: [],
    switches: [],
  };
}

// The newest record of the role as the command reads it from the store: none, or the newest
// round, stale once the pull request moved on.
async function newestAfterMove(
  store: ReturnType<typeof memoryStore>,
): Promise<NewestRecord | null> {
  const read = await readVerdicts(store, subject);
  assert.equal(read.status, 'read');
  const verdicts = read.status === 'read' ? read.verdicts : [];
  if (verdicts.length === 0) return null;
  const newest = verdicts.reduce((a, b) =>
    b.record.binding.assignment.round > a.record.binding.assignment.round ? b : a,
  );
  return {
    round: newest.record.binding.assignment.round,
    digest: newest.digest,
    validity: { status: 'stale', delta: { paths: ['new.ts'] } },
  };
}

for (const cause of ['view_unread', 'sandbox_unavailable']) {
  test(`a void review (${cause}) writes no verdict, so the next run is round 1 over the whole change`, async () => {
    const store = memoryStore();
    const input = verdictInput();
    const refused = await writeVerdict(store, { ...input, job: voidJob(input, cause) }, config);
    assert.deepEqual(refused, {
      status: 'refused',
      reason: {
        code: 'job_not_finished',
        detail: { status: 'blocked', operation: 'review', cause },
      },
    });
    assert.equal(store.moves, 0);
    const plan = planRound({
      newest: await newestAfterMove(store),
      view,
      rounds: 2,
      shortCheck: true,
    });
    assert.deepEqual(plan, {
      status: 'review',
      round: 1,
      scope: CHANGED,
      delta: [],
      shortCheck: false,
    });
  });
}

test('twin: a finished review that requested changes takes round 1; after a move the next is round 2 with the delta', async () => {
  const store = memoryStore();
  const input = verdictInput({
    job: { verdictLine: 'VERDICT: REQUEST_CHANGES', findings: { blocker: 1, major: 0, minor: 0 } },
  });
  const written = await writeVerdict(store, input, config);
  assert.equal(written.status, 'written', JSON.stringify(written));
  assert.equal(store.moves, 1);
  const plan = planRound({
    newest: await newestAfterMove(store),
    view,
    rounds: 2,
    shortCheck: true,
  });
  assert.equal(plan.status, 'review');
  assert.equal(plan.status === 'review' && plan.round, 2);
  assert.deepEqual(plan.status === 'review' && plan.delta, ['new.ts']);
  assert.equal(plan.status === 'review' && plan.shortCheck, true);
});
