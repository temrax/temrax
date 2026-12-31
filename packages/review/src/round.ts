// Who reviews which round with which scope (REQ-REVIEW-006, -009): the command numbers the rounds of
// one role on one pull request from its stored records. Pure; `docs/design/review-command.md` is the
// note.
import type { RoundBudget } from './budget.ts';
import { changedItems, viewItems } from '@temrax/router';
import type { ReviewView } from '@temrax/router';

/** The newest stored record of the role, with its validity for the pull request now. */
export interface NewestRecord {
  readonly round: number;
  readonly digest: string;
  readonly validity:
    | { readonly status: 'effective' }
    | {
        readonly status: 'stale';
        readonly delta: { readonly paths: readonly string[] };
        readonly requiredPathsChanged?: true;
      };
}

export interface RoundInput {
  /** `null` when the role has no record on the pull request. */
  readonly newest: NewestRecord | null;
  /** Without a history every sequence number costs one unit. */
  readonly budget?: RoundBudget;
  readonly authorized?: boolean;
  /** The view of the pull request's pair now. */
  readonly view: ReviewView;
  readonly rounds: number;
  readonly shortCheck: boolean;
}

export type RoundPlan =
  /** The newest record still counts: no job runs, the record answers. */
  | { readonly status: 'current'; readonly round: number; readonly digest: string }
  | {
      readonly status: 'review';
      readonly round: number;
      /** Sorted view items the round requires. */
      readonly scope: readonly string[];
      /** The stale record's delta paths, sorted; empty in round 1. */
      readonly delta: readonly string[];
      /** Whether the scope is the delta alone. */
      readonly shortCheck: boolean;
      /** The required lists changed since the last round, so this one judges the whole change. */
      readonly whole?: true;
    }
  | {
      readonly status: 'blocked';
      readonly reason: {
        readonly code: 'rounds_exhausted';
        readonly detail: { readonly rounds: number; readonly round: number };
      };
    };

const sortedUnique = (items: readonly string[]) => [...new Set(items)].sort();

/**
 * Round 1 without a record; no job while the newest record is effective; round n + 1 by the same
 * role after a stale one. The first assessment and transitions cost units. A follow-up takes the
 * delta items and every changed item. A short check on the last permitted change takes just
 * the delta items only when every delta path has an item in the view.
 */
export function planRound(input: RoundInput): RoundPlan {
  const { newest, view, rounds, shortCheck, budget } = input;
  if (newest?.validity.status === 'effective')
    return { status: 'current', round: newest.round, digest: newest.digest };
  const round = (newest?.round ?? 0) + 1;
  const units = budget?.units ?? round;
  // A new PR needs its own record even for content already assessed in an extra round.
  const unchangedReplacement =
    !newest &&
    budget &&
    budget.history.length > 0 &&
    budget.delta.length === 0 &&
    !budget.inputsChanged;
  const exhausted = units > rounds && !unchangedReplacement;
  const refusal = {
    status: 'blocked',
    reason: { code: 'rounds_exhausted', detail: { rounds, round } },
  } as const;
  // A change to either required list needs a full round. An extra permission
  // only covers the delta and can never satisfy that requirement.
  const full = newest?.validity.requiredPathsChanged === true;
  if (exhausted && (!input.authorized || full)) return refusal;
  const changed = sortedUnique(changedItems(view));
  if (!newest && !exhausted)
    return { status: 'review', round, scope: changed, delta: [], shortCheck: false };
  const delta = sortedUnique(exhausted ? (budget?.delta ?? []) : newest!.validity.delta.paths);
  const items = viewItems(view);
  const deltaItems = delta.flatMap((path) =>
    (['base', 'candidate'] as const)
      .map((side) => `${side}:${path}`)
      .filter((item) => items.has(item)),
  );
  const complete =
    deltaItems.length > 0 &&
    delta.every((path) => items.has(`base:${path}`) || items.has(`candidate:${path}`));
  // An exception can never widen silently to a full review.
  if (exhausted && !complete) return refusal;
  const short = exhausted || (!full && shortCheck && units === rounds && complete);
  return {
    status: 'review',
    round,
    scope: short ? sortedUnique(deltaItems) : sortedUnique([...deltaItems, ...changed]),
    delta,
    shortCheck: short,
    ...(full ? { whole: true as const } : {}),
  };
}

function findingList(round: number, found: readonly string[]): readonly string[] {
  return found.length > 0
    ? ['', `Findings of round ${round - 1}:`, ...found.map((line) => `- ${line}`)]
    : [];
}

/**
 * What a follow-up judges. The first round read the whole change. When every later one reads it all
 * again, each finds something new in lines that nobody touched, and the rounds do not end.
 */
function followUp(round: number, found: readonly string[]): readonly string[] {
  return [
    `This is a follow-up. ${found.length > 0 ? `Check first whether the findings of round ${round - 1} below are cured. Then judge` : 'Judge'} the delta and what it touches.`,
    'A finding in lines that did not change since that round is a blocker or a major only when something could land that is not verified, reviewed or approved, or when the change harms the data, secrets or repository of its users. Otherwise it is minor.',
    ...findingList(round, found),
  ];
}

/**
 * The fixed English block appended to the caller's prompt, so the bound request names the round and
 * what it requires. A follow-up review passes the previous findings, or an empty list when
 * none need checking or can be read. A role passes no list.
 */
export function scopeBlock(
  role: string,
  plan: Extract<RoundPlan, { status: 'review' }>,
  rounds: number,
  found?: readonly string[],
): string {
  // The stored view may have named paths outside this round's view. Keep those out of the prompt.
  const required = new Set(plan.scope);
  const delta = plan.delta.filter(
    (path) => required.has(`base:${path}`) || required.has(`candidate:${path}`),
  );
  const kind =
    plan.round === 1 && plan.shortCheck
      ? 'This is a short check: review only the authorized delta.'
      : plan.round === 1
        ? 'This is the first review of the change.'
        : plan.shortCheck
          ? `This is a short check: review only the delta since round ${plan.round - 1}.`
          : `The change moved since round ${plan.round - 1}; review the change again, at least the delta.`;
  const follows = found !== undefined && plan.round > 1 && !plan.whole;
  const lines = [
    '## Review scope',
    '',
    ...(follows && !plan.shortCheck
      ? [
          `Role: ${role}. Round ${plan.round}. Head limit ${rounds}. The change moved since round ${plan.round - 1}.`,
          '',
          ...followUp(plan.round, found),
        ]
      : [`Role: ${role}. Round ${plan.round}. Head limit ${rounds}. ${kind}`]),
    ...(follows && plan.shortCheck && found.length > 0
      ? [
          '',
          'Check first whether the findings below are cured. If the delta does not show a cure, judge that finding from the current view. Then judge only the delta.',
          ...findingList(plan.round, found),
        ]
      : []),
    ...(delta.length > 0 ? ['', 'Delta paths:', ...delta.map((path) => `- ${path}`)] : []),
    '',
    'Required items of the view:',
    ...(plan.scope.length > 0 ? plan.scope.map((item) => `- ${item}`) : ['- none']),
  ];
  return `${lines.join('\n')}\n`;
}

/** The caller's prompt with the scope block after it. */
export function scopedPrompt(prompt: string, block: string): string {
  return `${prompt}${prompt.endsWith('\n') ? '' : '\n'}\n${block}`;
}
