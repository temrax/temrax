// The state of every target, folded from its events. Pure: no clock, no random number, no I/O.
import {
  ControllerRefusal,
  EFFECT_TRIES,
  targetKey,
  type ControllerEvent,
  type EffectName,
  type Evidence,
  type Handoff,
  type Pull,
  type ReadBack,
  type Result,
  type Target,
} from './model.ts';
import {
  endCommand,
  ownerOf,
  receive,
  setLimits,
  setRole,
  unsteered,
  type Steering,
} from './steering.ts';

interface EffectState {
  tries: number;
  /** `open`: the intent is durable and nobody knows yet whether the effect happened. */
  outcome: 'none' | 'open' | ReadBack;
  base: string | null;
}

export interface AttemptState {
  readonly handoff: Handoff;
  status: 'active' | 'returned' | 'landed';
  returnedFor: string | null;
  landed: string | null;
  readonly effects: Readonly<Record<EffectName, EffectState>>;
}

export interface TargetState {
  readonly target: Target;
  readonly seen: string[];
  /** In the order they were handed over. */
  readonly attempts: AttemptState[];
  readonly pulls: Pull[];
  readonly evidence: Evidence[];
  base: string | null;
  /** Pull requests in the queue; null until the queue was read once. */
  queue: number[] | null;
  stop: { readonly reason: string; readonly detail: string } | null;
  /** Entries and records of a foreign writer, and those a person has reconciled. */
  readonly strangers: string[];
  readonly accepted: string[];
  readonly steering: Steering;
}

export interface State {
  readonly targets: TargetState[];
}

/** The state after these events, on top of an earlier state, which stays as it is. */
export function reduce(
  events: readonly ControllerEvent[],
  earlier: State = { targets: [] },
): State {
  const state = structuredClone(earlier);
  for (const event of events) apply(state, event);
  return state;
}

/** What a state says, to compare two of them; the record of an event ID alone does not count. */
export function contentOf({ targets }: State): string {
  return JSON.stringify(targets.map((target) => ({ ...target, seen: undefined })));
}

function apply(state: State, event: ControllerEvent): void {
  const target = targetIn(state, event.target);
  if (target.seen.includes(event.id)) return;
  target.seen.push(event.id);
  switch (event.type) {
    case 'handoff':
      return addHandoff(target, event.handoff);
    case 'pull':
      return observePull(target, event.pull);
    case 'evidence':
      return observeEvidence(target, event.evidence);
    case 'tip':
      target.base = event.commit;
      return;
    case 'queue':
      target.queue = event.entries.map(({ pullRequest }) => pullRequest);
      for (const { pullRequest, entry } of event.entries)
        if (!enteredAttempt(target, pullRequest))
          meetStranger(target, entry, 'foreign_queue_entry', `#${pullRequest}`);
      return;
    case 'records':
      for (const id of event.attempts) {
        const known = target.attempts.find(({ handoff }) => handoff.attempt === id);
        if (!known || !mayHaveHappened(known, 'publish_records'))
          meetStranger(target, id, 'foreign_record', id);
      }
      return;
    case 'intent': {
      const effect = effectOf(target, event);
      effect.tries += 1;
      effect.outcome = 'open';
      effect.base = event.base;
      return;
    }
    case 'result': {
      const effect = effectOf(target, event);
      effect.outcome = event.outcome;
      if (event.outcome === 'unknown')
        target.stop ??= { reason: `${event.effect}_unknown`, detail: event.attempt };
      if (event.outcome === 'absent' && effect.tries >= EFFECT_TRIES)
        target.stop ??= { reason: `${event.effect}_not_taken`, detail: event.attempt };
      return;
    }
    case 'reconciled':
      return reconcile(target);
    case 'limits':
      return setLimits(target.steering, event.commit, event.limits);
    case 'session_authorised':
      return setRole(target.steering, event.session, event.role);
    case 'session_revoked':
      return setRole(target.steering, event.session, null);
    case 'command':
      return receive(target, event.command, event.receivedAt);
    case 'command_ended':
      return endCommand(target.steering, event.command);
    default:
      throw new ControllerRefusal('event_unknown', 'the journal holds an event of unknown type');
  }
}

function targetIn(state: State, target: Target): TargetState {
  const known = state.targets.find((other) => targetKey(other.target) === targetKey(target));
  if (known) return known;
  const added: TargetState = {
    target,
    seen: [],
    attempts: [],
    pulls: [],
    evidence: [],
    base: null,
    queue: null,
    stop: null,
    strangers: [],
    accepted: [],
    steering: unsteered(),
  };
  state.targets.push(added);
  return added;
}

function addHandoff(target: TargetState, handoff: Handoff): void {
  if (target.attempts.some((attempt) => attempt.handoff.attempt === handoff.attempt)) return;
  // After a reassignment the late answer of the former owner does not count.
  if (ownerOf(target, handoff) !== handoff.owner) return;
  const untried = (): EffectState => ({ tries: 0, outcome: 'none', base: null });
  target.attempts.push({
    handoff,
    status: 'active',
    returnedFor: null,
    landed: null,
    effects: { publish_records: untried(), enqueue: untried() },
  });
}

function effectOf(
  target: TargetState,
  { attempt, effect }: { readonly attempt: string; readonly effect: EffectName },
): EffectState {
  const known = target.attempts.find(({ handoff }) => handoff.attempt === attempt);
  if (!known)
    throw new ControllerRefusal('event_without_handoff', 'an effect names an unknown attempt');
  return known.effects[effect];
}

function mayHaveHappened(attempt: AttemptState, effect: EffectName): boolean {
  return !['none', 'absent'].includes(attempt.effects[effect].outcome);
}

/** The attempt whose intent explains a queue entry of this pull request. */
function enteredAttempt(target: TargetState, pullRequest: number): AttemptState | undefined {
  return target.attempts.findLast(
    (attempt) =>
      attempt.handoff.pullRequest === pullRequest &&
      attempt.status !== 'returned' &&
      mayHaveHappened(attempt, 'enqueue'),
  );
}

function meetStranger(target: TargetState, id: string, reason: string, detail: string): void {
  if (target.accepted.includes(id)) return;
  if (!target.strangers.includes(id)) target.strangers.push(id);
  target.stop ??= { reason, detail };
}

/** Keeps the position, so that the same news read again leaves the state as it was. */
function putInPlace<T>(list: T[], item: T, same: (other: T) => boolean): void {
  const index = list.findIndex(same);
  if (index === -1) list.push(item);
  else list[index] = item;
}

function observePull(target: TargetState, pull: Pull): void {
  putInPlace(target.pulls, pull, (other) => other.pullRequest === pull.pullRequest);
  const entered = enteredAttempt(target, pull.pullRequest);
  if (pull.queued && !entered)
    meetStranger(target, `pull-${pull.pullRequest}`, 'foreign_queue_entry', `#${pull.pullRequest}`);
  if (entered && pull.state === 'merged' && pull.head !== entered.handoff.head) {
    Object.assign(entered, { status: 'returned', returnedFor: 'landed_with_another_head' });
    return meetStranger(
      target,
      `landing-${pull.pullRequest}`,
      'foreign_landing',
      `#${pull.pullRequest}`,
    );
  }
  if (pull.state === 'merged') return land(target, pull, entered);
  // The answer names state and queue entry at one moment, so "not queued" after a confirmed entry
  // means that the queue dropped it. While the entry is unconfirmed, the read-back comes first.
  if (entered?.status === 'active' && entered.effects.enqueue.outcome === 'present' && !pull.queued)
    Object.assign(entered, { status: 'returned', returnedFor: pull.dropReason ?? 'queue_dropped' });
}

function land(target: TargetState, pull: Pull, entered: AttemptState | undefined): void {
  const ofPull = target.attempts.filter((a) => a.handoff.pullRequest === pull.pullRequest);
  // One landing belongs to one attempt, so that a later handoff cannot count it again.
  const landing =
    entered ??
    ofPull.find(({ status }) => status === 'landed') ??
    ofPull.findLast(({ status }) => status === 'active');
  if (!landing || landing.handoff.head !== pull.head) return;
  landing.status = 'landed';
  landing.landed = pull.landed;
  if (!entered) return;
  const { enqueue } = entered.effects;
  enqueue.outcome = 'present';
  // The base moved with this landing, even if the tip was read a moment too early.
  if (pull.landed !== null && target.base === enqueue.base) target.base = pull.landed;
}

const FINAL: readonly Result[] = ['green', 'red', 'skipped', 'ambiguous'];

function observeEvidence(target: TargetState, evidence: Evidence): void {
  const sameSubject = (other: Evidence): boolean =>
    other.fact === evidence.fact &&
    other.pullRequest === evidence.pullRequest &&
    other.subject === evidence.subject;
  const known = target.evidence.find(sameSubject);
  let next = evidence;
  if (known && known.run !== null) {
    if (evidence.run === null) {
      // It can take an answer away, but only a run that is not older can turn it green.
      if (evidence.result === 'green') return;
      next = { ...known, result: evidence.result };
    } else {
      const order = evidence.run - known.run || evidence.attempt - known.attempt;
      if (order < 0) return;
      const contradicts = known.result !== evidence.result;
      if (order === 0 && contradicts && [known, evidence].every((e) => FINAL.includes(e.result)))
        next = { ...evidence, result: 'ambiguous' };
    }
  }
  putInPlace(target.evidence, next, sameSubject);
}

/** A person looked: what was foreign is accepted, and an unclear effect is read back once more. */
function reconcile(target: TargetState): void {
  target.stop = null;
  target.accepted.push(...target.strangers.splice(0));
  for (const { effects } of target.attempts)
    for (const effect of Object.values(effects)) {
      if (effect.outcome === 'unknown') effect.outcome = 'open';
      if (effect.outcome === 'absent') effect.tries = Math.min(effect.tries, EFFECT_TRIES - 1);
    }
}
