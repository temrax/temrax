// One step at a time: observe, reconcile, decide, at most one effect. Needs no running model; what
// only a model or a person can supply is named with its owner and left to them.
import { perform, readBack, type Effects } from './effects.ts';
import type { Journal } from './journal.ts';
import {
  targetKey,
  type AskDecision,
  type ControllerEvent,
  type Decision,
  type Target,
} from './model.ts';
import { endDueCommands } from './commands.ts';
import { decide } from './policy.ts';

/**
 * Reads the world once, puts the number of this reading on everything it saw, and answers the asks it
 * can; an ask it cannot answer stays open.
 */
export type Observer = (
  asks: readonly AskDecision[],
  reading: number,
) => readonly ControllerEvent[];

export interface StepReport {
  /** The effect or read-back of this step, if there was one. */
  readonly did: string | null;
  /** Whether anything new was recorded; when not, another step would do nothing either. */
  readonly changed: boolean;
  readonly decisions: readonly Decision[];
}

/** Records what the observer sees and decides anew. Touches nothing outside the journal. */
export function observe(journal: Journal, observer: Observer, now: string): readonly Decision[] {
  endDueCommands(journal, now);
  const asks = decide(journal.state).filter((decision) => decision.kind === 'ask_preliminary');
  for (const event of observer(asks, journal.length)) journal.record(event);
  return decide(journal.state);
}

export function step(
  journal: Journal,
  target: Target,
  observer: Observer,
  effects: Effects,
  now: string,
): StepReport {
  const before = journal.length;
  const own = observe(journal, observer, now).filter((d) => d.target === targetKey(target));
  const unanswered = own.find((decision) => decision.kind === 'read_back');
  const submit = own.find((decision) => decision.kind === 'submit');
  let did: string | null = null;
  if (unanswered) did = readBack(journal, target, effects, unanswered);
  else if (submit) did = perform(journal, target, effects, submit);
  return { did, changed: journal.length > before, decisions: decide(journal.state) };
}

/** Steps until nothing changes any more; answers what was done and what is left to whom. */
export function runUntilIdle(
  journal: Journal,
  target: Target,
  observer: Observer,
  effects: Effects,
  now: string,
): { readonly did: readonly string[]; readonly decisions: readonly Decision[] } {
  const did: string[] = [];
  for (;;) {
    const report = step(journal, target, observer, effects, now);
    if (report.did !== null) did.push(report.did);
    if (!report.changed) return { did, decisions: report.decisions };
  }
}

const NAMES = {
  machine: 'machine check',
  reviewer: 'reviewer',
  package_owner: 'package owner',
  repository_owner: 'repository owner',
  architect: 'architect',
} as const;

export function shortened(text: string): string {
  return text.replace(/\b([0-9a-f]{8})[0-9a-f]{32}\b/gu, '$1');
}

/** One line for people. A judgement that is missing names whose it is. */
export function describe(decision: Decision): string {
  const list = (packageOwner?: string): string => {
    if (!('missing' in decision)) return '';
    return decision.missing
      .map(({ reason, owner, detail }) => {
        const who = owner === 'package_owner' ? `${NAMES[owner]} ${packageOwner}` : NAMES[owner];
        return `${reason}${detail ? ` ${detail}` : ''} (${who})`;
      })
      .join(', ');
  };
  const line = (): string => {
    switch (decision.kind) {
      case 'hold': {
        const isRed = decision.missing.some(({ reason }) => reason === 'audit_red');
        return `hold: ${list()}${isRed ? '; the repository owner has to decide, no repair is authorised here' : ''}`;
      }
      case 'submit':
        return `submit #${decision.pullRequest}: ${decision.effect} at ${decision.head} on ${decision.base}`;
      case 'ask_preliminary':
        return `ask #${decision.pullRequest}: preliminary decision at ${decision.head} on ${decision.base}`;
      case 'read_back':
        return `read back #${decision.pullRequest}: ${decision.effect}`;
      case 'wait':
        return decision.missing.length
          ? `wait #${decision.pullRequest} [${decision.stock}]: ${list(decision.packageOwner)}`
          : `ready #${decision.pullRequest}`;
      case 'returned':
        return `returned #${decision.pullRequest} to ${decision.packageOwner}: ${decision.reason}`;
      case 'delivery':
        return decision.counted
          ? `counted #${decision.pullRequest} at ${decision.landed}`
          : `awaiting audit #${decision.pullRequest} at ${decision.landed ?? 'unknown'}: ${list()}`;
    }
  };
  return shortened(line());
}
