// Predicate plug-ins decide whether a delivery counts as checked (REQ-OBS-004). The product's
// default asks for a known merge and the gate's stored decision to merge that very content. Without
// one it asks for a last complete green verification before the merge with a valid gate, and a last
// valid approval per review assignment. The interim predicate asks only what a project without its
// own verification and gate records can show locally.
import type { ObserverEvent, TeamReview, TeamEvent } from '@temrax/schema/observer-event';
import { checkMerges, type DeliveryMerge, type OutcomeLevel } from './deliveries.ts';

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
  /** What was green, when the gate's decisions and the recorded reviews show it. */
  readonly level?: OutcomeLevel;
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
// The gate decides to merge only when everything the project requires was green, so its decision on
// every merge of the delivery needs no second look at single events. A queue's decision leaves open
// whether a review counted. Then only a recorded approval names the level.
function decided({ merges }: DeliveryFacts, approved: () => boolean): Judgement | null {
  if (!merges.every((merge) => merge.decision !== undefined)) return null;
  const levels = merges.map(
    ({ decision }) => decision!.level ?? (approved() ? 'tests + review' : null),
  );
  if (levels.includes(null)) return judgement([]);
  const reviewed = levels.every((level) => level === 'tests + review');
  return { ...judgement([]), level: reviewed ? 'tests + review' : 'tests' };
}
const instant = (at: string) => Date.parse(at);
const lastMergeAt = (facts: DeliveryFacts) =>
  Math.max(...facts.merges.map((merge) => instant(merge.mergedAt)));
const ofDelivery = (event: ObserverEvent, delivery: string) => event.context.delivery === delivery;

type Place = 'before' | 'after' | 'unknown';
/** The commit a run tested and its files. `null` where the record does not say it. */
interface Tested {
  readonly candidate: string;
  readonly tree: string | null;
}
const testedBy = (event: Of<'verification_outcome'>): Tested => ({
  candidate: event.payload.candidate,
  tree: event.schemaVersion === 2 ? event.payload.tree : null,
});

// Git stores the time of a merge in whole seconds, a run has milliseconds. Within the second of the
// merge the time decides nothing, so what the run tested does: the commit of the merge exists only
// after it, and another commit with the files that landed was tested for it.
function placeOf(at: string | null, tested: Tested | null, facts: DeliveryFacts): Place {
  if (at === null) return 'unknown';
  const landed = lastMergeAt(facts);
  const time = instant(at);
  if (time <= landed) return 'before';
  if (landed % 1000 !== 0 || time >= landed + 1000) return 'after';
  const last = facts.merges.filter((merge) => instant(merge.mergedAt) === landed);
  if (last.some(({ commit }) => commit === tested?.candidate)) return 'after';
  return last.some(({ tree }) => tree === tested?.tree) ? 'before' : 'unknown';
}

// The last items by time; `null` when an item has no time, so no order exists.
function lastByTime<T extends { readonly occurredAt: string | null }>(
  events: readonly T[],
): readonly T[] | null {
  if (events.some((event) => event.occurredAt === null)) return null;
  const latest = Math.max(...events.map((event) => instant(event.occurredAt!)));
  return events.filter((event) => instant(event.occurredAt!) === latest);
}

type Verification = Pick<
  Extract<TeamEvent, { kind: 'verification_outcome' }>,
  'occurredAt' | 'payload'
> & { readonly place: Place };
const green = (run: Verification) =>
  run.payload.status === 'passed' &&
  run.payload.complete === true &&
  run.payload.gateValid === true;

// The last verification before the merge must be green. One without a known place cannot be put before
// the merge, so it never makes a delivery checked; a red one without it could have been the last,
// so it leaves the order unknown.
function verificationReasons(own: readonly Verification[]) {
  const runs = own.filter(({ place }) => place === 'before');
  if (runs.length === 0) return ['verification_missing'] as const;
  const last = lastByTime(runs)!;
  if (!last.every(green))
    return last.some(green)
      ? (['verification_order_unknown'] as const)
      : (['verification_not_green'] as const);
  const unplacedRed = own.some((event) => event.place === 'unknown' && !green(event));
  return unplacedRed ? (['verification_order_unknown'] as const) : [];
}

type Review = Pick<Extract<TeamEvent, { kind: 'review_outcome' }>, 'occurredAt' | 'payload'> & {
  readonly context: { readonly role?: string | null };
};

export function reviewFact(event: Of<'review_outcome'>): TeamReview {
  const { status, verdict, findings, result } = event.payload;
  const store =
    event.schemaVersion === 2 && event.source.adapter === 'review-verdict' ? event.payload : null;
  const binding = store?.binding;
  return {
    result,
    origin: store ? 'store' : 'router',
    assignment: binding
      ? JSON.stringify([
          binding.repository,
          binding.pullRequest,
          binding.head,
          event.context.role ?? '',
        ])
      : null,
    round: store?.round ?? null,
    approved:
      status === 'finished' &&
      verdict === 'approve' &&
      findings.blocker === 0 &&
      findings.major === 0,
  };
}

// A job can have two projections. Keep the router's original role, time and outcome for
// the predicate, even if its store record arrived in another collection. Never compare a
// round number across assignments, or use the order in which records reached the journal.
function reviewAssignments(events: readonly Review[], routed: ReadonlySet<string>) {
  const measured = new Map<string, Review[]>();
  const rounds = new Map<string, { round: number; outcomes: Review[] }>();
  for (const event of events) {
    const role = event.context.role ?? '';
    if (event.payload.origin === 'store') {
      const { assignment: key, round } = event.payload;
      if (key === null || round === null) continue;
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

function reviewReasons(reviews: readonly Review[], routed: ReadonlySet<string>) {
  const assignments = reviewAssignments(reviews, routed);
  if (assignments.length === 0) return ['review_missing'] as const;
  const reasons = new Set<PredicateReason>();
  const approves = (review: Review) => review.payload.approved;
  for (const outcomes of assignments) {
    const last = lastByTime(outcomes);
    // Without times the last outcome is known only when every outcome agrees.
    const candidates = last ?? outcomes;
    if (candidates.every(approves)) continue;
    reasons.add(candidates.some(approves) ? 'review_order_unknown' : 'review_not_approved');
  }
  return [...reasons];
}

const approvedIn = (events: readonly ObserverEvent[], delivery: string) => () =>
  events.some(
    (event) =>
      event.kind === 'review_outcome' &&
      ofDelivery(event, delivery) &&
      event.payload.operation === 'review' &&
      reviewFact(event).approved,
  );

// An ancestor belongs to the cost of a pull request. Only the tree that landed can prove it.
function landedEvidence(facts: DeliveryFacts, events: readonly ObserverEvent[]) {
  const own = events.filter((event) => ofDelivery(event, facts.delivery));
  // Projects with their own delivery pattern judge assignments across the named delivery.
  if (!facts.merges.some((merge) => String(merge.pullRequest) === facts.delivery)) return own;
  // A reused pull number cannot identify which landing a result belongs to.
  if (facts.merges.length !== 1) return [];
  const merge = facts.merges[0]!;
  const heads = new Set([merge.commit]);
  const runs: Of<'verification_outcome'>[] = [];
  for (const event of own) {
    if (event.kind !== 'verification_outcome') continue;
    const { candidate } = event.payload;
    const tree = event.schemaVersion === 2 ? event.payload.tree : null;
    if (tree === null ? candidate !== merge.commit : tree !== merge.tree) continue;
    runs.push(event);
    if (placeOf(event.occurredAt, testedBy(event), facts) === 'before') heads.add(candidate);
  }
  // The router projection has no head. Its stored verdict binds the same result to one.
  const reviews = own.filter((event) => event.kind === 'review_outcome');
  const results = new Set<string>();
  for (const event of reviews) {
    if (event.schemaVersion !== 2 || event.payload.operation !== 'review') continue;
    const { binding } = event.payload;
    if (binding?.pullRequest === merge.pullRequest && heads.has(binding.head))
      results.add(event.payload.result);
  }
  return [...runs, ...reviews.filter((event) => results.has(event.payload.result))];
}

/**
 * The product's default (REQ-OBS-004): a known merge that the gate's decision let onto the main
 * line, a stored one or the merge queue's. Without that decision: the last complete green verification run of the
 * delivery before its last merge, with a valid gate; at least one review assignment and, for each
 * assignment (`context.role`), a last outcome that is a finished approval. QA and role calls are no
 * review. An order that the records cannot show is no approval.
 */
export const defaultPredicate: DeliveryPredicate = Object.freeze({
  id: 'default',
  judge(facts: DeliveryFacts, events: readonly ObserverEvent[]): Judgement {
    if (checkFacts(facts).merges.length === 0) return judgement(['merge_unknown']);
    const gate = decided(facts, approvedIn(events, facts.delivery));
    if (gate !== null) return gate;
    const reviews: Review[] = [];
    const runs: Verification[] = [];
    const routed = new Set<string>();
    for (const event of landedEvidence(facts, events)) {
      if (event.kind === 'verification_outcome')
        runs.push({ ...event, place: placeOf(event.occurredAt, testedBy(event), facts) });
      if (event.kind !== 'review_outcome') continue;
      if (event.source.adapter === 'router-result') routed.add(event.payload.result);
      if (event.payload.operation === 'review')
        reviews.push({
          occurredAt: event.occurredAt,
          context: event.context,
          payload: reviewFact(event),
        });
    }
    return judgement([...verificationReasons(runs), ...reviewReasons(reviews, routed)]);
  },
});

/**
 * The interim predicate for a project that does not record each verification or gate of its own: the
 * gate's decision as above, or merged on the main line (Git), required checks passed (the main line's ruleset refuses a merge without
 * them, so a merge implies them; the records cannot show a bypass), and at least one valid approval
 * of the project's router bound to the delivery: a finished review outcome of the `router-result`
 * adapter with the verdict `approve` and no blocker or major finding.
 */
export const mergedWithRouterApprovalPredicate: DeliveryPredicate = Object.freeze({
  id: 'merged-router-approval',
  judge(facts: DeliveryFacts, events: readonly ObserverEvent[]): Judgement {
    if (checkFacts(facts).merges.length === 0) return judgement(['merge_unknown']);
    const gate = decided(facts, approvedIn(events, facts.delivery));
    if (gate !== null) return gate;
    // The interim rule also serves projects that record only router results.
    // Once a run or a bound verdict is present, require evidence for the landed files.
    const own = events.filter((event) => ofDelivery(event, facts.delivery));
    const hasBinding = own.some(
      (event) =>
        event.kind === 'verification_outcome' ||
        (event.kind === 'review_outcome' &&
          event.schemaVersion === 2 &&
          event.payload.binding !== null),
    );
    const evidence = hasBinding || facts.merges.length !== 1 ? landedEvidence(facts, own) : own;
    const approved = evidence.some(
      (event) =>
        event.kind === 'review_outcome' &&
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

/** Restricted facts use the same ordering rules without reconstructing private events. */
export function judgeTeamDelivery(
  predicate: DeliveryPredicate,
  facts: DeliveryFacts,
  events: readonly TeamEvent[],
): Judgement {
  if (!checkFacts(facts).merges.length) return judgement(['merge_unknown']);
  const reviews = events.filter((event) => event.kind === 'review_outcome');
  const router = reviews.filter((event) => event.payload.origin === 'router');
  const known: readonly string[] = [defaultPredicate.id, mergedWithRouterApprovalPredicate.id];
  if (!known.includes(predicate.id)) throw new TypeError('Unknown team predicate');
  const gate = decided(facts, () => reviews.some((event) => event.payload.approved));
  if (gate !== null) return gate;
  if (predicate.id === mergedWithRouterApprovalPredicate.id)
    return judgement(
      router.some((event) => event.payload.approved) ? [] : ['pinned_approval_missing'],
    );
  // A shared record does not name what a run tested.
  const runs = events
    .filter((event) => event.kind === 'verification_outcome')
    .map((event) => ({ ...event, place: placeOf(event.occurredAt, null, facts) }));
  const routed = new Set(router.map((event) => event.payload.result));
  return judgement([...verificationReasons(runs), ...reviewReasons(reviews, routed)]);
}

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
