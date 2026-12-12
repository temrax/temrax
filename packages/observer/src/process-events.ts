// The beginning of a process interval has no delivery or session. It never opens a work window.
import type { ObservationStream, ObserverEvent } from '@temrax/schema/observer-event';
import type { Landing } from './deliveries.ts';
import { sha256 } from './digest.ts';
import { fullId } from './local-git.ts';
import { changedGroups, type ProcessRevision } from './process-state.ts';

const CHANGE = 'process-change';
export const MARK_SOURCE = 'observe-mark';
export const SIZE_SOURCE = 'observe-size';
const groups = new Set(['configuration', 'pin', 'rules', 'tooling']);
const classes = new Map<string, SizeClass>([
  ['size_s', 'S'],
  ['size_m', 'M'],
  ['size_l', 'L'],
]);

type Clock = { readonly stream: ObservationStream; readonly observedAt: string };

/** The ordered range includes ordinary commits. Only a landing starts a comparison. */
export function processChanges(
  history: readonly ProcessRevision[],
  landings: readonly Landing[],
  clock: Clock,
): ObserverEvent[] {
  const byCommit = new Map(landings.map((landing) => [landing.commit, landing]));
  const changes: ObserverEvent[] = [];
  for (let index = 1; index < history.length; index++) {
    const after = history[index]!;
    const before = history[index - 1]!;
    const landing = byCommit.get(after.commit);
    if (landing?.base !== before.commit) continue;
    const changed = changedGroups(before, after).toSorted();
    if (changed.length === 0) continue;
    if (!changed.every((name) => groups.has(name))) throw new TypeError('unknown process group');
    changes.push({
      schemaVersion: 2,
      kind: 'time_span',
      source: { adapter: CHANGE, adapterVersion: 1, formatVersion: '1', clientVersion: null },
      eventId: sha256(`${CHANGE}\n${after.commit}`),
      occurredAt: landing.mergedAt,
      observedAt: clock.observedAt,
      stream: clock.stream,
      context: {},
      payload: {
        span: after.commit,
        phase: changed.join('_'),
        edge: 'start',
        activity: 'work',
        waitReason: null,
      },
    });
  }
  return changes;
}

export type SizeClass = 'S' | 'M' | 'L';
export type Boundary =
  | {
      readonly kind: 'change';
      readonly commit: string;
      readonly groups: readonly string[];
      readonly at: string;
    }
  | { readonly kind: 'mark'; readonly name: string; readonly at: string };

function factOf(event: ObserverEvent) {
  const { adapter, formatVersion } = event.source;
  if (
    event.kind !== 'time_span' ||
    formatVersion !== '1' ||
    event.occurredAt === null ||
    event.payload.edge !== 'start' ||
    event.payload.activity !== 'work' ||
    Object.keys(event.context).length !== 0
  )
    return null;
  const { span, phase } = event.payload;
  const at = event.occurredAt;
  if (adapter === MARK_SOURCE && phase === 'mark') return { kind: 'mark', name: span, at } as const;
  if (adapter === SIZE_SOURCE) {
    const size = classes.get(phase);
    return size ? ({ kind: 'size', delivery: span, size } as const) : null;
  }
  if (adapter !== CHANGE || !fullId.test(span) || event.eventId !== sha256(`${CHANGE}\n${span}`))
    return null;
  const changed = phase.split('_');
  if (!changed.every((name, i) => groups.has(name) && (i === 0 || name > changed[i - 1]!)))
    return null;
  return { kind: 'change', commit: span, groups: changed, at } as const;
}

export function validProcessEvent(event: ObserverEvent): boolean {
  const { adapter } = event.source;
  return (
    (adapter !== CHANGE && adapter !== SIZE_SOURCE && adapter !== MARK_SOURCE) ||
    event.kind === 'gap' ||
    factOf(event) !== null
  );
}

/** Use the journal after conflict resolution. A contradictory declaration leaves the class unknown. */
export function processEvents(events: readonly ObserverEvent[], stream: ObservationStream) {
  const boundaries: Boundary[] = [];
  const sizes = new Map<string, SizeClass | null>();
  for (const event of events) {
    if (event.stream !== stream) continue;
    const fact = factOf(event);
    if (!fact) continue;
    if (fact.kind !== 'size') boundaries.push(fact);
    else {
      const earlier = sizes.get(fact.delivery);
      sizes.set(fact.delivery, earlier === undefined || earlier === fact.size ? fact.size : null);
    }
  }
  return { boundaries, sizes };
}
