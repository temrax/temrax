// Reconstruct both gate decisions from journal evidence alone. A digest covers the whole
// decision. The separate reasons prove the recorded projection is complete and consistent.
import type {
  GateDecisionPayload,
  GateReasonPayload,
  MergePayloadV2,
  ObservationStream,
  ObserverEvent,
  ObserverEventV2,
} from '@temrax/schema/observer-event';
import { readEvents } from './event-content.ts';

export type GateAgreement = 'equal' | 'different' | 'unknown';
type Decision = Extract<ObserverEventV2, { kind: 'gate_decision' }>;
type Reason = Extract<ObserverEventV2, { kind: 'gate_reason' }>;
type Children = ReadonlyMap<string, readonly Reason[]>;

function orderedBefore(a: GateReasonPayload, b: GateReasonPayload): boolean {
  for (const field of ['code', 'role', 'surface', 'record'] as const) {
    const left = a[field];
    const right = b[field];
    if (left !== right) return left === null || (right !== null && left < right);
  }
  return false;
}

function projection(parent: Decision, children: Children): string | null {
  const { reasonCount, decision, effectLevel } = parent.payload;
  const rows = children.get(parent.eventId) ?? [];
  if (rows.length !== reasonCount) return null;
  const tuples = [];
  let previous: GateReasonPayload | undefined;
  for (const [index, row] of rows
    .toSorted((a, b) => a.payload.position - b.payload.position)
    .entries()) {
    if (
      row.source.adapter !== parent.source.adapter ||
      row.context.delivery !== parent.context.delivery ||
      row.context.run !== parent.context.run ||
      row.payload.position !== index + 1 ||
      (previous !== undefined && !orderedBefore(previous, row.payload))
    )
      return null;
    const { code, role, surface, record } = row.payload;
    tuples.push([code, role, surface, record]);
    previous = row.payload;
  }
  return JSON.stringify([effectLevel, decision, tuples]);
}

function subjectOf({ subject }: GateDecisionPayload): string {
  return JSON.stringify([
    subject.repository,
    subject.pullRequest,
    subject.base,
    subject.head,
    subject.tree,
  ]);
}

// Reruns with different event IDs can agree. Never select a side by order or by the other digest.
function singleDecision(candidates: readonly Decision[], children: Children) {
  let single: { subject: string; digest: string; facts: string } | undefined;
  for (const event of candidates) {
    const facts = projection(event, children);
    if (facts === null) return undefined;
    const subject = subjectOf(event.payload);
    const digest = event.payload.digest;
    if (
      single &&
      (subject !== single.subject || digest !== single.digest || facts !== single.facts)
    )
      return undefined;
    single = { subject, digest, facts };
  }
  return single;
}

function compareLanding(
  merge: MergePayloadV2,
  decisions: readonly Decision[],
  children: Children,
): GateAgreement {
  if (merge.repository === null || merge.base === null) return 'unknown';
  const group = decisions.filter((event) => event.payload.group === merge.commit);
  const queue = singleDecision(group, children);
  if (!queue) return 'unknown';
  const { subject } = group[0]!.payload;
  if (
    subject.repository !== merge.repository ||
    subject.pullRequest !== merge.pullRequest ||
    subject.base !== merge.base ||
    subject.tree !== merge.tree
  )
    return 'unknown';
  const local = singleDecision(
    decisions.filter(
      (event) => event.payload.origin === 'local' && subjectOf(event.payload) === queue.subject,
    ),
    children,
  );
  if (!local) return 'unknown';
  if (local.digest !== queue.digest) return 'different';
  return local.facts === queue.facts ? 'equal' : 'unknown';
}

/** Compare every landing of a delivery in one stream of an already chain-checked journal. */
export function compareGateDecisions(
  journalLines: readonly string[],
  stream: ObservationStream,
  delivery: string,
): GateAgreement {
  return gateComparisons(readEvents(journalLines, stream).events, stream)(delivery);
}

/** The same comparison over the report's single reading of the journal. */
export function gateComparisons(events: readonly ObserverEvent[], stream: ObservationStream) {
  const children = new Map<string, Reason[]>();
  const decisions = new Map<string, Decision[]>();
  const merges = new Map<string, Extract<ObserverEvent, { kind: 'merge' }>[]>();
  for (const event of events) {
    if (event.stream !== stream) continue;
    if (event.kind === 'gate_reason') {
      const id = event.payload.decisionId;
      const rows = children.get(id) ?? [];
      rows.push(event);
      children.set(id, rows);
    } else if (event.kind === 'gate_decision') {
      const id = event.context.delivery!;
      const rows = decisions.get(id) ?? [];
      rows.push(event);
      decisions.set(id, rows);
    } else if (event.kind === 'merge') {
      const id = event.payload.delivery;
      const rows = merges.get(id) ?? [];
      rows.push(event);
      merges.set(id, rows);
    }
  }
  return (delivery: string): GateAgreement => {
    const landings = merges.get(delivery) ?? [];
    if (!landings.length) return 'unknown';
    const commits = new Set(landings.map((landing) => landing.payload.commit));
    let agreement: GateAgreement = 'equal';
    for (const event of landings) {
      if (event.schemaVersion !== 2) continue;
      const merge = event.payload;
      commits.delete(merge.commit);
      const result = compareLanding(merge, decisions.get(delivery) ?? [], children);
      if (result === 'unknown') return 'unknown';
      if (result === 'different') agreement = 'different';
    }
    // A version 1 landing only has a commit and delivery. It needs a matching Git binding.
    return commits.size === 0 ? agreement : 'unknown';
  };
}
