// What a merge queue decided about the commit it landed. The queue builds that commit itself and the
// gate judges it, so its record shows for the landed commit what a stored decision shows for a head.
import type { ObserverEvent } from '@temrax/schema/observer-event';
import type { DeliveryMerge, LandingDecision } from './deliveries.ts';
import type { DeliveryFacts } from './predicates.ts';

type GateDecision = Extract<ObserverEvent, { kind: 'gate_decision' }>;
const open = ({ payload: { decision, reasonCount } }: GateDecision) =>
  (decision === 'merge' || decision === 'would-merge') && reasonCount === 0;

/** The last attempt of each run. A run without a decision to merge leaves the commit undecided. */
function decisionOf(
  merge: DeliveryMerge,
  judged: readonly GateDecision[],
): LandingDecision | undefined {
  const last = new Map<string | undefined, GateDecision>();
  for (const event of judged) {
    const { subject, attempt } = event.payload;
    if (subject.pullRequest !== merge.pullRequest || subject.tree !== merge.tree) continue;
    const previous = last.get(event.context.run);
    if (!previous || previous.payload.attempt! < attempt!) last.set(event.context.run, event);
  }
  const runs = [...last.values()];
  if (runs.length === 0 || !runs.every(open)) return undefined;
  const { base, head } = runs[0]!.payload.subject;
  // The event names neither the test result nor whether a review counted, so both stay open.
  return { base, head, headOnMain: head === merge.commit, verify: null, level: null };
}

/**
 * The facts with the queue's decision on each merge that has no stored one. An observing gate counts
 * as well: it would merge only without a reason against it.
 */
export function withQueueDecisions(
  facts: readonly DeliveryFacts[],
  events: readonly ObserverEvent[],
): DeliveryFacts[] {
  const judged = Map.groupBy(
    events.filter(
      (event): event is GateDecision =>
        event.kind === 'gate_decision' && event.payload.origin === 'queue',
    ),
    (event) => `${event.context.delivery}\n${event.payload.group}`,
  );
  return facts.map((item) => ({
    ...item,
    merges: item.merges.map((merge) => {
      if (merge.decision !== undefined) return merge;
      const own = judged.get(`${item.delivery}\n${merge.commit}`) ?? [];
      const decision = decisionOf(merge, own);
      return decision === undefined ? merge : { ...merge, decision };
    }),
  }));
}
