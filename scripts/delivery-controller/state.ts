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
  /** The record as it was written or found. */
  tip: string | null;
}

export interface AttemptState {
  readonly handoff: Handoff;
  status: 'active' | 'returned' | 'landed';
  returnedFor: string | null;
  landed: string | null;
  /** The commits of its merge groups that were seen in the queue. */
  readonly groups: string[];
  readonly effects: Readonly<Record<EffectName, EffectState>>;
}

/** What was read last. `end`: how that run and attempt ended, whatever was read after it. */
export type KnownEvidence = Evidence & { readonly end: Result | null };

export interface TargetState {
  readonly target: Target;
  readonly seen: string[];
  /** The highest number of a reading, and what that reading has told so far. */
  reading: number;
  told: string[];
  /** In the order they were handed over. */
  readonly attempts: AttemptState[];
  readonly pulls: Pull[];
  readonly evidence: KnownEvidence[];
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

/** What a state says, to compare two of them; that something was read or arrived does not count. */
export function contentOf({ targets }: State): string {
  const arrival = { seen: undefined, reading: undefined, told: undefined };
  return JSON.stringify(targets.map((target) => ({ ...target, ...arrival })));
}

/**
 * Whether an event counts: an observation must not be older than what is known. A reading tells each
 * thing once, so the same thing again under the same number comes from an earlier reading, which had
 * said nothing new.
 */
function isCurrent(target: TargetState, event: ControllerEvent): boolean {
  const isRead = 'reading' in event;
  // What was read before the controller did or heard something does not know of it.
  const reading = isRead ? event.reading : target.seen.length;
  if (reading > target.reading) Object.assign(target, { reading, told: [] });
  if (!isRead) return true;
  const about =
    event.type === 'pull'
      ? event.pull.pullRequest
      : event.type === 'evidence' &&
        [event.evidence.fact, event.evidence.pullRequest, event.evidence.subject].join(' ');
  const thing = `${event.type} ${about}`;
  if (reading < target.reading || target.told.includes(thing)) return false;
  target.told.push(thing);
  return true;
}

function apply(state: State, event: ControllerEvent): void {
  const target = targetIn(state, event.target);
  if (target.seen.includes(event.id)) return;
  target.seen.push(event.id);
  if (!isCurrent(target, event)) return;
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
      for (const { pullRequest, entry } of event.entries) {
        const groups = enteredAttempt(target, pullRequest)?.groups;
        if (!groups) meetStranger(target, entry, 'foreign_queue_entry', `#${pullRequest}`);
        else if (!groups.includes(entry)) groups.push(entry);
      }
      return;
    case 'records':
      return observeRecords(target, event.records);
    case 'intent': {
      const effect = attemptOf(target, event.attempt).effects[event.effect];
      effect.tries += 1;
      effect.outcome = 'open';
      effect.base = event.base;
      return;
    }
    case 'result':
      return answerEffect(target, event);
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
    reading: 0,
    told: [],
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
  const untried = (): EffectState => ({ tries: 0, outcome: 'none', base: null, tip: null });
  target.attempts.push({
    handoff,
    status: 'active',
    returnedFor: null,
    landed: null,
    groups: [],
    effects: { publish_records: untried(), enqueue: untried() },
  });
}

function attemptOf(target: TargetState, id: string): AttemptState {
  const known = target.attempts.find(({ handoff }) => handoff.attempt === id);
  if (known) return known;
  throw new ControllerRefusal('event_without_handoff', 'an effect names an unknown attempt');
}

/** What the writer or the read-back answered. */
function answerEffect(
  target: TargetState,
  { attempt: id, effect: name, outcome, tip }: Extract<ControllerEvent, { type: 'result' }>,
): void {
  const attempt = attemptOf(target, id);
  const effect = attempt.effects[name];
  // An answer that is none of the known ones is unknown; it never counts as untried.
  effect.outcome = outcome === 'present' || outcome === 'absent' ? outcome : 'unknown';
  effect.tip = tip;
  if (effect.outcome === 'unknown') target.stop ??= { reason: `${name}_unknown`, detail: id };
  if (name === 'enqueue') {
    // What was observed while the entry was open is judged now.
    const { pullRequest } = attempt.handoff;
    if (outcome === 'absent')
      for (const entry of attempt.groups.splice(0))
        meetStranger(target, entry, 'foreign_queue_entry', `#${pullRequest}`);
    const pull = target.pulls.find((other) => other.pullRequest === pullRequest);
    if (pull && (pull.queued || pull.state === 'merged')) judgePull(target, pull);
  }
  if (outcome === 'absent' && effect.tries >= EFFECT_TRIES)
    target.stop ??= { reason: `${name}_not_taken`, detail: id };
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

/** The list is complete, so a record of ours that is not on it is gone. */
function observeRecords(
  target: TargetState,
  records: readonly { readonly attempt: string; readonly tip: string }[],
): void {
  for (const { attempt: id } of records) {
    const known = target.attempts.find(({ handoff }) => handoff.attempt === id);
    if (!known || !mayHaveHappened(known, 'publish_records'))
      meetStranger(target, id, 'foreign_record', id);
  }
  for (const attempt of target.attempts) {
    const published = attempt.effects.publish_records;
    const id = attempt.handoff.attempt;
    const tip = records.find((record) => record.attempt === id)?.tip;
    // The queue entry needs the records; after it they may go.
    const isNeeded = attempt.status === 'active' && !mayHaveHappened(attempt, 'enqueue');
    if (!isNeeded || published.outcome !== 'present' || tip === published.tip) continue;
    // Once a person has looked, what is there now is read back.
    published.outcome = 'unknown';
    target.stop ??= { reason: 'records_changed', detail: id };
  }
}

function observePull(target: TargetState, pull: Pull): void {
  putInPlace(target.pulls, pull, (other) => other.pullRequest === pull.pullRequest);
  // While our entry is open, it may be ours or somebody else's: the read-back comes first.
  if (enteredAttempt(target, pull.pullRequest)?.effects.enqueue.outcome !== 'open')
    judgePull(target, pull);
}

function judgePull(target: TargetState, pull: Pull): void {
  const { pullRequest } = pull;
  const entered = enteredAttempt(target, pullRequest);
  if (pull.queued && !entered)
    meetStranger(target, `pull-${pullRequest}`, 'foreign_queue_entry', `#${pullRequest}`);
  if (pull.state === 'merged') {
    const wrong = entered && wrongLanding(entered, pull);
    if (wrong) Object.assign(entered, { status: 'returned', returnedFor: wrong });
    else land(target, pull, entered);
    const newest = target.attempts.findLast((a) => a.handoff.pullRequest === pullRequest);
    // It is known that our entry did not arrive, so somebody else's did.
    if (wrong || (!entered && newest?.effects.enqueue.outcome === 'absent'))
      meetStranger(target, `landing-${pullRequest}`, 'foreign_landing', `#${pullRequest}`);
    return;
  }
  // The answer names state and queue entry at one moment, so "not queued" after a confirmed entry
  // means that the queue dropped it.
  if (entered?.status === 'active' && entered.effects.enqueue.outcome === 'present' && !pull.queued)
    Object.assign(entered, { status: 'returned', returnedFor: pull.dropReason ?? 'queue_dropped' });
}

/** Why this landing is not the one that our entry leads to, or null. */
function wrongLanding({ handoff, groups }: AttemptState, { head, landed }: Pull): string | null {
  if (head !== handoff.head) return 'landed_with_another_head';
  const isOurs = landed === null || !groups.length || groups.includes(landed);
  return isOurs ? null : 'landed_with_another_commit';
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
  const ended = FINAL.includes(evidence.result) ? evidence.result : null;
  let next: KnownEvidence = { ...evidence, end: ended };
  if (known && known.run !== null) {
    if (evidence.run === null) {
      // It can take an answer away, but only a run that is not older can turn it green.
      if (evidence.result === 'green') return;
      next = { ...known, result: evidence.result };
    } else {
      const order = evidence.run - known.run || evidence.attempt - known.attempt;
      if (order < 0) return;
      if (order === 0 && known.end !== null) {
        const end = ended === null || ended === known.end ? known.end : 'ambiguous';
        next = { ...evidence, end, result: end === 'ambiguous' ? end : evidence.result };
      }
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
