// The state of every target, folded from its events. Pure: no clock, no random number, no I/O.
import { createHash } from 'node:crypto';

import {
  ControllerRefusal,
  EFFECT_TRIES,
  targetKey,
  type ControllerEvent,
  type EffectName,
  type Evidence,
  type Handoff,
  type OwnBody,
  type Pull,
  type ReadBack,
  type Reading,
  type Result,
  type Target,
} from './model.ts';
import {
  endCommand,
  reassignedTo,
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
  /** The tip that the record was meant to have; no other one is ever taken for it. */
  tip: string | null;
}

export interface AttemptState {
  readonly handoff: Handoff;
  status: 'active' | 'returned' | 'landed';
  returnedFor: string | null;
  landed: string | null;
  /** Whether its package was reassigned since; once that has ended, the package is anyone's. */
  isFree: boolean;
  /** The commits of its merge groups that were seen in the queue. */
  readonly groups: string[];
  readonly effects: Readonly<Record<EffectName, EffectState>>;
}

/** The newest run and attempt ever seen. `end`: how it ended, whatever is read after it. */
export type KnownEvidence = Evidence & { readonly end: Result | null };

/** With its kind, so that an accepted record never covers a landing of the same name. */
type Stranger = `${'record' | 'entry' | 'landing' | 'pull request'} ${string}`;

export interface TargetState {
  readonly target: Target;
  /** The ID of every event that counted; behind that of a reading the digest of its content. */
  readonly seen: string[];
  /** Whether the world was read after the last thing that happened. */
  fresh: boolean;
  /** In the order they were handed over. */
  readonly attempts: AttemptState[];
  /** What the last reading said; `base` is null until the first one. */
  base: string | null;
  queue: readonly number[];
  pulls: readonly Pull[];
  evidence: readonly KnownEvidence[];
  stop: { readonly reason: string; readonly detail: string } | null;
  /** What a foreign writer did, and what of it a person has reconciled. */
  readonly strangers: Stranger[];
  readonly accepted: Stranger[];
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

/** An event that changes nothing does not count: it is not seen, and a journal does not store it. */
function apply(state: State, event: ControllerEvent): void {
  const target = targetIn(state, event.target);
  const key = event.type === 'reading' ? `${event.id} ${digestOf(event)}` : event.id;
  if (target.seen.includes(key)) return;
  const isReused = target.seen.some((known) => known.split(' ')[0] === event.id);
  const before = JSON.stringify(target);
  if (event.type !== 'reading') act(target, event);
  else if (!isReused && event.basedOn === target.seen.length) takeOver(target, event);
  // Nothing of an outdated reading, or of one under the ID of another, counts, but it may have
  // seen what this state does not know.
  else target.fresh = false;
  if (JSON.stringify(target) === before) return;
  if (event.type !== 'reading') target.fresh = false;
  target.seen.push(key);
}

function digestOf(reading: Reading): string {
  return createHash('sha256').update(JSON.stringify(reading)).digest('hex');
}

function act(target: TargetState, event: OwnBody): void {
  switch (event.type) {
    case 'handoff':
      return addHandoff(target, event.handoff);
    case 'intent': {
      const effect = attemptOf(target, event.attempt).effects[event.effect];
      const { base, tip } = event;
      Object.assign(effect, { tries: effect.tries + 1, outcome: 'open', base, tip });
      return;
    }
    case 'result':
      return answerEffect(target, event);
    case 'reconciled':
      return reconcile(target);
    case 'session_authorised':
      return setRole(target, event.session, event.role);
    case 'session_revoked':
      return setRole(target, event.session, null);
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
    fresh: false,
    attempts: [],
    base: null,
    queue: [],
    pulls: [],
    evidence: [],
    stop: null,
    strangers: [],
    accepted: [],
    steering: unsteered(),
  };
  state.targets.push(added);
  return added;
}

/** Everything the reading says replaces what the one before said. */
function takeOver(target: TargetState, reading: Reading): void {
  const { tip, limits, queue, records, pulls, evidence } = reading;
  target.base = tip;
  target.queue = queue.map(({ pullRequest }) => pullRequest);
  target.pulls = pulls;
  target.evidence = weigh(target.evidence, evidence);
  setLimits(target, limits);
  for (const { pullRequest, entry } of queue) {
    const entered = target.attempts.findLast(
      ({ handoff, status, effects }) =>
        handoff.pullRequest === pullRequest &&
        status !== 'returned' &&
        ['open', 'present'].includes(effects.enqueue.outcome),
    );
    if (!entered) meetStranger(target, `entry ${entry}`, 'foreign_queue_entry', `#${pullRequest}`);
    else if (!entered.groups.includes(entry)) entered.groups.push(entry);
  }
  for (const pull of pulls) judgePull(target, pull);
  observeRecords(target, records);
  // A landing moved the base, so a tip that is still the one before it was read too early.
  target.fresh = !target.attempts.some(
    ({ landed, effects }) => landed !== null && effects.enqueue.base === tip,
  );
}

function addHandoff(target: TargetState, handoff: Handoff): void {
  if (target.attempts.some((attempt) => attempt.handoff.attempt === handoff.attempt)) return;
  // While a reassignment runs, the late answer of the former owner does not count.
  if ((reassignedTo(target, handoff.pullRequest) ?? handoff.owner) !== handoff.owner) return;
  const untried = (): EffectState => ({ tries: 0, outcome: 'none', base: null, tip: null });
  target.attempts.push({
    handoff,
    status: 'active',
    returnedFor: null,
    landed: null,
    isFree: false,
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
  { attempt: id, effect: name, outcome, tip }: Extract<OwnBody, { type: 'result' }>,
): void {
  const attempt = attemptOf(target, id);
  const effect = attempt.effects[name];
  // An answer that is none of the known ones is unknown; it never counts as untried.
  if (outcome !== 'present' && outcome !== 'absent') {
    effect.outcome = 'unknown';
    target.stop ??= { reason: `${name}_unknown`, detail: id };
    return;
  }
  if (name === 'publish_records')
    compareRecord(target, attempt, outcome === 'present' ? tip : undefined);
  else effect.outcome = outcome;
  if (effect.outcome === 'present') return;
  if (name === 'enqueue') {
    // What was seen while the entry was open was somebody else's.
    const { pullRequest } = attempt.handoff;
    for (const entry of attempt.groups.splice(0))
      meetStranger(target, `entry ${entry}`, 'foreign_queue_entry', `#${pullRequest}`);
    const pull = target.pulls.find((other) => other.pullRequest === pullRequest);
    if (pull) judgePull(target, pull);
  }
  if (effect.tries >= EFFECT_TRIES) target.stop ??= { reason: `${name}_not_taken`, detail: id };
}

function meetStranger(target: TargetState, id: Stranger, reason: string, detail: string): void {
  if (target.accepted.includes(id)) return;
  if (!target.strangers.includes(id)) target.strangers.push(id);
  target.stop ??= { reason, detail };
}

/** Takes exactly the intended tip for ours and no other; `undefined`: there is no record. */
function compareRecord(
  target: TargetState,
  attempt: AttemptState,
  found: string | null | undefined,
): void {
  const published = attempt.effects.publish_records;
  const wasThere = published.outcome === 'present';
  published.outcome = found === published.tip ? 'present' : 'absent';
  if (found === published.tip || (found === undefined && !wasThere)) return;
  target.stop ??= { reason: 'records_changed', detail: attempt.handoff.attempt };
  if (found !== undefined)
    Object.assign(attempt, { status: 'returned', returnedFor: 'records_changed' });
}

/** The list is complete, so a confirmed record that is not on it is gone. */
function observeRecords(target: TargetState, records: Reading['records']): void {
  for (const { attempt: id } of records) {
    const known = target.attempts.find(({ handoff }) => handoff.attempt === id);
    if (!known?.effects.publish_records.tries)
      meetStranger(target, `record ${id}`, 'foreign_record', id);
  }
  for (const attempt of target.attempts) {
    const { publish_records: published, enqueue } = attempt.effects;
    const found = records.find((record) => record.attempt === attempt.handoff.attempt)?.tip;
    // The queue entry needs the records; after it they may go.
    const isNeeded = attempt.status === 'active' && ['none', 'absent'].includes(enqueue.outcome);
    if (isNeeded && (found !== undefined || published.outcome === 'present'))
      compareRecord(target, attempt, found);
  }
}

/** Only a confirmed entry of ours explains that a pull request is queued or has landed. */
function judgePull(target: TargetState, pull: Pull): void {
  const { pullRequest } = pull;
  const ofPull = target.attempts.filter((a) => a.handoff.pullRequest === pullRequest);
  // While our entry is open, it may be ours or somebody else's: the read-back comes first.
  if (ofPull.some(({ effects }) => effects.enqueue.outcome === 'open')) return;
  const ours = ofPull.findLast(
    ({ status, effects }) => status !== 'returned' && effects.enqueue.outcome === 'present',
  );
  if (pull.state === 'merged') {
    const wrong = ours && wrongLanding(ours, pull);
    if (wrong) Object.assign(ours, { status: 'returned', returnedFor: wrong });
    else land(ofPull, pull, ours);
    // One that we never tried to enter may land by itself.
    if (wrong || (!ours && ofPull.some(({ effects }) => effects.enqueue.tries > 0)))
      meetStranger(target, `landing ${pullRequest}`, 'foreign_landing', `#${pullRequest}`);
  } else if (pull.queued) {
    if (ours?.handoff.head !== pull.head)
      meetStranger(target, `pull request ${pullRequest}`, 'foreign_queue_entry', `#${pullRequest}`);
  } else if (ours?.status === 'active')
    // State and queue entry were read at one moment after the entry was confirmed.
    Object.assign(ours, { status: 'returned', returnedFor: pull.dropReason ?? 'queue_dropped' });
}

/** Why this landing is not the one that our entry leads to, or null. */
function wrongLanding({ handoff, groups }: AttemptState, { head, landed }: Pull): string | null {
  if (head !== handoff.head) return 'landed_with_another_head';
  const isOurs = landed === null || !groups.length || groups.includes(landed);
  return isOurs ? null : 'landed_with_another_commit';
}

/**
 * One landing belongs to one attempt, so that a later handoff cannot count it again. It moves when
 * the entry of another attempt is confirmed after it was given to this one.
 */
function land(ofPull: readonly AttemptState[], pull: Pull, ours: AttemptState | undefined): void {
  const holder = ofPull.find((attempt) => attempt.status === 'landed' && attempt !== ours);
  const landing = ours ?? holder ?? ofPull.findLast(({ status }) => status === 'active');
  if (landing?.handoff.head !== pull.head) return;
  const landed = landing.landed ?? holder?.landed ?? pull.landed;
  if (holder) Object.assign(holder, { status: 'active', landed: null });
  Object.assign(landing, { status: 'landed', landed });
}

const FINAL: readonly Result[] = ['green', 'red', 'skipped', 'ambiguous'];

/**
 * What is said now, against what was known: one answer for each fact, pull request and subject. Of
 * what is no longer said only its run is kept.
 */
function weigh(known: readonly KnownEvidence[], said: readonly Evidence[]): KnownEvidence[] {
  const about = (one: Evidence) => JSON.stringify([one.fact, one.pullRequest, one.subject]);
  const before = new Map(known.map((old) => [about(old), old]));
  const now = new Map<string, KnownEvidence>();
  // The older run first and the one without a run last, so that the place in a reading decides
  // nothing; of one attempt the green answer first, because any other one takes it away.
  const rank = ({ run, attempt, result }: Evidence) =>
    [run ?? Number.MAX_SAFE_INTEGER, attempt, result === 'green' ? 0 : 1] as const;
  const inOrder = said.toSorted((a, b) => {
    const [left, right] = [rank(a), rank(b)];
    return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
  });
  for (const one of inOrder)
    now.set(about(one), against(now.get(about(one)) ?? before.get(about(one)), one));
  const unsaid = known.filter((old) => old.run !== null && !now.has(about(old)));
  return [...now.values(), ...unsaid.map((old) => ({ ...old, result: 'missing' as const }))];
}

/** An older attempt never outweighs a newer one, and one attempt has one end. */
function against(known: KnownEvidence | undefined, said: Evidence): KnownEvidence {
  const end = FINAL.includes(said.result) ? said.result : null;
  if (!known || known.run === null) return { ...said, end };
  // Without a run it can take an answer away, but it cannot turn it green.
  if (said.run === null)
    return { ...known, result: said.result === 'green' ? 'superseded' : said.result };
  const order = said.run - known.run || said.attempt - known.attempt;
  if (order < 0) return { ...known, result: 'superseded' };
  if (order > 0 || known.end === null) return { ...said, end };
  if (known.end === 'ambiguous' || (end !== null && end !== known.end))
    return { ...said, result: 'ambiguous', end: 'ambiguous' };
  return { ...said, end: known.end };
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
