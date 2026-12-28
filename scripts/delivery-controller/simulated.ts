// A world in memory with a queue, an audit and a writer that can fail at every point. It carries out
// whatever it is told and judges nothing, so that a wrong decision shows in its log.
import type { Observer } from './controller.ts';
import type { Storage } from './journal.ts';
import { AnswerLost, type EffectIntent, type Effects } from './effects.ts';
import {
  preliminarySubject,
  type ControllerEvent,
  type EffectName,
  type EventBody,
  type Evidence,
  type Limits,
  type Pull,
  type Result,
  type Target,
} from './model.ts';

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
  const answered = new Map<string, Result>();
  const happened: Record<EffectName, Set<string>> = {
    publish_records: new Set(),
    enqueue: new Set(),
  };
  const log: string[] = [];
  let tip = base;
  let queue: number[] = [];
  let reads = 0;

  function setAudit(commit: string, result: Result): void {
    audits.set(commit, { attempt: (audits.get(commit)?.attempt ?? 0) + 1, result });
  }

  function carryOut(effect: EffectName, { attempt, head, base }: EffectIntent, act: () => void) {
    const at = world.fault?.effect === effect ? world.fault.at : null;
    if (at) world.fault = null;
    if (at === 'crash_before') throw new SimulatedCrash();
    if (at === 'request_lost') throw new AnswerLost();
    log.push(`${effect} ${attempt} ${head} on ${base}`);
    happened[effect].add(attempt);
    act();
    if (at === 'crash_after') throw new SimulatedCrash();
    if (at === 'unknown') world.unreadable = true;
    if (at === 'answer_lost' || at === 'unknown') throw new AnswerLost();
  }

  const wasDone = (effect: EffectName, attempt: string) =>
    world.unreadable ? 'unknown' : happened[effect].has(attempt) ? 'present' : 'absent';

  const world: World = {
    log,
    fault: null,
    now: '2026-12-28T00:00:00Z',
    limits: null,
    unreadable: false,
    setAudit,
    effects: {
      publishRecords: (intent) => carryOut('publish_records', intent, () => undefined),
      enqueue: (intent) =>
        carryOut('enqueue', intent, () => {
          states.delete(intent.pullRequest);
          queue.push(intent.pullRequest);
        }),
      recordsOf: ({ attempt }) => wasDone('publish_records', attempt),
      queueOf: ({ attempt }) => wasDone('enqueue', attempt),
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
    observer(asks) {
      for (const { pullRequest, head, base } of asks) {
        const pull = pulls.find((other) => other.pullRequest === pullRequest);
        answered.set(preliminarySubject(head, base), pull?.preliminary ?? 'green');
      }
      const events: ControllerEvent[] = [];
      const see = (body: EventBody): void => {
        reads += 1;
        events.push({ ...body, id: `seen-${reads}`, target });
      };
      const check = (evidence: Evidence): void => see({ type: 'evidence', evidence });

      see({ type: 'queue', entries: queue.map((n) => ({ pullRequest: n, entry: `entry-${n}` })) });
      see({ type: 'records', attempts: [...happened.publish_records] });
      for (const pull of pulls) {
        const { pullRequest, head } = pull;
        const state = states.get(pullRequest) ?? { state: 'open', landed: null };
        const queued = queue.includes(pullRequest);
        see({
          type: 'pull',
          pull: { pullRequest, head, draft: pull.draft ?? false, queued, ...state },
        });
        const about = { pullRequest, subject: head, run: null, attempt: 1 };
        check({ ...about, fact: 'ci', result: pull.ci ?? 'green' });
        check({ ...about, fact: 'queue_gate', result: pull.queueGate ?? 'green' });
        check({ ...about, fact: 'review', result: pull.review ?? 'green' });
        for (const [subject, result] of answered)
          if (subject.startsWith(`${head}@`))
            check({ ...about, fact: 'preliminary', subject, result });
      }
      see({ type: 'tip', commit: tip });
      see({ type: 'limits', commit: tip, limits: world.limits });
      for (const [subject, { attempt, result }] of audits)
        check({ fact: 'audit', pullRequest: null, subject, run: 1, attempt, result });
      return events;
    },
  };
  setAudit(base, 'green');
  return world;
}
