// A world in memory with a queue, an audit and a writer that can fail at every point. It carries out
// whatever it is told and judges nothing, so that a wrong decision shows in its log.
import { randomUUID } from 'node:crypto';

import type { Observer } from './controller.ts';
import type { Storage } from './journal.ts';
import { AnswerLost, type EffectIntent, type Effects } from './effects.ts';
import {
  preliminarySubject,
  type EffectName,
  type Evidence,
  type Limits,
  type Pull,
  type Result,
  type Target,
} from './model.ts';

/** The version of the pin that really judges here, whatever a handoff names. */
export const PILOT_PIN = 'pin-of-the-pilot';

/** What the world knows about one pull request; every check is green unless said otherwise. */
export interface SimulatedPull {
  readonly pullRequest: number;
  head: string;
  draft?: boolean;
  ci?: Result;
  queueGate?: Result;
  review?: Result;
  preliminary?: Result;
  /** The commit its merge group lands as. */
  readonly group: string;
  /** Set when the merge group fails: the reason why the queue drops it. */
  dropped?: string;
  /** The audit of its landing. */
  audit?: Result;
}

export interface Fault {
  readonly effect: EffectName;
  /** `unknown`: the answer is lost and the read-back cannot tell either. */
  readonly at: 'crash_before' | 'crash_after' | 'request_lost' | 'answer_lost' | 'unknown';
}

export class SimulatedCrash extends Error {
  override readonly name = 'SimulatedCrash';
}

/** Keeps the lines in memory, where they outlive a simulated crash. */
export function memoryStorage(): Storage {
  let text = '';
  return {
    read: () => text,
    append: (added) => void (text += added),
    cutTo: (kept) => void (text = kept),
  };
}

export interface World {
  readonly observer: Observer;
  readonly effects: Effects;
  /** Every effect that really happened: `enqueue <attempt> <head> on <base>`. */
  readonly log: readonly string[];
  /** The tip of every published record, by its attempt. */
  readonly records: Map<string, string>;
  /** Strikes once, at the next effect it names. */
  fault: Fault | null;
  /** The time that the controller is told; it stands still until somebody moves it. */
  now: string;
  /** The limits file on every base. */
  limits: Limits | null;
  /** While set, no read-back can tell what happened. */
  unreadable: boolean;
  /** Lets the pending audit or else the first queue entry finish; false when nothing was running. */
  advance(): boolean;
  setAudit(commit: string, result: Result): void;
  /** Lands somebody else's commit; without a result, no audit ran for it. */
  moveBase(commit: string, audit?: Result): void;
  enterForeign(pullRequest: number): void;
}

export function simulate(target: Target, base: string, pulls: readonly SimulatedPull[]): World {
  const states = new Map<number, Omit<Pull, 'pullRequest' | 'draft' | 'head' | 'queued'>>();
  const audits = new Map<string, { readonly attempt: number; readonly result: Result }>();
  /** Every preliminary decision that was given. */
  const answers: Evidence[] = [];
  const records = new Map<string, string>();
  const entered = new Set<string>();
  const log: string[] = [];
  let tip = base;
  let queue: number[] = [];

  function setAudit(commit: string, result: Result): void {
    audits.set(commit, { attempt: (audits.get(commit)?.attempt ?? 0) + 1, result });
  }

  function carryOut(effect: EffectName, { attempt, head, base }: EffectIntent, act: () => void) {
    const at = world.fault?.effect === effect ? world.fault.at : null;
    if (at) world.fault = null;
    if (at === 'crash_before') throw new SimulatedCrash();
    if (at === 'request_lost') throw new AnswerLost();
    log.push(`${effect} ${attempt} ${head} on ${base}`);
    act();
    if (at === 'crash_after') throw new SimulatedCrash();
    if (at === 'unknown') world.unreadable = true;
    if (at === 'answer_lost' || at === 'unknown') throw new AnswerLost();
  }

  const answerFor = (isThere: boolean) =>
    world.unreadable ? 'unknown' : isThere ? 'present' : 'absent';

  const world: World = {
    log,
    records,
    fault: null,
    now: '2026-12-28T00:00:00Z',
    limits: null,
    unreadable: false,
    setAudit,
    effects: {
      tipFor: ({ attempt, pullRequest, head, base }) =>
        JSON.stringify([attempt, pullRequest, head, base]),
      publishRecords: (intent, tip) =>
        carryOut('publish_records', intent, () => records.set(intent.attempt, tip)),
      enqueue: (intent) =>
        carryOut('enqueue', intent, () => {
          entered.add(intent.attempt);
          states.delete(intent.pullRequest);
          queue.push(intent.pullRequest);
        }),
      recordsOf({ attempt }) {
        const outcome = answerFor(records.has(attempt));
        return { outcome, tip: outcome === 'present' ? records.get(attempt)! : null };
      },
      queueOf: ({ attempt }) => answerFor(entered.has(attempt)),
    },
    moveBase(commit, audit) {
      tip = commit;
      if (audit) setAudit(commit, audit);
    },
    enterForeign: (pullRequest) => void queue.push(pullRequest),
    advance() {
      if (audits.get(tip)?.result === 'pending') {
        setAudit(tip, pulls.find(({ group }) => group === tip)?.audit ?? 'green');
        return true;
      }
      const pull = pulls.find(({ pullRequest }) => pullRequest === queue[0]);
      if (!pull) return false;
      queue = queue.slice(1);
      if (pull.dropped !== undefined) {
        states.set(pull.pullRequest, { state: 'open', landed: null, dropReason: pull.dropped });
        return true;
      }
      states.set(pull.pullRequest, { state: 'merged', landed: pull.group });
      tip = pull.group;
      setAudit(tip, 'pending');
      return true;
    },
    observer(asks, basedOn) {
      for (const { pullRequest, ...asked } of asks) {
        const pull = pulls.find((other) => other.pullRequest === pullRequest);
        if (!pull) continue;
        // The answer is about the pull request as it is now, whatever was asked.
        const subject = preliminarySubject(pull.head, tip, PILOT_PIN);
        if (subject !== preliminarySubject(asked.head, asked.base, asked.pin)) continue;
        const about = { pullRequest, subject, run: null, attempt: 1 };
        answers.push({ ...about, fact: 'preliminary', result: pull.preliminary ?? 'green' });
      }
      const groupOf = (n: number) =>
        pulls.find(({ pullRequest }) => pullRequest === n)?.group ?? `entry-${n}`;
      const evidence = [...answers];
      for (const { pullRequest, head, ci, queueGate, review } of pulls) {
        const about = { pullRequest, subject: head, run: null, attempt: 1 };
        evidence.push({ ...about, fact: 'ci', result: ci ?? 'green' });
        evidence.push({ ...about, fact: 'queue_gate', result: queueGate ?? 'green' });
        evidence.push({ ...about, fact: 'review', result: review ?? 'green' });
      }
      for (const [subject, audit] of audits)
        evidence.push({ fact: 'audit', pullRequest: null, subject, run: 1, ...audit });
      return {
        type: 'reading',
        id: `reading-${randomUUID()}`,
        target,
        basedOn,
        tip,
        limits: world.limits,
        queue: queue.map((n) => ({ pullRequest: n, entry: groupOf(n) })),
        records: [...records].map(([attempt, tip]) => ({ attempt, tip })),
        pulls: pulls.map(({ pullRequest, head, draft = false }) => ({
          pullRequest,
          head,
          draft,
          queued: queue.includes(pullRequest),
          ...(states.get(pullRequest) ?? { state: 'open', landed: null }),
        })),
        evidence,
      };
    },
  };
  setAudit(base, 'green');
  return world;
}
