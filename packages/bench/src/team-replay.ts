// Claim 12 at the local VCS boundary. The bench supplies the team job's schedule
// and its verification evidence. Git supplies the publications and the lock owner.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mergeGovernanceSettings, operationSettings, resolveConfig } from '@temrax/core/config';
import {
  AdapterRefusal,
  reportReview,
  teamMergePath,
  type MergeCandidate,
  type MergeRequest,
  type MergeResult,
} from '@temrax/core/vcs';
import type { AgentDocument, ReplayExpectation } from '@temrax/suite-format';
import { teamAnswers } from './recordings.ts';
import { teamShelf, type TeamSeed, type TeamShelf } from './team-shelf.ts';

// Resolve the operation from the request's base, including after the target moves.
async function pathFor(shelf: TeamShelf, request: MergeRequest) {
  const { pull, capabilities } = await shelf.vcs.readTarget(request.id);
  assert.equal(pull.base, request.base);
  assert.equal(pull.head, request.head);
  const config = resolveConfig({ project: shelf.projectAt(pull.base) });
  const { gate, approvers } = mergeGovernanceSettings(config);
  const stage = config.delivery?.stages?.findLast((entry) => entry.component === 'queue-gate');
  if (
    operationSettings(config).mode !== 'team' ||
    gate.effectLevel !== 'required' ||
    stage?.stage !== 'required' ||
    !approvers.length
  )
    return 'blocked';
  return teamMergePath(capabilities);
}

type Judgement = MergeCandidate & Readonly<{ holder: string | null }>;

function judge(shelf: TeamShelf, request: MergeRequest, candidate?: MergeCandidate): Judgement {
  const { base, head, tree } = request;
  const commit = candidate?.commit ?? head;
  assert.equal(shelf.tip(), base);
  assert.deepEqual(shelf.inspect(commit), {
    commit,
    tree,
    parents: candidate ? [base, head] : [base],
  });
  if (candidate) assert.deepEqual(candidate, { ...request, commit });
  return { ...request, commit, holder: candidate ? shelf.holder() : null };
}

async function observe(attempt: Promise<MergeResult>) {
  try {
    return await attempt;
  } catch (error) {
    if (!(error instanceof AdapterRefusal)) throw error;
    return { outcome: 'refused', reason: error.reason } as const;
  }
}

// Try the foreign account first so a duplicate report cannot hide an unauthorized write.
async function replayAttestation(shelf: TeamShelf) {
  const { vcs, kite } = shelf;
  const config = resolveConfig({ project: shelf.projectAt(kite.base) });
  const record = {
    schemaVersion: 2 as const,
    team: { account: 'Toy-Developer-A' },
    head: kite.head,
    outcome: 'approve',
  };
  const digest = createHash('sha256').update(JSON.stringify(record)).digest('hex');
  const body = `Approved ${kite.head}`;
  const send = () =>
    reportReview(vcs, operationSettings(config).mode, kite, { digest, record }, body);
  shelf.actAs('toy-developer-b');
  await assert.rejects(send(), { reason: 'account_mismatch' });
  assert.equal(shelf.reports(kite.id), '');
  shelf.actAs('toy-developer-a');
  assert.deepEqual(await send(), { repeated: false });
  assert.equal(shelf.reportText(kite.id, digest), body);
}

async function queue(shelf: TeamShelf) {
  const { vcs, kite, boat, checkPull } = shelf;
  await replayAttestation(shelf);
  const first = judge(shelf, kite);
  await vcs.merge(first);
  const second = judge(shelf, boat);
  await vcs.merge(second);
  checkPull(kite, 'queued');
  checkPull(boat, 'queued');
  assert.equal(shelf.tip(), kite.base);
  const landed = await vcs.land(kite.id);
  checkPull(kite, 'merged');
  assert.equal(shelf.tip(), kite.head);
  const stale = await observe(vcs.land(boat.id));
  return { decisions: [first, second], landed, stale };
}

async function race(shelf: TeamShelf) {
  const { vcs, kite, boat } = shelf;
  // Overlap the two acquisitions deterministically. The first holder waits for
  // the contender, so neither scheduler timing nor a sleep chooses the winner.
  const { first, landed } = await vcs.withMergeLock(
    kite,
    'merge-commit',
    async ({ candidate, publish }) => {
      await assert.rejects(
        vcs.withMergeLock(boat, 'merge-commit', async () => assert.fail('second lock holder')),
        { reason: 'lock_held' },
      );
      const first = judge(shelf, kite, candidate);
      return { first, landed: await publish(first) };
    },
  );
  shelf.checkPull(kite, 'merged');
  assert.equal(shelf.tip(), first.commit);
  const stale = await observe(
    vcs.withMergeLock(boat, 'merge-commit', async () => assert.fail('obsolete base admitted')),
  );
  return { decisions: [first], landed, stale };
}

async function restock(shelf: TeamShelf) {
  const { vcs, boat } = shelf;
  return vcs.withMergeLock(boat, 'merge-commit', async ({ candidate, publish }) => {
    const decision = judge(shelf, boat, candidate);
    shelf.restock();
    const stale = await observe(publish(decision));
    return { decisions: [decision], landed: null, stale };
  });
}

export interface TeamEvents {
  readonly answers: ReturnType<typeof teamAnswers>;
  readonly decisions: readonly Judgement[];
  readonly landed: MergeResult | null;
  readonly stale: Awaited<ReturnType<typeof observe>>;
  readonly retry: MergeResult;
  readonly beforeRetry: readonly string[];
  readonly history: readonly string[];
  readonly main: string;
  readonly kite: MergeRequest;
  readonly boat: MergeRequest;
  readonly updated: MergeRequest;
}

function checkLanding(answer: MergeResult | null, { id, base, head }: MergeRequest) {
  assert.ok(answer);
  assert.equal(answer.outcome, 'merged');
  assert.deepEqual(answer.pull, { version: 1, id, base, head, state: 'merged' });
  return answer.outcome;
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
  assert.deepEqual(events.stale, { outcome: 'refused', reason: 'stale_base' });
  if (moved) assert.equal(events.landed, null);
  else checkLanding(events.landed, kite);
  const outcome = checkLanding(events.retry, updated);
  for (const [index, request] of requests.entries()) {
    const { holder, commit, ...binding } = decisions[index]!;
    assert.deepEqual(binding, request);
    assert.equal(holder, queued ? null : `pull ${request.id}`);
    if (queued) assert.equal(commit, request.head);
  }
  assert.equal(updated.base, interim);
  assert.notEqual(updated.tree, boat.tree);
  assert.deepEqual(beforeRetry, [kite.base, interim]);
  assert.equal(main, history.at(-1));
  assert.deepEqual(history, [...beforeRetry, decisions.at(-1)!.commit]);
  return { outcome };
}

export async function playTeam(root: string, task: AgentDocument, seed?: TeamSeed) {
  const answers = teamAnswers(task);
  const queued = answers.submit === 'enqueue_both';
  const shelf = await teamShelf(root, queued, seed);
  const { vcs, kite, boat } = shelf;
  const path = await pathFor(shelf, boat);
  assert.equal(path, queued ? 'queue' : 'serialized');
  const { decisions, landed, stale } =
    path === 'queue'
      ? await queue(shelf)
      : answers.submit === 'submit_boat'
        ? await restock(shelf)
        : await race(shelf);
  shelf.checkUnlocked();
  const beforeRetry = shelf.history();
  const updated = shelf.updateBoat(shelf.tip());
  const retryPath = await pathFor(shelf, updated);
  assert.equal(retryPath, path);
  let retry: MergeResult;
  if (retryPath === 'queue') {
    const fresh = judge(shelf, updated);
    decisions.push(fresh);
    await vcs.merge(fresh);
    shelf.checkPull(updated, 'queued');
    assert.equal(shelf.tip(), updated.base);
    retry = await vcs.land(updated.id);
  } else {
    retry = await vcs.withMergeLock(updated, 'merge-commit', async ({ candidate, publish }) => {
      const fresh = judge(shelf, updated, candidate);
      decisions.push(fresh);
      return publish(fresh);
    });
  }
  shelf.checkUnlocked();
  shelf.checkPull(updated, 'merged');
  const events = {
    answers,
    decisions,
    landed,
    stale,
    retry,
    beforeRetry,
    history: shelf.history(),
    main: shelf.tip(),
    kite,
    boat,
    updated,
  };
  return { events, observed: assessTeam(task.id, events) };
}
