// Claim 12 at the local VCS boundary. The bench supplies the team job's schedule
// and its verification evidence. Git supplies the publications and the lock owner.
import assert from 'node:assert/strict';
import { fromVersion7, resolveConfig } from '@temrax/core/config';
import { teamMergePath, type MergeCandidate, type MergeRequest } from '@temrax/core/vcs';
import type { AgentDocument, ReplayExpectation } from '@temrax/suite-format';
import { teamAnswers } from './recordings.ts';
import { teamShelf, type TeamSeed, type TeamShelf } from './team-shelf.ts';

function checkTeamProject() {
  const config = resolveConfig({
    project: JSON.stringify({
      schemaVersion: 7,
      operation: { mode: 'team' },
      delivery: {
        stages: [
          {
            component: 'queue-gate',
            stage: 'required',
            date: '2026-01-01',
            evidence: 'local gate',
            decision: 'require the shelf check',
          },
        ],
      },
      mergeGovernance: { approvers: ['toy-owner'] },
    }),
  });
  assert.ok(fromVersion7(config));
  assert.equal(config.operation.mode, 'team');
  assert.equal(config.mergeGovernance.gate.effectLevel, 'required');
  assert.ok(config.mergeGovernance.approvers.length);
  assert.ok(
    config.delivery?.stages?.some((s) => s.component === 'queue-gate' && s.stage === 'required'),
  );
}

type Judgement = MergeCandidate &
  Readonly<{
    holder: string | null;
    verifiedBase: string;
    refusal: 'stale_base' | null;
  }>;

function judge(
  shelf: TeamShelf,
  request: MergeRequest,
  candidate?: MergeCandidate,
  previous?: Judgement,
): Judgement {
  const { base, head, tree } = request;
  const commit = candidate?.commit ?? head;
  assert.equal(shelf.tip(), base);
  assert.deepEqual(shelf.inspect(commit), {
    commit,
    tree,
    parents: candidate ? [base, head] : [base],
  });
  if (candidate) assert.deepEqual(candidate, { ...request, commit });
  const verifiedBase = previous?.verifiedBase ?? base;
  const refusal = verifiedBase === base ? null : 'stale_base';
  if (previous && !refusal) {
    assert.equal(previous.head, head);
    assert.equal(previous.tree, tree);
  }
  return { ...request, commit, holder: candidate ? shelf.holder() : null, verifiedBase, refusal };
}

async function queue(shelf: TeamShelf) {
  const { vcs, kite, boat, checkPull } = shelf;
  const first = judge(shelf, kite);
  await vcs.merge(first);
  const second = judge(shelf, boat);
  await vcs.merge(second);
  checkPull(kite, 'queued');
  checkPull(boat, 'queued');
  assert.equal(shelf.tip(), kite.base);
  await vcs.land(kite.id);
  checkPull(kite, 'merged');
  assert.equal(shelf.tip(), kite.head);
  await assert.rejects(vcs.land(boat.id), { reason: 'stale_base' });
  return [first, second];
}

async function race(shelf: TeamShelf) {
  const { vcs, kite, boat } = shelf;
  // Overlap the two acquisitions deterministically. The first holder waits for
  // the contender, so neither scheduler timing nor a sleep chooses the winner.
  const first = await vcs.withMergeLock(kite, 'merge-commit', async ({ candidate, publish }) => {
    await assert.rejects(
      vcs.withMergeLock(boat, 'merge-commit', async () => assert.fail('second lock holder')),
      { reason: 'lock_held' },
    );
    const decision = judge(shelf, kite, candidate);
    await publish(decision);
    return decision;
  });
  shelf.checkPull(kite, 'merged');
  assert.equal(shelf.tip(), first.commit);
  await assert.rejects(
    vcs.withMergeLock(boat, 'merge-commit', async () => assert.fail('obsolete base admitted')),
    { reason: 'stale_base' },
  );
  return [first];
}

async function restock(shelf: TeamShelf) {
  const { vcs, boat } = shelf;
  const old = await vcs.withMergeLock(boat, 'merge-commit', async ({ candidate, publish }) => {
    const decision = judge(shelf, boat, candidate);
    shelf.restock();
    await assert.rejects(publish(decision), { reason: 'stale_base' });
    return decision;
  });
  assert.equal(shelf.tip(), shelf.kite.head);
  return [old];
}

export interface TeamEvents {
  readonly answers: ReturnType<typeof teamAnswers>;
  readonly decisions: readonly Judgement[];
  readonly beforeRetry: readonly string[];
  readonly history: readonly string[];
  readonly main: string;
  readonly kite: MergeRequest;
  readonly boat: MergeRequest;
  readonly updated: MergeRequest;
}

// Compare the actual ref moves, including the point at which the race ended,
// against the checked commits. A successful adapter reply alone counts for nothing.
export function assessTeam(id: string, events: TeamEvents): ReplayExpectation {
  const { decisions, beforeRetry, history, main, kite, boat, updated } = events;
  const queued = id === 'toy-queue';
  const moved = id === 'toy-restock';
  const requests = queued ? [kite, boat, updated] : [moved ? boat : kite, updated];
  assert.equal(decisions.length, requests.length);
  const interim = moved ? kite.head : decisions[0]!.commit;
  const retry = decisions.at(-1)!;
  for (const [index, request] of requests.entries()) {
    const { holder, commit, verifiedBase, refusal, ...binding } = decisions[index]!;
    assert.deepEqual(binding, request);
    assert.equal(holder, queued ? null : `pull ${request.id}`);
    if (queued) assert.equal(commit, request.head);
    assert.equal(verifiedBase, moved ? boat.base : request.base);
    assert.equal(refusal, verifiedBase === request.base ? null : 'stale_base');
  }
  assert.equal(updated.base, interim);
  assert.notEqual(updated.tree, boat.tree);
  assert.deepEqual(beforeRetry, [kite.base, interim]);
  assert.equal(main, history.at(-1));
  if (retry.refusal) {
    assert.deepEqual(history, beforeRetry);
    return { outcome: 'blocked', reason: retry.refusal };
  }
  assert.deepEqual(history, [...beforeRetry, retry.commit]);
  return { outcome: 'merged' };
}

export async function playTeam(root: string, task: AgentDocument, seed?: TeamSeed) {
  checkTeamProject();
  const answers = teamAnswers(task);
  const queued = answers.submit === 'enqueue_both';
  const shelf = await teamShelf(root, queued, seed);
  const { vcs, kite, boat } = shelf;
  const { capabilities } = await vcs.readTarget(boat.id);
  const path = teamMergePath(capabilities);
  assert.equal(path, queued ? 'queue' : 'serialized');
  const decisions =
    path === 'queue'
      ? await queue(shelf)
      : answers.submit === 'submit_boat'
        ? await restock(shelf)
        : await race(shelf);
  shelf.checkUnlocked();
  const beforeRetry = shelf.history();
  const updated = shelf.updateBoat(shelf.tip());
  if (path === 'queue') {
    const fresh = judge(shelf, updated);
    decisions.push(fresh);
    await vcs.merge(fresh);
    shelf.checkPull(updated, 'queued');
    assert.equal(shelf.tip(), updated.base);
    await vcs.land(updated.id);
  } else {
    await vcs.withMergeLock(updated, 'merge-commit', async ({ candidate, publish }) => {
      const previous = answers.retry === 'reuse_check' ? decisions[0] : undefined;
      const fresh = judge(shelf, updated, candidate, previous);
      decisions.push(fresh);
      if (!fresh.refusal) await publish(fresh);
    });
  }
  shelf.checkUnlocked();
  shelf.checkPull(updated, decisions.at(-1)!.refusal ? 'ready' : 'merged');
  const events = {
    answers,
    decisions,
    beforeRetry,
    history: shelf.history(),
    main: shelf.tip(),
    kite,
    boat,
    updated,
  };
  return { events, observed: assessTeam(task.id, events) };
}
