// Who reviews which round with which scope (REQ-REVIEW-006, -009): the command numbers the rounds of
// one role on one pull request from its stored records. Pure; `docs/design/review-command.md` is the
// note.
import { changedItems, viewItems } from '@temrax/router';
import type { ReviewView } from '@temrax/router';

/** The newest stored record of the role, with its validity for the pull request now. */
export interface NewestRecord {
  readonly round: number;
  readonly digest: string;
  readonly validity:
    | { readonly status: 'effective' }
    | { readonly status: 'stale'; readonly delta: { readonly paths: readonly string[] } };
}

export interface RoundInput {
  /** `null` when the role has no record on the pull request. */
  readonly newest: NewestRecord | null;
  /** Heads in record order. Without a history each record counts as a separate head. */
  readonly reviewedHeads?: readonly string[];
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
 * role after a stale one. The first head and each transition use the limit. A follow-up takes the
 * delta items and every changed item. A short check on the last permitted head takes just
 * the delta items only when every delta path has an item in the view.
 */
export function planRound(input: RoundInput): RoundPlan {
  const { newest, view, rounds, shortCheck } = input;
  const changed = sortedUnique(changedItems(view));
  if (newest === null)
    return { status: 'review', round: 1, scope: changed, delta: [], shortCheck: false };
  if (newest.validity.status === 'effective')
    return { status: 'current', round: newest.round, digest: newest.digest };
  const round = newest.round + 1;
  // A return to an earlier head is another change. Only consecutive repeats are free.
  const history = input.reviewedHeads;
  const heads =
    history === undefined
      ? round
      : 1 + history.filter((head, index) => head !== (history[index + 1] ?? view.candidate)).length;
  if (heads > rounds)
    return { status: 'blocked', reason: { code: 'rounds_exhausted', detail: { rounds, round } } };
  const delta = sortedUnique(newest.validity.delta.paths);
  const items = viewItems(view);
  const deltaItems = delta.flatMap((path) =>
    (['base', 'candidate'] as const)
      .map((side) => `${side}:${path}`)
      .filter((item) => items.has(item)),
  );
  const short =
    shortCheck &&
    heads === rounds &&
    deltaItems.length > 0 &&
    delta.every((path) => items.has(`base:${path}`) || items.has(`candidate:${path}`));
  return {
    status: 'review',
    round,
    scope: short ? sortedUnique(deltaItems) : sortedUnique([...deltaItems, ...changed]),
    delta,
    shortCheck: short,
  };
}

/**
 * The fixed English block appended to the caller's prompt, so the bound request names the round and
 * what it requires. The rendered review brief is a later step.
 */
export function scopeBlock(
  role: string,
  plan: Extract<RoundPlan, { status: 'review' }>,
  rounds: number,
): string {
  // The stored view may have named paths outside this round's view. Keep those out of the prompt.
  const required = new Set(plan.scope);
  const delta = plan.delta.filter(
    (path) => required.has(`base:${path}`) || required.has(`candidate:${path}`),
  );
  const kind =
    plan.round === 1
      ? 'This is the first review of the change.'
      : plan.shortCheck
        ? `This is a short check: review only the delta since round ${plan.round - 1}.`
        : `The change moved since round ${plan.round - 1}; review the change again, at least the delta.`;
  const lines = [
    '## Review scope',
    '',
    `Role: ${role}. Round ${plan.round}. Head limit ${rounds}. ${kind}`,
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
