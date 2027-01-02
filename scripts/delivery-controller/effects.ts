// The only two things a delivery changes outside, kept apart as the real launcher does them, and the
// question that belongs to each. This folder holds one implementation: the simulated one.
import type { ReadBack, ReadBackDecision, SubmitDecision, Target } from './model.ts';
import { recordNext, type Journal } from './journal.ts';

export interface EffectIntent {
  readonly attempt: string;
  readonly pullRequest: number;
  readonly head: string;
  readonly base: string;
}

/**
 * A writer returns only when the effect is confirmed and throws `AnswerLost` when it cannot tell.
 * `queueOf` answers whether the entry EVER happened for this attempt, not whether it still shows: one
 * that has merged or was dropped meanwhile is `present`. `recordsOf` answers what is there now.
 */
export interface Effects {
  /** The tip that the record of this intent will have. Known before it is written, always the same. */
  tipFor(intent: EffectIntent): string;
  publishRecords(intent: EffectIntent, tip: string): void;
  enqueue(intent: EffectIntent): void;
  recordsOf(intent: EffectIntent): { readonly outcome: ReadBack; readonly tip: string | null };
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
): void {
  const { effect, attempt, base } = decision;
  const intent = intentOf(decision);
  const tip = effect === 'publish_records' ? effects.tipFor(intent) : null;
  recordNext(journal, target, { type: 'intent', effect, attempt, base, tip });
  try {
    if (tip === null) effects.enqueue(intent);
    else effects.publishRecords(intent, tip);
  } catch (error) {
    if (error instanceof AnswerLost) return;
    throw error;
  }
  recordNext(journal, target, { type: 'result', effect, attempt, outcome: 'present', tip });
}

export function readBack(
  journal: Journal,
  target: Target,
  effects: Effects,
  decision: ReadBackDecision,
): void {
  const { effect, attempt } = decision;
  const intent = intentOf(decision);
  const answer =
    effect === 'publish_records'
      ? effects.recordsOf(intent)
      : { outcome: effects.queueOf(intent), tip: null };
  recordNext(journal, target, { type: 'result', effect, attempt, ...answer });
}
