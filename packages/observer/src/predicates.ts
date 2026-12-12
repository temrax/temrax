// Predicate plug-ins decide whether a delivery counts as checked (REQ-OBS-004). The product's
// default asks for a known merge, a last complete green verification before it with a valid gate,
// and a last valid approval per review assignment; the interim predicate asks only what a project
// without its own verification and gate records can show locally.
import type { ObserverEvent } from '@temrax/schema/observer-event';
import { checkMerges, type DeliveryMerge } from './deliveries.ts';

/** What Git says about a delivery: its merges on the main line. */
export interface DeliveryFacts {
  readonly delivery: string;
  readonly merges: readonly DeliveryMerge[];
}

export type PredicateReason =
  | 'merge_unknown'
  | 'verification_missing'
  | 'verification_order_unknown'
  | 'verification_not_green'
  | 'review_missing'
  | 'review_order_unknown'
  | 'review_not_approved'
  | 'pinned_approval_missing';

export interface Judgement {
  readonly checked: boolean;
  /** Why the delivery is not checked; empty when it is. */
  readonly reasons: readonly PredicateReason[];
}

export interface DeliveryPredicate {
  /** The name a configuration selects the predicate by (`observation.predicate`). */
  readonly id: string;
  judge(facts: DeliveryFacts, events: readonly ObserverEvent[]): Judgement;
}

type Of<K extends ObserverEvent['kind']> = Extract<ObserverEvent, { kind: K }>;

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

/** Checks delivery facts by exact shape: an identifier and merges of that delivery. */
export function checkFacts(facts: unknown): DeliveryFacts {
  if (typeof facts !== 'object' || facts === null || Array.isArray(facts))
    throw new TypeError('delivery facts must be an object');
  const { delivery, merges } = facts as Record<string, unknown>;
  if (typeof delivery !== 'string' || !IDENTIFIER.test(delivery))
    throw new TypeError('a delivery must be an identifier');
  if (!checkMerges(merges).every((merge) => merge.delivery === delivery))
    throw new TypeError('the merges of delivery facts must be merges of that delivery');
  return facts as DeliveryFacts;
}

const judgement = (reasons: readonly PredicateReason[]): Judgement => ({
  checked: reasons.length === 0,
  reasons,
});
const instant = (at: string) => Date.parse(at);
const lastMergeAt = (facts: DeliveryFacts) =>
  Math.max(...facts.merges.map((merge) => instant(merge.mergedAt)));
const ofDelivery = (event: ObserverEvent, delivery: string) => event.context.delivery === delivery;

// The last items by time; `null` when an item has no time, so no order exists.
function lastByTime<T extends ObserverEvent>(events: readonly T[]): readonly T[] | null {
  if (events.some((event) => event.occurredAt === null)) return null;
  const latest = Math.max(...events.map((event) => instant(event.occurredAt!)));
  return events.filter((event) => instant(event.occurredAt!) === latest);
}

const green = (run: Of<'verification_outcome'>) =>
  run.payload.status === 'passed' &&
  run.payload.complete === true &&
  run.payload.gateValid === true;

// The last verification before the merge must be green. One without time cannot be placed before
// the merge, so it never makes a delivery checked; a red one without time could have been the last,
// so it leaves the order unknown.
function verificationReasons(facts: DeliveryFacts, events: readonly ObserverEvent[]) {
  const mergedAt = lastMergeAt(facts);
  const own = events.filter(
    (event): event is Of<'verification_outcome'> =>
      event.kind === 'verification_outcome' && ofDelivery(event, facts.delivery),
  );
  const runs = own.filter(
    (event) => event.occurredAt !== null && instant(event.occurredAt) <= mergedAt,
  );
  if (runs.length === 0) return ['verification_missing'] as const;
  const last = lastByTime(runs)!;
  if (!last.every(green))
    return last.some(green)
      ? (['verification_order_unknown'] as const)
      : (['verification_not_green'] as const);
  const untimedRed = own.some((event) => event.occurredAt === null && !green(event));
  return untimedRed ? (['verification_order_unknown'] as const) : [];
}

type Review = Of<'review_outcome'>;

// A job can have two projections. Keep the router's original role, time and outcome for
// the predicate, even if its store record arrived in another collection. Never compare a
// round number across assignments, or use the order in which records reached the journal.
function reviewAssignments(delivery: string, events: readonly ObserverEvent[]) {
  const measured = new Map<string, Review[]>();
  const routed = new Set<string>();
  const rounds = new Map<string, { round: number; outcomes: Review[] }>();
  for (const event of events) {
    if (event.kind !== 'review_outcome' || !ofDelivery(event, delivery)) continue;
    if (event.source.adapter === 'router-result') routed.add(event.payload.result);
    if (event.payload.operation !== 'review') continue;
    const role = event.context.role ?? '';
    if (event.schemaVersion === 2 && event.source.adapter === 'review-verdict') {
      const { binding, round } = event.payload;
      if (binding === null || round === null) continue;
      const key = JSON.stringify([binding.repository, binding.pullRequest, binding.head, role]);
      const last = rounds.get(key);
      if (!last || last.round < round) rounds.set(key, { round, outcomes: [event] });
      else if (last.round === round) last.outcomes.push(event);
    } else {
      const outcomes = measured.get(role) ?? [];
      outcomes.push(event);
      measured.set(role, outcomes);
    }
  }
  const assignments = [...measured.values()];
  for (const { outcomes } of rounds.values()) {
    // Select the last round before removing its duplicate. Otherwise an older request
    // for changes could reappear as the last store-only verdict.
    const own = outcomes.filter((event) => !routed.has(event.payload.result));
    if (own.length && !measured.has(own[0]!.context.role ?? '')) assignments.push(own);
  }
  return assignments;
}

function reviewReasons(facts: DeliveryFacts, events: readonly ObserverEvent[]) {
  const assignments = reviewAssignments(facts.delivery, events);
  if (assignments.length === 0) return ['review_missing'] as const;
  const reasons = new Set<PredicateReason>();
  // A valid approval is finished, approves and leaves no blocker or major finding open.
  const approves = (review: Of<'review_outcome'>) =>
    review.payload.status === 'finished' &&
    review.payload.verdict === 'approve' &&
    review.payload.findings.blocker === 0 &&
    review.payload.findings.major === 0;
  for (const outcomes of assignments) {
    const last = lastByTime(outcomes);
    // Without times the last outcome is known only when every outcome agrees.
    const candidates = last ?? outcomes;
    if (candidates.every(approves)) continue;
    reasons.add(candidates.some(approves) ? 'review_order_unknown' : 'review_not_approved');
  }
  return [...reasons];
}

/**
 * The product's default (REQ-OBS-004): a known merge; the last complete green verification run of
 * the delivery before its last merge, with a valid gate; at least one review assignment and, for
 * each assignment (`context.role`), a last outcome that is a finished approval. QA and role calls
 * are no review. An order that the records cannot show is no approval.
 */
export const defaultPredicate: DeliveryPredicate = Object.freeze({
  id: 'default',
  judge(facts: DeliveryFacts, events: readonly ObserverEvent[]): Judgement {
    if (checkFacts(facts).merges.length === 0) return judgement(['merge_unknown']);
    return judgement([...verificationReasons(facts, events), ...reviewReasons(facts, events)]);
  },
});

/**
 * The interim predicate for a project that records no verification or gate of its own yet: merged
 * on the main line (Git), required checks passed (the main line's ruleset refuses a merge without
 * them, so a merge implies them; the records cannot show a bypass), and at least one valid approval
 * of the project's router bound to the delivery: a finished review outcome of the `router-result`
 * adapter with the verdict `approve` and no blocker or major finding.
 */
export const mergedWithRouterApprovalPredicate: DeliveryPredicate = Object.freeze({
  id: 'merged-router-approval',
  judge(facts: DeliveryFacts, events: readonly ObserverEvent[]): Judgement {
    if (checkFacts(facts).merges.length === 0) return judgement(['merge_unknown']);
    const approved = events.some(
      (event) =>
        event.kind === 'review_outcome' &&
        ofDelivery(event, facts.delivery) &&
        event.source.adapter === 'router-result' &&
        event.payload.operation === 'review' &&
        event.payload.status === 'finished' &&
        event.payload.verdict === 'approve' &&
        event.payload.findings.blocker === 0 &&
        event.payload.findings.major === 0,
    );
    return judgement(approved ? [] : ['pinned_approval_missing']);
  },
});

const predicates: ReadonlyMap<string, DeliveryPredicate> = new Map(
  [defaultPredicate, mergedWithRouterApprovalPredicate].map((predicate) => [
    predicate.id,
    predicate,
  ]),
);

/** The predicate a configuration names, or `null` for a name no plug-in carries. */
export function predicateById(id: string): DeliveryPredicate | null {
  return typeof id === 'string' ? (predicates.get(id) ?? null) : null;
}
