// Work windows from Git: the time a client session spent in a worktree while that worktree's `HEAD`
// held the very commits that a delivery merged. A window is a pair of `time_span` edges naming the
// session and the delivery, so `attributeUsage` of the telemetry package gives the session's usage
// inside it to that delivery; usage no window holds stays unattributed. Branch names are never used
// to decide: a name can be deleted and reused, the commits a reflog records cannot. The same commit
// rule binds a reviewed commit to its delivery.
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import {
  ObserverEventRefusal,
  parseObserverEvent,
  readJournalEntry,
  type JournalEntry,
  type ObservationStream,
} from '@temrax/schema/observer-event';
import type { EntryReader } from './journal.ts';
import { checkMerges, type DeliveryMerge } from './deliveries.ts';
import {
  branchTips,
  GitReadFailure,
  isAncestor,
  isDescendantInGraph,
  knownCommits,
  mainGraphReader,
  offMainGraph,
  reflog,
  refsContaining,
  worktrees,
  type CommitNode,
} from './local-git.ts';
import { pseudonym } from './digest.ts';
import { instant, visitSpan } from './visits.ts';
import { readList } from './read-list.ts';

/** A client session and the worktree it ran in, from where the client stored the session. */
export interface SessionPlace {
  /** The session as the telemetry events of the session name it in `context.session`. */
  readonly session: string;
  /** The absolute folder the session was started in. */
  readonly worktree: string;
  /** The time of the session's first record, UTC. */
  readonly since: string;
  /** The next switch or session end, exclusive. */
  readonly until?: string | null;
  /** A hook visit uses the session already stored in the journal. */
  readonly hook?: string;
}

export interface WorkWindowInput {
  readonly sessions: readonly SessionPlace[];
  readonly merges: readonly DeliveryMerge[];
  /** The main line the merges were read from. */
  readonly main: string;
  readonly observedAt: string;
  readonly stream: ObservationStream;
  /**
   * Commits of decided heads with their delivery (`readDecisionCommits`): a held commit among them
   * binds to that delivery when no merge's tree names one.
   */
  readonly decided?: ReadonlyMap<string, string>;
}

export interface WorkWindows {
  /** `time_span` event lines, each valid under `parseObserverEvent`. */
  readonly lines: readonly string[];
  /** Sessions in a worktree with at least one window. */
  readonly placed: number;
  /** Sessions whose folder is no worktree of the repository (removed, or another folder). */
  readonly unplaced: number;
  /** Stretches of a session's worktree that held no delivered head, or those of several. */
  readonly stretchesWithoutDelivery: number;
}

/** A commit `HEAD` held, as the reflog records it. */
export interface HeldCommit {
  readonly commit: string;
  readonly tree: string;
}

interface TimedCommit extends HeldCommit {
  /** When `HEAD` moved to it. */
  readonly at: string;
}

/** One stretch of a worktree's history between two moves to another line (checkout, reset). */
export interface Stretch {
  /** The first record of the stretch: the move that began it, or the oldest entry still held. */
  readonly from: string;
  /** `null`: the stretch is the worktree's present. */
  readonly to: string | null;
  /** Every commit `HEAD` held during the stretch. */
  readonly held: readonly HeldCommit[];
}

interface TimedStretch extends Omit<Stretch, 'held'> {
  readonly held: readonly TimedCommit[];
  /** A recorded move bounds the line even when it is the oldest entry left. */
  readonly moved: boolean;
}

export const WINDOW_SOURCE = 'git-work-window';
const ADAPTER = WINDOW_SOURCE;
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
// The reflog entries known to keep `HEAD` on its line: a commit of any kind, a merge into it, a
// branch rename, a cherry-pick. Every other entry (checkout, reset, rebase, a pull, whose subject
// can also name a rebase's checkout, or one this list does not know) ends the stretch, so no stretch
// ever reaches across a move to another line.
const KEEPS_LINE =
  /^(?:commit(?: \((?:initial|amend|merge)\))?: |merge [^:]+: |Branch: renamed refs\/heads\/\S+ to refs\/heads\/\S+$|cherry-pick: )/u;
// The entries that made the commit they name. The others moved to one that was there.
const MADE =
  /^(?:commit|revert|am)\b|^cherry-pick\b(?!: fast-forward$)|^[^:]*\((?:pick|reword|edit|squash|fixup|continue)\): |: Merge made by /iu;
const SELECTOR = /^HEAD@\{([1-9][0-9]{0,11})\}$/u;
const SESSION = /^[0-9a-f]{64}$/u;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u;
const FULL_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;

// A UTC time on a real calendar day: `Date.parse` rolls 30 February over into March, so the day is
// compared after the round trip.
const isTime = (value: unknown): value is string => {
  if (typeof value !== 'string' || !TIMESTAMP.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value.slice(0, 10);
};
const comparable = (folder: string) => {
  const resolved = realpathSync.native(folder);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};
/** The one name of a folder that exists, or `null`. */
export function folderKey(folder: string): string | null {
  try {
    return comparable(folder);
  } catch {
    return null;
  }
}
const isoOf = (unix: string) => new Date(Number.parseInt(unix, 10) * 1000).toISOString();
// A delivery id as an event identifier carries it.
const DELIVERY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const isCommitId = (value: unknown): value is string =>
  typeof value === 'string' && FULL_ID.test(value);

/**
 * The stretches of a worktree, oldest first, from its `HEAD` reflog (newest first): every entry adds
 * the commit `HEAD` moved to, to the stretch it belongs to; an entry not known to keep the line
 * (`KEEPS_LINE`) ends that stretch at its time. The oldest stretch starts at the oldest entry the reflog still holds: before it there is
 * no record, so no stretch covers that time, and an empty reflog gives none.
 */
export function stretchesOf(reflogText: string): readonly Stretch[] {
  return timedStretches(reflogText).map(({ from, to, held }) => ({
    from,
    to,
    held: held.map(({ commit, tree }) => ({ commit, tree })),
  }));
}

/** Whether a folder made the commit, by its reflog. `null`: that never held it, or not any more. */
export function madeIn(reflogText: string, commit: string): boolean | null {
  const entries = reflogText.split('\n').map((line) => line.split('\0'));
  const own = entries.filter(([, , id]) => id === commit);
  return own.length === 0 ? null : own.some(([, subject]) => MADE.test(subject ?? ''));
}

/** The stretches with the time `HEAD` moved to each commit. */
export function timedStretches(reflogText: string): readonly TimedStretch[] {
  const stretches: TimedStretch[] = [];
  let held: TimedCommit[] = [];
  let to: string | null = null;
  let oldest: string | null = null;
  const rows = reflogText.trimEnd().split('\n');
  for (const [index, line] of rows.entries()) {
    const [selector, subject, commit, tree] = line.split('\0');
    const unix = selector === undefined ? undefined : SELECTOR.exec(selector)?.[1];
    if (unix === undefined || subject === undefined || !isCommitId(commit) || !isCommitId(tree))
      continue;
    const at = isoOf(unix);
    oldest = at;
    held.push({ commit, tree, at });
    if (KEEPS_LINE.test(subject)) continue;
    // A new linked worktree records its initial HEAD twice. The reset to that
    // same commit is not evidence of a previous branch in the folder.
    const opening =
      subject === 'reset: moving to HEAD' &&
      index === rows.length - 2 &&
      rows[index + 1] === [selector, '', commit, tree].join('\0');
    stretches.push({ from: at, to, held, moved: !opening });
    held = [];
    to = at;
  }
  if (oldest !== null && held.length > 0 && (to === null || instant(oldest) < instant(to)))
    stretches.push({ from: oldest, to, held, moved: false });
  return stretches.reverse();
}

/**
 * The delivery whose merged head `HEAD` held: a commit with a merge's tree that the main line does
 * not hold (a squash merge of a head that contains the main line has that head's tree; the merge
 * commit itself is on the main line). Exactly one delivery, or `null`.
 */
function heldDeliveryFromOffMain(
  held: readonly HeldCommit[],
  byTree: ReadonlyMap<string, ReadonlySet<string>>,
  offMain: ReadonlySet<string>,
  decided: ReadonlyMap<string, string>,
): string | null {
  const deliveries = new Set<string>();
  const seen = new Set<string>();
  for (const { commit, tree } of held) {
    const matched = byTree.get(tree);
    if (matched === undefined || seen.has(commit)) continue;
    seen.add(commit);
    if (!offMain.has(commit)) continue;
    for (const delivery of matched) deliveries.add(delivery);
  }
  if (deliveries.size > 0) return deliveries.size === 1 ? [...deliveries][0]! : null;
  // No merge's tree names a held commit (the queue landed the head on a moved base, or nothing
  // merged it yet): a decided head the stretch held binds it.
  for (const { commit } of held) {
    const delivery = decided.get(commit);
    if (delivery !== undefined) deliveries.add(delivery);
  }
  return deliveries.size === 1 ? [...deliveries][0]! : null;
}

// The decided commits a caller passes, checked: full commit ids to delivery identifiers.
function decidedOf(value: unknown): ReadonlyMap<string, string> {
  if (value === undefined) return new Map();
  if (!(value instanceof Map))
    throw new TypeError('decided must be a map of commits to deliveries');
  for (const [commit, delivery] of value)
    if (!isCommitId(commit) || typeof delivery !== 'string' || !DELIVERY.test(delivery))
      throw new TypeError('decided must be a map of commits to deliveries');
  return value;
}

function treeIndex(merges: readonly DeliveryMerge[]): ReadonlyMap<string, ReadonlySet<string>> {
  const byTree = new Map<string, Set<string>>();
  for (const merge of merges) {
    let set = byTree.get(merge.tree);
    if (set === undefined) byTree.set(merge.tree, (set = new Set()));
    set.add(merge.delivery);
  }
  return byTree;
}

const isSessionPlace = (place: unknown): place is SessionPlace => {
  if (typeof place !== 'object' || place === null || Array.isArray(place)) return false;
  const { session, worktree, since, until, hook } = place as Record<string, unknown>;
  return (
    typeof session === 'string' &&
    SESSION.test(session) &&
    typeof worktree === 'string' &&
    worktree.length > 0 &&
    isTime(since) &&
    (until == null || (isTime(until) && instant(since) < instant(until))) &&
    (hook === undefined || (typeof hook === 'string' && SESSION.test(hook)))
  );
};

export interface WindowEdge {
  readonly span: string;
  /** Absent: from here on the marks of the session decide, also where they name no landed change. */
  readonly delivery?: string;
  readonly place: SessionPlace;
  readonly edge: 'start' | 'end';
  readonly at: string;
  /** What the session was at work as, where it is known. */
  readonly role?: string;
  /** Each end is an event of its own, so an earlier one can still close the window. */
  readonly ownEnd: boolean;
}

/** One checked edge of a work window as an event line. */
export function windowEdge(
  input: Pick<WorkWindowInput, 'observedAt' | 'stream'>,
  { span, delivery, place, role, edge, at, ownEnd }: WindowEdge,
): string {
  const line = JSON.stringify({
    schemaVersion: 1,
    kind: 'time_span',
    eventId: sha256([ADAPTER, span, edge, ...(ownEnd && edge === 'end' ? [at] : [])].join('\n')),
    occurredAt: at,
    observedAt: input.observedAt,
    stream: input.stream,
    // From version 2 a new window uses today's naming even for sessions first read before the upgrade.
    source: { adapter: ADAPTER, adapterVersion: 2, formatVersion: '1' },
    context: {
      ...(delivery === undefined ? {} : { delivery }),
      session: place.session,
      ...(role === undefined ? {} : { role }),
      ...(place.hook ? { client: 'claude-code' } : {}),
    },
    payload: { span, edge, phase: 'delivery', activity: 'work', waitReason: null },
  });
  parseObserverEvent(line);
  return line;
}

/**
 * The folders of every worktree of the repository as Git lists them (`git worktree list`), the main
 * working tree first. A caller places client sessions by these folders; no folder is guessed.
 */
export async function readWorktrees(repository: string): Promise<readonly string[]> {
  // Every field ends in NUL and a record ends in an empty field; a folder is taken as Git wrote it.
  return (await worktrees(repository))
    .split('\0')
    .filter((field) => field.startsWith('worktree '))
    .map((field) => field.slice('worktree '.length));
}

/**
 * Reads work windows: for every session placed in a worktree of the repository, the stretches of
 * that worktree's history during which `HEAD` held the merged head of exactly one delivery of
 * `merges`, from the later of the stretch's start and the session's first record to the stretch's
 * end, open for the worktree's present stretch. Worktree folders and commits never leave this
 * function; a window carries only the session and the delivery.
 */
export async function readWorkWindows(
  repository: string,
  input: WorkWindowInput,
): Promise<WorkWindows> {
  const sessions = readList(input.sessions, isSessionPlace, 'sessions');
  if (
    !isTime(input.observedAt) ||
    (input.stream !== 'operational' && input.stream !== 'evaluation')
  )
    throw new TypeError('observedAt must be a UTC time and stream a known stream');
  const byTree = treeIndex(checkMerges(input.merges));
  const decided = decidedOf(input.decided);
  const known = new Map<string, string>();
  for (const folder of await readWorktrees(repository)) {
    try {
      known.set(comparable(folder), folder);
    } catch {
      // A worktree whose folder is gone holds no session.
    }
  }
  const history = new Map<string, readonly { stretch: Stretch; delivery: string | null }[]>();
  const readMainGraph = mainGraphReader(repository, input.main);
  const lines: string[] = [];
  const placed = new Set<string>();
  const visited = new Set<string>();
  let unplaced = 0;
  let stretchesWithoutDelivery = 0;
  for (const place of sessions) {
    let key: string;
    try {
      key = comparable(place.worktree);
    } catch {
      unplaced += 1;
      continue;
    }
    const folder = known.get(key);
    if (folder === undefined) {
      unplaced += 1;
      continue;
    }
    let stretches = history.get(key);
    if (stretches === undefined) {
      const parsed = stretchesOf(await reflog(folder));
      const candidates = new Set<string>();
      for (const stretch of parsed)
        for (const { commit, tree } of stretch.held) if (byTree.has(tree)) candidates.add(commit);
      const offMain = new Set<string>();
      if (candidates.size > 0) {
        const knownCandidates = await knownCommits(repository, [...candidates]);
        if (knownCandidates.size > 0) {
          try {
            const graph = await offMainGraph(repository, [...knownCandidates], input.main);
            for (const commit of knownCandidates) if (graph.has(commit)) offMain.add(commit);
          } catch (error) {
            if (!(error instanceof GitReadFailure)) throw error;
            for (const commit of knownCandidates) {
              try {
                const graph = await offMainGraph(repository, [commit], input.main);
                if (graph.has(commit)) offMain.add(commit);
              } catch (singleError) {
                if (!(singleError instanceof GitReadFailure)) throw singleError;
              }
            }
          }
          if (offMain.size > 0) {
            // `rev-list --not main` can stop early when main commit dates are out of order.
            const mainGraph = await readMainGraph();
            for (const commit of [...offMain]) {
              const onMain =
                mainGraph !== null
                  ? mainGraph.has(commit)
                  : (await isAncestor(repository, commit, input.main)) === true;
              if (onMain) offMain.delete(commit);
            }
          }
        }
      }
      stretches = parsed.map((stretch) => ({
        stretch,
        delivery: heldDeliveryFromOffMain(stretch.held, byTree, offMain, decided),
      }));
      history.set(key, stretches);
    }
    const worktreeKey = sha256(`worktree\n${key}`);
    let windows = 0;
    for (const [index, { stretch, delivery }] of stretches.entries()) {
      if (delivery === null) {
        stretchesWithoutDelivery += 1;
        continue;
      }
      const start = instant(stretch.from) < instant(place.since) ? place.since : stretch.from;
      const end =
        place.until && (!stretch.to || instant(place.until) < instant(stretch.to))
          ? place.until
          : stretch.to;
      if (end !== null && instant(end) <= instant(start)) continue;
      // Keep existing identities for a file's first visit. A return in the same stretch
      // must never reuse the opening edge of a previous visit.
      const original = [ADAPTER, place.session, worktreeKey, String(index)].join('\n');
      const span = place.hook
        ? visitSpan(place.session, place.hook, start)
        : sha256(visited.has(original) ? original + '\n' + instant(start) : original);
      visited.add(original);
      const window = { span, delivery, place, ownEnd: place.hook !== undefined };
      lines.push(windowEdge(input, { ...window, edge: 'start', at: start }));
      if (end !== null) lines.push(windowEdge(input, { ...window, edge: 'end', at: end }));
      windows += 1;
    }
    if (windows > 0) placed.add(place.hook ? place.session : pseudonym('session', place.session));
  }
  return { lines, placed: placed.size, unplaced, stretchesWithoutDelivery };
}

/**
 * The delivery of each commit, by ancestry, never by branch name: the commit binds to a delivery when
 * it is that delivery's merged head or an ancestor of it (a commit with the merge's tree, reachable
 * from a branch that contains the commit, not held by the main line). A caller binds a review result
 * to its delivery through the commit the result reviewed. `null` when the main line holds the
 * commit, when it is unknown, when no branch contains it, or when it leads to none or several
 * deliveries.
 */
export async function readCommitDeliveries(
  repository: string,
  input: {
    readonly commits: readonly string[];
    readonly merges: readonly DeliveryMerge[];
    readonly main: string;
    /** Commits of decided heads with their delivery, for a commit no branch holds any more. */
    readonly decided?: ReadonlyMap<string, string>;
  },
): Promise<ReadonlyMap<string, string | null>> {
  const commits = readList(input.commits, isCommitId, 'commits');
  const byTree = treeIndex(checkMerges(input.merges));
  const decided = decidedOf(input.decided);
  const result = new Map<string, string | null>();
  if (commits.length === 0) return result;
  const uniqueCommits = [...new Set(commits)];
  const readMainGraph = mainGraphReader(repository, input.main);
  const known = await knownCommits(repository, uniqueCommits);
  const knownList = uniqueCommits.filter((commit) => known.has(commit));
  const commitOffMain = new Set<string>();
  const batchChecked = new Set<string>();
  let deliveriesByCommit: Map<string, Set<string>> | null = null;
  if (knownList.length > 0) {
    try {
      const graph = await offMainGraph(repository, knownList, input.main);
      for (const commit of knownList) {
        batchChecked.add(commit);
        if (graph.has(commit)) commitOffMain.add(commit);
      }
    } catch (error) {
      if (!(error instanceof GitReadFailure)) throw error;
      for (const commit of knownList) {
        try {
          const graph = await offMainGraph(repository, [commit], input.main);
          batchChecked.add(commit);
          if (graph.has(commit)) commitOffMain.add(commit);
        } catch (singleError) {
          if (!(singleError instanceof GitReadFailure)) throw singleError;
        }
      }
    }
    if (commitOffMain.size > 0) {
      // `rev-list --not main` can stop early when main commit dates are out of order.
      const mainGraph = await readMainGraph();
      for (const commit of [...commitOffMain]) {
        const onMain =
          mainGraph !== null
            ? mainGraph.has(commit)
            : (await isAncestor(repository, commit, input.main)) === true;
        if (onMain) commitOffMain.delete(commit);
      }
    }
    if (commitOffMain.size > 0 && byTree.size > 0) {
      const tips = await branchTips(repository);
      const knownTipSet =
        tips.length > 0 ? await knownCommits(repository, tips) : new Set<string>();
      const knownTips = tips.filter((tip) => knownTipSet.has(tip));
      const branchGraph = new Map<string, CommitNode>();
      if (knownTips.length > 0) {
        try {
          for (const [id, node] of await offMainGraph(repository, knownTips, input.main))
            branchGraph.set(id, node);
        } catch (error) {
          if (!(error instanceof GitReadFailure)) throw error;
          for (const tip of knownTips) {
            try {
              for (const [id, node] of await offMainGraph(repository, [tip], input.main))
                branchGraph.set(id, node);
            } catch (singleError) {
              if (!(singleError instanceof GitReadFailure)) throw singleError;
            }
          }
        }
      }
      deliveriesByCommit = new Map();
      for (const [head, node] of branchGraph) {
        const matched = byTree.get(node.tree);
        if (matched === undefined) continue;
        const seen = new Set<string>([head]);
        const stack: string[] = [head];
        while (stack.length > 0) {
          const current = stack.pop()!;
          let set = deliveriesByCommit.get(current);
          if (set === undefined) deliveriesByCommit.set(current, (set = new Set()));
          for (const delivery of matched) set.add(delivery);
          const parents = branchGraph.get(current)?.parents;
          if (!parents) continue;
          for (const parent of parents) {
            if (!seen.has(parent) && branchGraph.has(parent)) {
              seen.add(parent);
              stack.push(parent);
            }
          }
        }
      }
    }
  }
  for (const commit of uniqueCommits) {
    if (!known.has(commit)) {
      result.set(commit, decided.get(commit) ?? null);
      continue;
    }
    if (batchChecked.has(commit)) {
      if (!commitOffMain.has(commit)) {
        result.set(commit, null);
        continue;
      }
      const matched = deliveriesByCommit?.get(commit);
      if (matched !== undefined && matched.size > 0) {
        result.set(commit, matched.size === 1 ? [...matched][0]! : null);
        continue;
      }
      result.set(commit, decided.get(commit) ?? null);
      continue;
    }
    // Fallback when `main` could not be resolved as a batch ref.
    const mainGraph = await readMainGraph();
    const onMain =
      mainGraph !== null ? mainGraph.has(commit) : await isAncestor(repository, commit, input.main);
    if (onMain === true) {
      result.set(commit, null);
      continue;
    }
    if (onMain === null) {
      result.set(commit, decided.get(commit) ?? null);
      continue;
    }
    const tips = [
      ...new Set(
        (await refsContaining(repository, commit))
          .split('\n')
          .map((line) => line.split('\0')[1])
          .filter(isCommitId),
      ),
    ];
    const deliveries = new Set<string>();
    if (tips.length > 0) {
      const off = await offMainGraph(repository, tips, input.main);
      const parents = new Map([...off].map(([id, node]) => [id, node.parents]));
      for (const [head, node] of off) {
        const matched = byTree.get(node.tree);
        if (matched === undefined) continue;
        if (!isDescendantInGraph(parents, commit, head)) continue;
        for (const delivery of matched) deliveries.add(delivery);
      }
    }
    if (deliveries.size === 0 && decided.has(commit)) deliveries.add(decided.get(commit)!);
    result.set(commit, deliveries.size === 1 ? [...deliveries][0]! : null);
  }
  return result;
}

// The window edge of a journal line, or `null` for any other line. The analysis counts a refused one.
function edgeOf(line: string, readEntry: EntryReader) {
  if (!line.includes(ADAPTER)) return null;
  let entry: JournalEntry;
  try {
    entry = readEntry(line);
  } catch (error) {
    if (!(error instanceof ObserverEventRefusal)) throw error;
    return null;
  }
  const { event } = entry;
  if (event.kind !== 'time_span' || event.source.adapter !== ADAPTER || event.occurredAt === null)
    return null;
  return { entry, event, at: event.occurredAt };
}

/**
 * The journal lines with every work window ended at the last landing of its delivery at the
 * latest: what a session does in the same folder afterwards belongs to no outcome, or to the next
 * one when its stretch begins. The journal is append-only and holds windows without this end, so
 * it is applied when the journal is read and holds for every earlier collection as well.
 */
export function endAtLanding(
  journalLines: readonly string[],
  deliveries: readonly {
    readonly delivery: string;
    readonly merges: readonly Pick<DeliveryMerge, 'mergedAt'>[];
  }[],
  readEntry: EntryReader = readJournalEntry,
): string[] {
  const landings = new Map<string, string>();
  for (const { delivery, merges } of deliveries)
    for (const { mergedAt } of merges) {
      const known = landings.get(delivery);
      if (known === undefined || instant(known) < instant(mergedAt))
        landings.set(delivery, mergedAt);
    }
  const edges = journalLines.map((line) => edgeOf(line, readEntry));
  // The latest end of each window: its landing, or its start when it began after the landing.
  const limits = new Map<string, string>();
  const ended = new Set<string>();
  for (const edge of edges) {
    if (edge === null) continue;
    const { span, edge: side } = edge.event.payload;
    if (side === 'end') ended.add(span);
    const landing = landings.get(edge.event.context.delivery ?? '');
    if (side === 'start' && landing !== undefined)
      limits.set(span, instant(landing) < instant(edge.at) ? edge.at : landing);
  }
  const at = ({ entry, event }: NonNullable<ReturnType<typeof edgeOf>>, end: string) => ({
    ...entry,
    event: { ...event, occurredAt: end, payload: { ...event.payload, edge: 'end' } },
  });
  const lines: string[] = [];
  for (const [index, line] of journalLines.entries()) {
    const edge = edges[index] ?? null;
    const span = edge?.event.payload.span;
    const limit = span === undefined ? undefined : limits.get(span);
    if (edge === null || span === undefined || limit === undefined) {
      lines.push(line);
      continue;
    }
    if (edge.event.payload.edge === 'end') {
      lines.push(instant(limit) < instant(edge.at) ? JSON.stringify(at(edge, limit)) : line);
      continue;
    }
    lines.push(line);
    if (ended.has(span)) continue;
    ended.add(span);
    const closing = at(edge, limit);
    const eventId = sha256([ADAPTER, span, 'end', limit].join('\n'));
    lines.push(JSON.stringify({ ...closing, event: { ...closing.event, eventId } }));
  }
  return lines;
}
