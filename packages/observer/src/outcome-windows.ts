// The work windows of merges whose commits the main line holds itself: `temrax deliver` moved the
// main line to the pull request's head, or landed a merge commit with that head as a parent. There
// no commit stays off the main line for `readWorkWindows` to find. A session counts for such a merge
// from its start, or its previous one, so what it read and planned before the first commit counts too.
import type { ObservationStream, ObserverEvent } from '@temrax/schema/observer-event';
import type { DeliveryMerge } from './deliveries.ts';
import { pseudonym, sha256 } from './digest.ts';
import {
  commitsOffMain,
  commitTime,
  commitTimes,
  fullId,
  GitReadFailure,
  knownCommits,
  rangeGraph,
  reflog,
  type CommitTimes,
} from './local-git.ts';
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
  readonly merge: DeliveryMerge;
  readonly commits: ReadonlySet<string>;
  /** The committer time of the pull request's head. */
  readonly committedAt: string;
}

const unread =
  <T>(instead: T) =>
  (error: unknown) => {
    if (error instanceof GitReadFailure) return instead;
    throw error;
  };

/**
 * What `head` holds and `base` does not, as `git log head --not base` says it. The graph holds
 * both, and each commit before its parents: once a commit is met, every way to it is known.
 */
function beyond(
  graph: ReadonlyMap<string, readonly string[]>,
  place: ReadonlyMap<string, number>,
  { head, base }: { readonly head: string; readonly base: string },
): Set<string> {
  const own = new Set<string>();
  // The commits still to meet, by their place: whether the base holds each of them, too.
  const held = new Map([[place.get(head)!, { commit: head, byBase: false }]]);
  const start = place.get(base);
  if (start !== undefined) held.set(start, { commit: base, byBase: true });
  while ([...held.values()].some(({ byBase }) => !byBase)) {
    const next = Math.min(...held.keys());
    const { commit, byBase } = held.get(next)!;
    held.delete(next);
    if (!byBase) own.add(commit);
    for (const parent of graph.get(commit)!) {
      const at = place.get(parent);
      if (at !== undefined)
        held.set(at, { commit: parent, byBase: byBase || Boolean(held.get(at)?.byBase) });
    }
  }
  return own;
}

/** The pull request commits that the main line holds, by a decision or the merge's parents. */
export async function readLandedLines(
  repository: string,
  merges: readonly DeliveryMerge[],
): Promise<readonly LandedLine[]> {
  // A squashed head stays off the main line, and `readWorkWindows` binds it.
  const candidates = merges.flatMap((merge) => {
    if (merge.decision && !merge.decision.headOnMain) return [];
    const base = merge.decision?.base ?? merge.base;
    return base && fullId.test(base) ? [{ merge, base }] : [];
  });
  // Git no longer has a base: the merge stays, without a session.
  const known = await knownCommits(repository, [...new Set(candidates.map(({ base }) => base))]);
  const landed = candidates.filter(({ base }) => known.has(base));
  if (landed.length === 0) return [];
  // One reading for all, from the last landing down to the first base. It says nothing about what
  // lies below that, so it answers only for a base that stands on it.
  const oldest = landed[0]!.base;
  const range = (tip: string, base: string) =>
    rangeGraph(repository, tip, [base]).catch(unread(new Map<string, readonly string[]>()));
  const graph = await range(landed.at(-1)!.merge.commit, oldest);
  const place = new Map([...graph.keys()].map((commit, index) => [commit, index]));
  const above = new Set([oldest]);
  for (const [commit, parents] of [...graph].reverse())
    if (parents.some((parent) => above.has(parent))) above.add(commit);
  const branches = [];
  for (const { merge, base } of landed) {
    let head = merge.decision?.head;
    if (!head) {
      // A second parent identifies the work. Only the predicate judges the landed tree.
      const parents =
        graph.get(merge.commit) ?? (await range(merge.commit, base)).get(merge.commit);
      if (parents?.length !== 2 || parents[0] !== base) continue;
      head = parents[1]!;
    }
    branches.push({ merge, base, head, answered: above.has(base) && graph.has(head) });
  }
  const times = await commitTimes(
    repository,
    branches.filter(({ answered }) => answered).map(({ head }) => head),
  ).catch(unread(new Map<string, CommitTimes>()));
  const lines: LandedLine[] = [];
  for (const branch of branches) {
    const { merge, head, base } = branch;
    const time = times.get(head);
    if (time !== undefined && branch.answered) {
      const commits = beyond(graph, place, branch);
      if (commits.has(head)) lines.push({ merge, commits, committedAt: time.placed });
      continue;
    }
    // The reading does not tell. Git answers for this merge alone.
    const own = (await commitsOffMain(repository, [head], base).catch(unread('')))
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split('\0'));
    const seconds = own.find(([commit]) => commit === head)?.[2];
    // Git no longer has the head, or the base held it already.
    if (seconds === undefined) continue;
    lines.push({
      merge,
      commits: new Set(own.map(([commit]) => commit!)),
      committedAt: commitTime(seconds),
    });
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

/** When each session responded, in UTC. */
function responseTimes(events: readonly ObserverEvent[]) {
  const times = new Map<string, string[]>();
  for (const { kind, context, occurredAt } of events) {
    if (kind !== 'usage' || context.session === undefined || occurredAt === null) continue;
    const own = times.get(context.session) ?? [];
    own.push(instant(occurredAt));
    times.set(context.session, own);
  }
  return times;
}

type History = ReturnType<typeof timedStretches>;
type Period = { readonly from: string | null; readonly to: string | null };

// The first record can be a commit on an existing line. Only a move proves when work began.
function heldDuring(history: History, line: LandedLine, landed: readonly LandedLine[]) {
  const landing = instant(line.merge.mergedAt);
  const periods: Period[] = [];
  for (const { held, from, to, moved } of history) {
    if (!held.some(({ commit, at }) => line.commits.has(commit) && instant(at) < landing)) continue;
    let start = moved ? from : null;
    for (const { merge, commits } of landed)
      if (instant(merge.mergedAt) < landing && held.some(({ commit }) => commits.has(commit)))
        start = start ? later(start, merge.mergedAt) : merge.mergedAt;
    periods.push({ from: start, to });
  }
  return periods;
}

interface WorkPeriod {
  readonly visit: SessionPlace;
  readonly from: string;
  readonly to: string | null;
  readonly merge: DeliveryMerge;
}

async function workersOf(repository: string, input: OutcomeWindowInput) {
  const times = responseTimes(input.events);
  const visitsBy = new Map<string, SessionPlace[]>();
  for (const visit of input.visits) {
    const key = folderKey(visit.worktree);
    if (key !== null) visitsBy.set(key, [...(visitsBy.get(key) ?? []), visit]);
  }
  const folders = await readWorktrees(repository);
  const histories = new Map<string, History>();
  for (const folder of folders) {
    const key = folderKey(folder);
    if (key && visitsBy.has(key)) histories.set(key, timedStretches(await reflog(folder)));
  }
  const main = folders[0] ? folderKey(folders[0]) : null;
  return (line: LandedLine): WorkPeriod[] => {
    const landing = instant(line.merge.mergedAt);
    const respondedIn = (key: string, period: Period, since?: string) => {
      const workers: WorkPeriod[] = [];
      for (const visit of visitsBy.get(key) ?? []) {
        const from = period.from ? later(period.from, visit.since) : visit.since;
        const to =
          visit.until && period.to ? earlier(visit.until, period.to) : (visit.until ?? period.to);
        const until = to ? instant(earlier(to, landing)) : landing;
        const lower = instant(since ? later(from, since) : from);
        const answers = times.get(storedSession(visit)) ?? [];
        if (answers.some((at) => lower <= at && at < until))
          workers.push({ visit, from, to, merge: line.merge });
      }
      return workers;
    };
    const workers: WorkPeriod[] = [];
    let heldInMain = false;
    for (const [key, history] of histories) {
      for (const period of heldDuring(history, line, input.landed)) {
        if (key === main) heldInMain = true;
        workers.push(...respondedIn(key, period));
      }
    }
    if (workers.length || !main || heldInMain) return workers;
    // A lone agent in the main folder can commit in another worktree. Never reach across a switch.
    const at = instant(line.committedAt);
    const moves = histories.get(main)?.filter(({ moved }) => moved) ?? [];
    const from = moves.findLast((move) => instant(move.from) <= at)?.from ?? null;
    const to = moves.find((move) => instant(move.from) > at)?.from ?? null;
    const near = new Date(Date.parse(at) - BEFORE_COMMIT_MS).toISOString();
    const present = respondedIn(main, { from, to }, near);
    return new Set(present.map(({ visit }) => storedSession(visit))).size === 1 ? present : [];
  };
}

/** Each responding visit serves one landing at a time, within the line the worktree held. */
export async function readOutcomeWindows(
  repository: string,
  input: OutcomeWindowInput,
): Promise<readonly string[]> {
  if (input.landed.length === 0 || input.visits.length === 0) return [];
  const workers = await workersOf(repository, input);
  const served = Map.groupBy(input.landed.flatMap(workers), ({ visit }) => visit);
  const lines: string[] = [];
  for (const visit of input.visits) {
    const session = storedSession(visit);
    // A checkout owns its answers even when a later branch lands first. Only landings
    // within one uninterrupted checkout can divide its time between deliveries.
    const windows = (served.get(visit) ?? []).sort(
      (a, b) =>
        instant(a.from).localeCompare(instant(b.from)) ||
        instant(a.merge.mergedAt).localeCompare(instant(b.merge.mergedAt)),
    );
    for (const [index, window] of windows.entries()) {
      const { delivery, mergedAt } = window.merge;
      const previous = windows[index - 1];
      const from =
        previous &&
        previous.merge !== window.merge &&
        (!previous.to || instant(previous.to) > instant(window.from))
          ? later(previous.merge.mergedAt, window.from)
          : window.from;
      const to =
        index === windows.length - 1 ? window.to : earlier(mergedAt, window.to ?? mergedAt);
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
