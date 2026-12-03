// Work windows from Git: the time a client session spent in a delivery's worktree while a branch
// that delivered it was checked out there. A window is a pair of `time_span` edges naming the
// session and the delivery, so `attributeUsage` of the telemetry package gives the session's usage
// inside it to that delivery; usage no window holds stays unattributed. The same branch-line rule
// binds a reviewed commit to its delivery.
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { parseObserverEvent, type ObservationStream } from '@temrax/schema/observer-event';
import { checkMerges, type DeliveryMerge } from './deliveries.ts';
import {
  branchRefs,
  currentBranch,
  onMainLine,
  reflog,
  refsContaining,
  treesOffMain,
  worktrees,
} from './local-git.ts';

/** A client session and the worktree it ran in, from where the client stored the session. */
export interface SessionPlace {
  /** The session as the telemetry events of the session name it in `context.session`. */
  readonly session: string;
  /** The absolute folder the session was started in. */
  readonly worktree: string;
  /** The time of the session's first record, UTC. */
  readonly since: string;
}

export interface WorkWindowInput {
  readonly sessions: readonly SessionPlace[];
  readonly merges: readonly DeliveryMerge[];
  /** The main line the merges were read from. */
  readonly main: string;
  readonly observedAt: string;
  readonly stream: ObservationStream;
}

export interface WorkWindows {
  /** `time_span` event lines, each valid under `parseObserverEvent`. */
  readonly lines: readonly string[];
  /** Sessions in a worktree with at least one window. */
  readonly placed: number;
  /** Sessions whose folder is no worktree of the repository (removed, or another folder). */
  readonly unplaced: number;
  /** Stretches of a session's worktree whose branch line delivered no merge, or several. */
  readonly stretchesWithoutDelivery: number;
}

/** One stretch of a worktree's history with one branch line checked out. */
export interface Stretch {
  /** The names the branch line had (renames keep the line). */
  readonly names: ReadonlySet<string>;
  /** The first record of the stretch: a checkout, or the oldest entry the reflog still holds. */
  readonly from: string;
  /** `null`: still checked out. */
  readonly to: string | null;
}

const ADAPTER = 'git-work-window';
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const RENAMED = /^Branch: renamed refs\/heads\/(\S+) to refs\/heads\/(\S+)$/u;
const MOVED = /^checkout: moving from (\S+) to (\S+)$/u;
const SELECTOR = /^HEAD@\{([1-9][0-9]{0,11})\}$/u;
const BRANCH_REF = /^refs\/heads\/(.+)$/u;
const REMOTE_REF = /^refs\/remotes\/[^/]+\/(.+)$/u;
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
const instant = (at: string) => Date.parse(at);
const comparable = (folder: string) => {
  const resolved = realpathSync.native(folder);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};
const isoOf = (unix: string) => new Date(Number.parseInt(unix, 10) * 1000).toISOString();
const branchName = (ref: string) => (BRANCH_REF.exec(ref) ?? REMOTE_REF.exec(ref))?.[1] ?? null;

/**
 * The stretches of a worktree, oldest first, from its `HEAD` reflog (newest first): a rename keeps
 * the branch line and adds the old name; a checkout ends the stretch of the line it moved to and
 * starts one of the line it moved from. The oldest stretch starts at the oldest entry the reflog
 * still holds: before it there is no record of what was checked out, so no stretch covers that
 * time, and a worktree whose reflog holds nothing has no stretch at all.
 */
export function stretchesOf(current: string | null, reflogText: string): readonly Stretch[] {
  const stretches: Stretch[] = [];
  let names = new Set(current === null ? [] : [current]);
  let to: string | null = null;
  let oldest: string | null = null;
  for (const line of reflogText.split('\n')) {
    const [selector, subject] = line.split('\0');
    const unix = selector === undefined ? undefined : SELECTOR.exec(selector)?.[1];
    if (unix === undefined || subject === undefined) continue;
    const at = isoOf(unix);
    oldest = at;
    const renamed = RENAMED.exec(subject);
    if (renamed !== null) {
      if (names.has(renamed[2]!)) names.add(renamed[1]!);
      continue;
    }
    const moved = MOVED.exec(subject);
    if (moved === null) continue;
    stretches.push({ names, from: at, to });
    names = new Set([moved[1]!]);
    to = at;
  }
  if (oldest !== null && (to === null || instant(oldest) < instant(to)))
    stretches.push({ names, from: oldest, to });
  return stretches.reverse();
}

/**
 * The delivery of a branch line: a commit reachable from the line's local or remote-tracking
 * branches, and not from the main line, has a merge's tree. Exactly one delivery, or `null`.
 */
async function lineDeliveries(
  repository: string,
  merges: readonly DeliveryMerge[],
  main: string,
): Promise<(names: ReadonlySet<string>) => Promise<string | null>> {
  const tips = new Map<string, string[]>();
  for (const line of (await branchRefs(repository)).split('\n')) {
    const [ref, tip] = line.split('\0');
    const name = ref === undefined ? null : branchName(ref);
    if (name === null || tip === undefined || !FULL_ID.test(tip)) continue;
    tips.set(name, [...(tips.get(name) ?? []), tip]);
  }
  const byTree = new Map<string, Set<string>>();
  for (const merge of merges)
    byTree.set(merge.tree, new Set([...(byTree.get(merge.tree) ?? []), merge.delivery]));
  const cache = new Map<string, string | null>();
  return async (names) => {
    const key = [...names].sort().join('\n');
    const known = cache.get(key);
    if (known !== undefined) return known;
    const lineTips = [...new Set([...names].flatMap((name) => tips.get(name) ?? []))];
    const deliveries = new Set<string>();
    if (lineTips.length > 0)
      for (const tree of (await treesOffMain(repository, lineTips, main)).split('\n'))
        for (const delivery of byTree.get(tree) ?? []) deliveries.add(delivery);
    const delivery = deliveries.size === 1 ? [...deliveries][0]! : null;
    cache.set(key, delivery);
    return delivery;
  };
}

function checkInput(input: WorkWindowInput): void {
  const { sessions, observedAt, stream } = input;
  if (!Array.isArray(sessions)) throw new TypeError('sessions must be a list');
  for (const place of sessions)
    if (
      typeof place !== 'object' ||
      place === null ||
      typeof place.session !== 'string' ||
      !SESSION.test(place.session) ||
      typeof place.worktree !== 'string' ||
      place.worktree.length === 0 ||
      !isTime(place.since)
    )
      throw new TypeError('a session place needs a session pseudonym, a folder and a UTC time');
  if (!isTime(observedAt) || (stream !== 'operational' && stream !== 'evaluation'))
    throw new TypeError('observedAt must be a UTC time and stream a known stream');
}

function edgeLine(
  input: WorkWindowInput,
  span: string,
  delivery: string,
  session: string,
  edge: 'start' | 'end',
  at: string,
): string {
  const line = JSON.stringify({
    schemaVersion: 1,
    kind: 'time_span',
    eventId: sha256([ADAPTER, span, edge].join('\n')),
    occurredAt: at,
    observedAt: input.observedAt,
    stream: input.stream,
    source: { adapter: ADAPTER, adapterVersion: 1, formatVersion: '1' },
    context: { delivery, session },
    payload: { span, edge, phase: 'delivery', activity: 'work', waitReason: null },
  });
  parseObserverEvent(line);
  return line;
}

/**
 * Reads work windows: for every session placed in a worktree of the repository, the stretches of
 * that worktree's history whose branch line delivered exactly one delivery of `merges`, from the
 * later of the stretch's start and the session's first record to the stretch's end, open while the
 * line is still checked out. Worktree folders and branch names never leave this function.
 */
export async function readWorkWindows(
  repository: string,
  input: WorkWindowInput,
): Promise<WorkWindows> {
  checkInput(input);
  const known = new Map<string, string>();
  for (const line of (await worktrees(repository)).split('\n')) {
    if (!line.startsWith('worktree ')) continue;
    const folder = line.slice('worktree '.length);
    try {
      known.set(comparable(folder), folder);
    } catch {
      // A worktree whose folder is gone holds no session.
    }
  }
  const deliveryOf = await lineDeliveries(repository, checkMerges(input.merges), input.main);
  const history = new Map<string, readonly Stretch[]>();
  const lines: string[] = [];
  let placed = 0;
  let unplaced = 0;
  let stretchesWithoutDelivery = 0;
  for (const place of input.sessions) {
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
      const current = await currentBranch(folder);
      stretches = stretchesOf(current === null ? null : branchName(current), await reflog(folder));
      history.set(key, stretches);
    }
    const worktreeKey = sha256(`worktree\n${key}`);
    let windows = 0;
    for (const [index, stretch] of stretches.entries()) {
      const delivery = await deliveryOf(stretch.names);
      if (delivery === null) {
        stretchesWithoutDelivery += 1;
        continue;
      }
      const start =
        instant(stretch.from) < instant(place.since)
          ? place.since
          : stretch.from;
      if (stretch.to !== null && instant(stretch.to) <= instant(start)) continue;
      const span = sha256([ADAPTER, place.session, worktreeKey, String(index)].join('\n'));
      lines.push(edgeLine(input, span, delivery, place.session, 'start', start));
      if (stretch.to !== null)
        lines.push(edgeLine(input, span, delivery, place.session, 'end', stretch.to));
      windows += 1;
    }
    if (windows > 0) placed += 1;
  }
  return { lines, placed, unplaced, stretchesWithoutDelivery };
}

/**
 * The delivery of each commit, by the same rule as a work window: the branches that contain the
 * commit form a line, and the line must have delivered exactly one delivery of `merges`. A caller
 * binds a review result to its delivery through the commit the result reviewed; `null` when the
 * main line already holds the commit (every later branch contains it), when no branch contains it,
 * or when the line delivered none or several.
 */
export async function readCommitDeliveries(
  repository: string,
  input: {
    readonly commits: readonly string[];
    readonly merges: readonly DeliveryMerge[];
    readonly main: string;
  },
): Promise<ReadonlyMap<string, string | null>> {
  if (
    !Array.isArray(input.commits) ||
    !input.commits.every((commit) => typeof commit === 'string' && FULL_ID.test(commit))
  )
    throw new TypeError('commits must be full commit ids');
  const deliveryOf = await lineDeliveries(repository, checkMerges(input.merges), input.main);
  const result = new Map<string, string | null>();
  for (const commit of input.commits) {
    // A commit the main line already holds is in every later branch; it names none of them. An
    // unknown commit names none either.
    if ((await onMainLine(repository, commit, input.main)) !== false) {
      result.set(commit, null);
      continue;
    }
    const names = new Set(
      (await refsContaining(repository, commit)).split('\n').flatMap((ref) => {
        const name = branchName(ref);
        return name === null ? [] : [name];
      }),
    );
    result.set(commit, names.size === 0 ? null : await deliveryOf(names));
  }
  return result;
}
