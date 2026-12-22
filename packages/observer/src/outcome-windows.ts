// The work windows of merges whose commits the main line holds itself: `temrax deliver` moved the
// main line to the pull request's head, or landed a merge commit with that head as a parent. There
// no commit stays off the main line for `readWorkWindows` to find. A session counts for such a merge
// from its start, or its previous one, so what it read and planned before the first commit counts too.
import type { ObservationStream, ObserverEvent } from '@temrax/schema/observer-event';
import type { DeliveryMerge, LandingDecision } from './deliveries.ts';
import { pseudonym, sha256 } from './digest.ts';
import { commitsOffMain, GitReadFailure, reflog } from './local-git.ts';
import { instant, visitSpan } from './visits.ts';
import {
  folderKey,
  readWorktrees,
  timedStretches,
  windowEdge,
  type SessionPlace,
} from './work-windows.ts';

/** A merge with the commits of its pull request, all of them on the main line. */
export interface LandedLine {
  readonly merge: DeliveryMerge & { readonly decision: LandingDecision };
  readonly commits: ReadonlySet<string>;
  /** The committer time of the pull request's head. */
  readonly committedAt: string;
}

/** The pull request commits that the main line holds, for each merge a stored decision proves. */
export async function readLandedLines(
  repository: string,
  merges: readonly DeliveryMerge[],
): Promise<readonly LandedLine[]> {
  const lines: LandedLine[] = [];
  for (const merge of merges) {
    const { decision } = merge;
    // A squashed head stays off the main line, and `readWorkWindows` binds it.
    if (!decision?.headOnMain) continue;
    try {
      const own = (await commitsOffMain(repository, [decision.head], decision.base))
        .split('\n')
        .filter(Boolean)
        .map((line) => line.split('\0'));
      const committedAt = own.find(([commit]) => commit === decision.head)?.[2];
      if (committedAt === undefined) continue;
      lines.push({
        merge: { ...merge, decision },
        commits: new Set(own.map(([commit]) => commit!)),
        committedAt: new Date(committedAt).toISOString(),
      });
    } catch (error) {
      // Git no longer has the head, or its base: the merge stays, without a session.
      if (!(error instanceof GitReadFailure)) throw error;
    }
  }
  return lines.sort((a, b) => Date.parse(a.merge.mergedAt) - Date.parse(b.merge.mergedAt));
}

/** The delivery of each landed commit; a commit of two deliveries serves neither. */
export function landedCommits(lines: readonly LandedLine[]): ReadonlyMap<string, string> {
  const commits = new Map<string, string | null>();
  for (const { merge, commits: own } of lines)
    for (const commit of [...own, merge.commit]) {
      const known = commits.get(commit);
      commits.set(commit, known === undefined || known === merge.delivery ? merge.delivery : null);
    }
  return new Map([...commits].filter((entry): entry is [string, string] => entry[1] !== null));
}

export interface OutcomeWindowInput {
  readonly landed: readonly LandedLine[];
  readonly visits: readonly SessionPlace[];
  /** The events the journal holds with this collection: they show when a session responded. */
  readonly events: readonly ObserverEvent[];
  readonly observedAt: string;
  readonly stream: ObservationStream;
}

// A single command can commit and deliver, so the last response can come before the commit.
const BEFORE_COMMIT_MS = 30 * 60 * 1000;

const storedSession = (visit: SessionPlace) =>
  visit.hook === undefined ? pseudonym('session', visit.session) : visit.session;

/** When each session responded, in milliseconds. */
function responseTimes(events: readonly ObserverEvent[]): ReadonlyMap<string, readonly number[]> {
  const times = new Map<string, number[]>();
  for (const { kind, context, occurredAt } of events) {
    if (kind !== 'usage' || context.session === undefined || occurredAt === null) continue;
    const own = times.get(context.session) ?? [];
    own.push(Date.parse(occurredAt));
    times.set(context.session, own);
  }
  return times;
}

/**
 * Since when the folder worked on the line: from the move that began it, or its previous landing.
 * `null` when it held none of the line's commits before they landed. A later pull, or a new branch
 * from the merged commit, holds them too, but made nothing of them.
 */
function heldSince(reflogText: string, line: LandedLine, landed: readonly LandedLine[]) {
  const landing = Date.parse(line.merge.mergedAt);
  const stretches = timedStretches(reflogText);
  const index = stretches.findLastIndex(({ held }) =>
    held.some(({ commit, at }) => line.commits.has(commit) && Date.parse(at) < landing),
  );
  if (index === -1) return null;
  const { from, held } = stretches[index]!;
  const earlier = landed
    .filter(
      ({ merge, commits }) =>
        Date.parse(merge.mergedAt) < landing && held.some(({ commit }) => commits.has(commit)),
    )
    .map(({ merge }) => Date.parse(merge.mergedAt));
  // Before its oldest entry a reflog says nothing, so nothing shows another line there.
  return Math.max(index === 0 ? -Infinity : Date.parse(from), ...earlier);
}

/** The sessions that worked on each landed line, by the session's stored name. */
async function workersOf(repository: string, input: OutcomeWindowInput) {
  const times = responseTimes(input.events);
  const visitsBy = new Map<string, SessionPlace[]>();
  const folders = (await readWorktrees(repository)).flatMap((folder) => {
    const key = folderKey(folder);
    return key === null ? [] : [{ folder, key }];
  });
  for (const visit of input.visits) {
    const key = folderKey(visit.worktree);
    if (key !== null) visitsBy.set(key, [...(visitsBy.get(key) ?? []), visit]);
  }
  const respondedIn = (key: string, since: number, until: number) =>
    new Set(
      (visitsBy.get(key) ?? [])
        .filter((visit) => {
          const from = Math.max(since, Date.parse(visit.since));
          const to = Math.min(until, visit.until ? Date.parse(visit.until) : Infinity);
          return times.get(storedSession(visit))?.some((at) => from <= at && at <= to);
        })
        .map(storedSession),
    );
  const reflogs = new Map<string, string>();
  for (const { folder, key } of folders)
    if (visitsBy.has(key)) reflogs.set(key, await reflog(folder));
  const main = folders[0]?.key;
  return (line: LandedLine): ReadonlySet<string> => {
    const landing = Date.parse(line.merge.mergedAt);
    const nearCommit = Date.parse(line.committedAt) - BEFORE_COMMIT_MS;
    const workers = new Set<string>();
    for (const [key, text] of reflogs) {
      const since = heldSince(text, line, input.landed);
      if (since === null) continue;
      for (const session of respondedIn(key, Math.min(since, nearCommit), landing))
        workers.add(session);
    }
    if (workers.size > 0 || main === undefined) return workers;
    // An agent in the main folder can commit in a worktree of its own making. Only a session that
    // was alone at work there is known to have made it.
    const present = respondedIn(main, nearCommit, landing);
    return present.size === 1 ? present : new Set();
  };
}

/**
 * Reads the windows of the landed lines: each session that worked on them serves one at a time,
 * from its start or its previous landing to the next, the last one without an end. Every edge is
 * final, so a later collection only closes the last window.
 */
export async function readOutcomeWindows(
  repository: string,
  input: OutcomeWindowInput,
): Promise<readonly string[]> {
  if (input.landed.length === 0 || input.visits.length === 0) return [];
  const workers = await workersOf(repository, input);
  const served = new Map<string, LandedLine['merge'][]>();
  for (const line of input.landed)
    for (const session of workers(line))
      served.set(session, [...(served.get(session) ?? []), line.merge]);
  const lines: string[] = [];
  for (const visit of input.visits) {
    const session = storedSession(visit);
    const merges = served.get(session) ?? [];
    for (const [index, { delivery, mergedAt }] of merges.entries()) {
      const previous = merges[index - 1]?.mergedAt;
      const from = previous === undefined ? visit.since : later(previous, visit.since);
      const next = index === merges.length - 1 ? null : mergedAt;
      const to = next === null || !visit.until ? (next ?? visit.until) : earlier(next, visit.until);
      if (to && instant(to) <= instant(from)) continue;
      const span = visit.hook
        ? visitSpan(session, visit.hook, from)
        : sha256(['git-landed-window', session, delivery, instant(from)].join('\n'));
      const edge = (kind: 'start' | 'end', at: string) =>
        windowEdge(input, { span, delivery, place: visit, edge: kind, at, ownEnd: true });
      lines.push(edge('start', from));
      if (to) lines.push(edge('end', to));
    }
  }
  return lines;
}

const later = (a: string, b: string) => (instant(a) < instant(b) ? b : a);
const earlier = (a: string, b: string) => (instant(a) < instant(b) ? a : b);
