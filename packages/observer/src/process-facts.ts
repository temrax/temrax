// The parts of a process record that need the same attribution and Git snapshot as the analysis.
import type { ObserverEvent } from '@temrax/schema/observer-event';
import type { DeliveryFacts } from './predicates.ts';
import type { ChangeSize, ProcessRevision, ProcessState } from './process-state.ts';

export interface RoleRun {
  readonly role: string | null;
  readonly client: string | null;
  readonly model: string | null;
  readonly effort: string | null;
}

export interface ProcessFacts {
  readonly roles: readonly RoleRun[];
  readonly mergedAt: string | null;
  readonly size: ChangeSize | null;
  readonly atStart: ProcessState | null;
  readonly atMerge: ProcessState | null;
}

type Outcome = Extract<ObserverEvent, { kind: 'review_outcome' }>;
type Usage = Extract<ObserverEvent, { kind: 'usage' }>;

function unique(values: readonly (string | undefined)[]) {
  const seen = new Set(values.filter((value) => value !== undefined));
  return seen.size === 1 ? [...seen][0]! : null;
}

// Link only projections of the same job. A profile says which model ran, but the provider
// does not identify a client. An attempt can have run a different model from the final one.
export function roleRuns(
  events: readonly ObserverEvent[],
  attributedRole: (event: Usage) => string | undefined,
  resultOf: (event: Usage) => string | undefined,
): RoleRun[] {
  const results = new Map<string, Outcome[]>();
  const roles = new Set<string>();
  const runs = new Map<string, RoleRun>();
  function add(run: RoleRun) {
    runs.set(JSON.stringify(run), run);
  }
  for (const event of events) {
    if (event.kind === 'review_outcome') {
      const key = event.payload.result;
      const group = results.get(key) ?? [];
      group.push(event);
      results.set(key, group);
    }
    if ((event.kind === 'time_span' || event.kind === 'review_outcome') && event.context.role)
      roles.add(event.context.role);
  }
  for (const group of results.values()) {
    const client = unique(group.map((event) => event.context.client));
    for (const event of group) {
      if (event.schemaVersion !== 2 || !event.payload.profile) continue;
      const { model, effort } = event.payload.profile;
      add({ role: event.context.role ?? null, client, model, effort });
    }
  }
  for (const event of events) {
    if (event.kind !== 'usage' || event.source.adapter === 'router-job-record') continue;
    const group = results.get(resultOf(event) ?? '') ?? [];
    const role =
      event.context.role ?? attributedRole(event) ?? unique(group.map((item) => item.context.role));
    const client = event.context.client ?? null;
    const model = event.payload.model;
    const effort = event.schemaVersion === 2 ? event.payload.effort : null;
    add({ role, client, model, effort });
  }
  for (const run of runs.values()) if (run.role !== null) roles.delete(run.role);
  for (const role of roles) {
    const clients = events
      .filter((event) => event.context.role === role)
      .map((event) => event.context.client);
    add({ role, client: unique(clients), model: null, effort: null });
  }
  return [...runs.keys()].sort().map((key) => runs.get(key)!);
}

export function deliveryStart(events: readonly ObserverEvent[]): number | null {
  let start: number | null = null;
  for (const event of events) {
    if (event.kind !== 'time_span' || event.occurredAt === null) continue;
    const { phase, activity, edge } = event.payload;
    if (phase !== 'delivery' || activity !== 'work' || edge !== 'start') continue;
    const at = Date.parse(event.occurredAt);
    if (start === null || at < start) start = at;
  }
  return start;
}

function state(revision: ProcessRevision | undefined): ProcessState | null {
  return revision ? { commit: revision.commit, groups: revision.groups } : null;
}

export function gitFacts(
  delivery: DeliveryFacts,
  events: readonly ObserverEvent[],
  history: readonly ProcessRevision[],
): Omit<ProcessFacts, 'roles'> {
  // Platform time belongs to the ready interval. Only Git supplies the landing clock here.
  const merges = new Map<string, Set<number>>();
  const record = (commit: string, at: string) => {
    const instants = merges.get(commit) ?? new Set<number>();
    instants.add(Date.parse(at));
    merges.set(commit, instants);
  };
  for (const event of events)
    if (event.kind === 'merge' && event.schemaVersion === 2 && event.occurredAt !== null)
      record(event.payload.commit, event.occurredAt);
  for (const merge of delivery.merges) record(merge.commit, merge.mergedAt);
  const start = deliveryStart(events);
  const landing = merges.size === 1 ? [...merges][0] : undefined;
  const instant = landing?.[1].size === 1 ? [...landing[1]][0]! : null;
  const end = history.findIndex((revision) => revision.commit === landing?.[0]);
  const last = history[end];
  const first =
    start === null || (instant !== null && start > instant)
      ? undefined
      : history.findLast((revision, index) => (end < 0 || index < end) && revision.at <= start);
  return {
    mergedAt: instant === null ? null : new Date(instant).toISOString(),
    size: end > 0 ? last!.size : null,
    atStart: state(first),
    atMerge: state(last),
  };
}
