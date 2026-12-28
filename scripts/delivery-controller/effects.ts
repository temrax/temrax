// The only two things a delivery changes outside, kept apart as the real launcher does them, and the
// question that belongs to each. This folder holds one implementation: the simulated one.
import type { EffectName, ReadBack, ReadBackDecision, SubmitDecision, Target } from './model.ts';
import type { Journal } from './journal.ts';

export interface EffectIntent {
  readonly attempt: string;
  readonly pullRequest: number;
  readonly head: string;
  readonly base: string;
}

/**
 * A writer returns only when the effect is confirmed and throws `AnswerLost` when it cannot tell.
 * The read-backs answer whether the effect EVER happened for this attempt, not whether it still
 * shows: a queue entry that has merged or was dropped meanwhile is `present`.
 */
export interface Effects {
  publishRecords(intent: EffectIntent): void;
  enqueue(intent: EffectIntent): void;
  recordsOf(intent: EffectIntent): ReadBack;
  queueOf(intent: EffectIntent): ReadBack;
}

export class AnswerLost extends Error {
  override readonly name = 'AnswerLost';
}

function intentOf({ attempt, pullRequest, head, base }: EffectIntent): EffectIntent {
  return { attempt, pullRequest, head, base };
}

/** Intent, effect, result. Whatever ends it in between leaves an intent that is read back first. */
export function perform(
  journal: Journal,
  target: Target,
  effects: Effects,
  decision: SubmitDecision,
): string {
  const { effect, attempt, base, pullRequest } = decision;
  const id = `event-${journal.length + 1}`;
  journal.record({ id, target, type: 'intent', effect, attempt, base });
  try {
    if (effect === 'publish_records') effects.publishRecords(intentOf(decision));
    else effects.enqueue(intentOf(decision));
  } catch (error) {
    if (error instanceof AnswerLost) return `${effect} #${pullRequest}: no answer`;
    throw error;
  }
  return recordResult(journal, target, effect, decision, 'present');
}

export function readBack(
  journal: Journal,
  target: Target,
  effects: Effects,
  decision: ReadBackDecision,
): string {
  const intent = intentOf(decision);
  const outcome =
    decision.effect === 'publish_records' ? effects.recordsOf(intent) : effects.queueOf(intent);
  return `read back ${recordResult(journal, target, decision.effect, decision, outcome)}`;
}

function recordResult(
  journal: Journal,
  target: Target,
  effect: EffectName,
  { attempt, pullRequest }: EffectIntent,
  outcome: ReadBack,
): string {
  const id = `event-${journal.length + 1}`;
  journal.record({ id, target, type: 'result', effect, attempt, outcome });
  return `${effect} #${pullRequest}: ${outcome}`;
}
