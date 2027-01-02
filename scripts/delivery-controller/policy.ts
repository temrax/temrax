// What to do next, decided from the state alone. Pure, and in no provider's words: the same events
// always give the same decisions. Nothing here can authorise a repair or skip the audit.
import {
  preliminarySubject,
  targetKey,
  type Decision,
  type Fact,
  type Missing,
  type Responsible,
  type Result,
} from './model.ts';
import type { AttemptState, State, TargetState } from './state.ts';
import { heldBack, ownerOf, placeOf, preparationLimit } from './steering.ts';

export { reduce } from './state.ts';

export function decide(state: State): Decision[] {
  return state.targets.flatMap(decideTarget);
}

interface Candidate {
  readonly attempt: AttemptState;
  readonly missing: readonly Missing[];
}

function decideTarget(target: TargetState): Decision[] {
  const key = targetKey(target.target);
  const about = ({ handoff }: AttemptState) => ({
    target: key,
    attempt: handoff.attempt,
    pullRequest: handoff.pullRequest,
  });
  const decisions: Decision[] = [];
  const holds = holdsOf(target);
  if (holds.length) decisions.push({ kind: 'hold', target: key, missing: holds });

  const unanswered = target.stop ? undefined : unansweredEffect(target);
  if (unanswered)
    decisions.push({ kind: 'read_back', ...about(unanswered.attempt), ...unanswered.of });

  const candidates = inOrder(target);
  const next =
    holds.length || unanswered ? undefined : candidates.find(({ missing }) => !missing.length);
  const preparing = candidates.filter(isPreparable).slice(0, preparationLimit(target));
  for (const candidate of candidates) {
    const { attempt, missing } = candidate;
    const { head, pinVersion: pin } = attempt.handoff;
    const packageOwner = ownerOf(target, attempt.handoff.pullRequest);
    const work = missing.filter(isWork);
    if (candidate === next && target.base !== null) {
      const effect =
        attempt.effects.publish_records.outcome === 'present' ? 'enqueue' : 'publish_records';
      decisions.push({ kind: 'submit', ...about(attempt), effect, head, base: target.base });
      continue;
    }
    const isPreparing = preparing.includes(candidate);
    const stock = !work.length ? 'ready' : isPreparing ? 'in_preparation' : 'handed_over';
    decisions.push({ kind: 'wait', ...about(attempt), stock, packageOwner, missing });
    if (isPreparing && target.base !== null && work.every(isAskable))
      decisions.push({ kind: 'ask_preliminary', ...about(attempt), head, base: target.base, pin });
  }

  for (const attempt of target.attempts) {
    if (attempt.status === 'returned')
      decisions.push({
        kind: 'returned',
        ...about(attempt),
        packageOwner: ownerOf(target, attempt.handoff.pullRequest),
        reason: attempt.returnedFor ?? 'queue_dropped',
      });
    if (attempt.status === 'landed') {
      const { landed } = attempt;
      const missing: Missing[] =
        landed === null
          ? [{ reason: 'landing_commit_missing', owner: 'machine' }]
          : lacking(target, 'audit', null, landed);
      decisions.push({
        kind: 'delivery',
        ...about(attempt),
        landed,
        counted: !missing.length,
        missing,
      });
    }
  }
  return decisions;
}

/** What holds every submission of the target. */
function holdsOf(target: TargetState): Missing[] {
  const holds: Missing[] = [];
  if (target.stop) holds.push({ ...target.stop, owner: 'repository_owner' });
  // Whatever happened since the last reading, the world is read again before the next effect.
  if (!target.fresh) holds.push({ reason: 'reading_outdated', owner: 'machine' });
  if (target.base !== null) holds.push(...lacking(target, 'audit', null, target.base));
  if (target.queue.length || target.pulls.some(({ queued }) => queued))
    holds.push({ reason: 'queue_busy', owner: 'machine' });
  const inFlight = target.attempts.find(isInFlight);
  if (inFlight)
    holds.push({
      reason: 'submission_in_flight',
      owner: 'machine',
      detail: `#${inFlight.handoff.pullRequest}`,
    });
  return holds;
}

function isInFlight({ effects, status, landed }: AttemptState): boolean {
  const over = status === 'returned' || (status === 'landed' && landed !== null);
  return effects.enqueue.outcome === 'present' && !over;
}

function unansweredEffect(target: TargetState) {
  for (const attempt of target.attempts)
    for (const effect of ['publish_records', 'enqueue'] as const) {
      const { outcome, base } = attempt.effects[effect];
      if (outcome === 'open' && base !== null)
        return { attempt, of: { effect, head: attempt.handoff.head, base } };
    }
  return undefined;
}

/** The attempts that may still be submitted, first come the one to submit first. */
function inOrder(target: TargetState): Candidate[] {
  const isNewest = (attempt: AttemptState): boolean =>
    target.attempts.findLast(
      ({ handoff }) => handoff.pullRequest === attempt.handoff.pullRequest,
    ) === attempt;
  const rank = ({ attempt, missing }: Candidate): readonly number[] => [
    // An attempt whose records are out is finished before another one starts.
    attempt.effects.publish_records.outcome === 'present' ? 1 : 0,
    placeOf(target, attempt.handoff.pullRequest),
    missing.some(isDependency) ? 0 : 1,
  ];
  // The sort is stable, so equal ranks keep the order of the handoffs.
  return target.attempts
    .filter((a) => a.status === 'active' && !isInFlight(a) && isNewest(a))
    .map((attempt) => ({ attempt, missing: missingOf(target, attempt) }))
    .sort((a, b) => {
      const [left, right] = [rank(a), rank(b)];
      const differing = left.findIndex((value, index) => value !== right[index]);
      return differing === -1 ? 0 : right[differing]! - left[differing]!;
    });
}

/** What this attempt itself still lacks, whatever the target is waiting for. */
function missingOf(target: TargetState, { handoff, effects }: AttemptState): Missing[] {
  const { pullRequest, head } = handoff;
  const missing: Missing[] = [];
  const byOwner = (reason: string) => missing.push({ reason, owner: 'package_owner' });
  const pull = target.pulls.find((other) => other.pullRequest === pullRequest);
  if (!pull) missing.push({ reason: 'pull_missing', owner: 'machine' });
  else {
    if (pull.state !== 'open') byOwner(`pull_${pull.state}`);
    if (pull.draft) byOwner('pull_draft');
    if (pull.head !== head) byOwner('head_moved');
  }
  missing.push(
    ...lacking(target, 'ci', pullRequest, head),
    ...lacking(target, 'queue_gate', pullRequest, head),
    ...lacking(target, 'review', pullRequest, head),
    ...lacking(
      target,
      'preliminary',
      pullRequest,
      target.base === null ? '' : preliminarySubject(head, target.base, handoff.pinVersion),
    ),
  );
  for (const dependency of handoff.dependencies)
    if (!isAudited(target, dependency))
      missing.push({ reason: DEPENDENCY, owner: 'machine', detail: `#${dependency}` });
  const { outcome, base } = effects.publish_records;
  if (outcome === 'present' && base !== target.base) byOwner('records_superseded');
  missing.push(...heldBack(target, pullRequest));
  return missing;
}

const DEPENDENCY = 'dependency_not_audited';

function isDependency({ reason }: Missing): boolean {
  return reason === DEPENDENCY;
}

/** Only machine work takes a place in preparation; who waits for a person or a model gives it back. */
function isPreparable({ missing }: Candidate): boolean {
  const work = missing.filter(isWork);
  return work.length > 0 && work.every((m) => m.owner === 'machine' && !isDependency(m));
}

/** A gate stops submissions only, so preparation looks past it. */
function isWork({ reason }: Missing): boolean {
  return reason !== 'held_by_gate';
}

function isAskable({ reason }: Missing): boolean {
  return reason === 'preliminary_missing' || reason === 'preliminary_superseded';
}

function isAudited(target: TargetState, pullRequest: number): boolean {
  const pull = target.pulls.find((other) => other.pullRequest === pullRequest);
  return (
    pull?.state === 'merged' &&
    pull.landed !== null &&
    !lacking(target, 'audit', null, pull.landed).length
  );
}

/** Nothing when the evidence for exactly this subject is green, else what is wrong with it. */
function lacking(
  target: TargetState,
  fact: Fact,
  pullRequest: number | null,
  subject: string,
): Missing[] {
  const known = target.evidence.filter((e) => e.fact === fact && e.pullRequest === pullRequest);
  const result =
    known.find((evidence) => evidence.subject === subject)?.result ??
    (known.length ? 'superseded' : 'missing');
  if (result === 'green') return [];
  const missing = { reason: `${fact}_${result}`, owner: responsibleFor(fact, result) };
  return [fact === 'audit' ? { ...missing, detail: subject } : missing];
}

function responsibleFor(fact: Fact, result: Result): Responsible {
  if (result === 'ambiguous') return 'repository_owner';
  if (result === 'red' || result === 'skipped')
    return fact === 'audit' ? 'repository_owner' : 'package_owner';
  return fact === 'review' ? 'reviewer' : 'machine';
}
