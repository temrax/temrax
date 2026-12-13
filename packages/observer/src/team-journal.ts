import {
  readTeamEntry,
  teamAccount,
  type GapPayload,
  type TeamEvent,
  type TeamEntry,
} from '@temrax/schema/observer-event';
import { sha256 } from './digest.ts';
import { canonical } from './event-content.ts';
import { teamDestination, teamRef, teamRefs } from './git-ref-destination.ts';
import type { StreamLayout } from './layout.ts';
import { admitFact, failure, gap, refusal } from './team-facts.ts';

export interface Person {
  readonly account: string;
  readonly facts: Map<string, TeamEvent>;
  readonly gaps: GapPayload[];
}

export interface TeamJournal {
  readonly people: Map<string, Person>;
  readonly gaps: GapPayload[];
}

function sameFact(a: TeamEvent, b: TeamEvent) {
  return (
    canonical({ ...a, context: { ...a.context, account: null } }) ===
    canonical({ ...b, context: { ...b.context, account: null } })
  );
}

function revises(previous: TeamEvent, event: TeamEvent): boolean {
  const prior = {
    ...previous,
    context: {
      ...previous.context,
      delivery: previous.context.delivery ?? event.context.delivery,
      role:
        previous.context.delivery === null && event.context.delivery !== null
          ? (previous.context.role ?? event.context.role)
          : previous.context.role,
    },
  };
  if (prior.kind === 'usage' && event.kind === 'usage' && event.payload.superseded) {
    return sameFact(
      {
        ...prior,
        payload: { ...prior.payload, method: null, minNano: null, maxNano: null, superseded: true },
      },
      event,
    );
  }
  return sameFact(prior, event);
}

async function personJournal(
  layout: StreamLayout,
  person: Person,
  at: string,
  candidates?: readonly string[],
) {
  const { facts, gaps, account } = person;
  const destination = teamDestination(layout, account);
  let sequence = 0;
  let previous: string | null = null;
  const conflicts = new Set<string>();
  try {
    for await (const line of destination.lines()) {
      const { event } = readTeamEntry(line);
      const prior = facts.get(event.eventId);
      if (prior && !revises(prior, event)) conflicts.add(event.eventId);
      facts.set(event.eventId, event);
      previous = sha256(line);
      sequence++;
    }
  } catch (error) {
    gaps.push(failure(error));
    if (!facts.size) gaps.push(gap('source', 'missing_source'));
    return;
  } finally {
    for (const id of conflicts) {
      facts.delete(id);
      gaps.push(gap('source', 'invalid_record'));
    }
  }

  if (candidates && !conflicts.size) {
    const lines: string[] = [];
    const pending = new Map<string, TeamEvent>();
    for (const candidate of candidates) {
      let event = admitFact(candidate, account, layout.stream, at);
      const prior = pending.get(event.eventId) ?? facts.get(event.eventId);
      if (prior && sameFact(prior, event)) continue;
      if (prior && !revises(prior, event)) {
        event = refusal(account, layout.stream, sha256(candidate), gap('source', 'invalid_record'));
        if (pending.has(event.eventId) || facts.has(event.eventId)) continue;
      }
      const entry: TeamEntry = {
        schemaVersion: event.kind === 'timing' ? 2 : 1,
        sequence,
        recordedAt: at,
        previous,
        event,
      };
      const line = JSON.stringify(entry);
      lines.push(line);
      pending.set(event.eventId, event);
      previous = sha256(line);
      sequence++;
    }
    try {
      await destination.appendAll(lines);
      for (const [id, fact] of pending) facts.set(id, fact);
    } catch (error) {
      gaps.push(failure(error));
    }
  }
  if (!facts.size) gaps.push(gap('source', 'missing_source'));
}

/** A missing credential disables writes, but other accounts can still be read. */
export async function teamJournal(
  layout: StreamLayout,
  at: string,
  actor: string | null,
  accounts: Iterable<string>,
  candidates: readonly string[],
): Promise<TeamJournal> {
  const people = new Map<string, Person>();
  const gaps: GapPayload[] = [];
  const include = (account: string | null) => {
    if (!teamAccount(account)) {
      gaps.push(gap('attribution', 'missing_source'));
      return;
    }
    const key = account.toLowerCase();
    if (!people.has(key)) people.set(key, { account, facts: new Map(), gaps: [] });
  };
  include(actor);
  for (const account of accounts) include(account);
  try {
    for (const ref of await teamRefs(layout)) {
      const key = ref.split('/').at(-1)!.slice('person-'.length);
      if (teamAccount(key) && teamRef(layout, key) === ref) include(key);
      else gaps.push(gap('source', 'invalid_record'));
    }
  } catch {
    gaps.push(gap('source', 'missing_source'));
  }
  for (const person of people.values())
    await personJournal(layout, person, at, person.account === actor ? candidates : undefined);
  return { people, gaps };
}

/** Identical evidence is shared. A charge can have only one owner. */
export function distinctFacts(people: Iterable<Person>): TeamEvent[] {
  const owners = new Map<string, Person[]>();
  for (const person of people)
    for (const id of person.facts.keys()) {
      const group = owners.get(id) ?? [];
      group.push(person);
      owners.set(id, group);
    }
  const result: TeamEvent[] = [];
  for (const [id, group] of owners) {
    const first = group[0]!.facts.get(id)!;
    if (
      group.length > 1 &&
      (first.kind === 'usage' || group.some((person) => !sameFact(first, person.facts.get(id)!)))
    ) {
      for (const person of group) person.gaps.push(gap('attribution', 'invalid_record'));
      continue;
    }
    if (first.kind === 'gap') {
      for (const person of group) person.gaps.push(first.payload);
    } else result.push(first);
  }
  return result;
}
