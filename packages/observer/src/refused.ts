// A change whose delivery was refused. It has not landed, and a later delivery can still land it. So what
// belongs to it is worked out anew with each collection, and nothing of it goes into the journal.
import type { ObservationStream, ObserverEvent } from '@temrax/schema/observer-event';
import { knownCommits, fullId, offMainGraph, type CommitNode } from './local-git.ts';
import {
  beginOf,
  branchStarts,
  markWindows,
  readMarkedSessions,
  sharedSessionScopes,
  type Branch,
  type MarkedSession,
  type MarkInput,
  type PlacedMark,
  type SharedSessionScope,
} from './mark-windows.ts';
import { namespaceFolder, ObservationPathError, type StreamLayout } from './layout.ts';
import { memoryFile } from './memory-file.ts';
import { instant } from './visits.ts';
import type { SessionPlace } from './work-windows.ts';

/** A delivery that was tried: its pull request, the head it was about, and when it ended. */
export interface Attempt {
  readonly pullRequest: number;
  readonly head: string;
  readonly at: string;
  /** Lower bound for a later landing if a session clock ran ahead. Never dates the test. */
  readonly afterMark?: string;
}

const FILE = 'attempts.json';

function isAttempt(value: unknown): value is Attempt {
  if (typeof value !== 'object' || value === null) return false;
  const { pullRequest, head, at, afterMark } = value as Record<string, unknown>;
  if (
    afterMark !== undefined &&
    (typeof afterMark !== 'string' || Number.isNaN(Date.parse(afterMark)))
  )
    return false;
  if (typeof pullRequest !== 'number' || !Number.isSafeInteger(pullRequest)) return false;
  if (typeof head !== 'string' || !fullId.test(head)) return false;
  return typeof at === 'string' && !Number.isNaN(Date.parse(at));
}

/**
 * The deliveries that did not land yet. Only `temrax deliver` knows the number of such a pull request. The
 * collection it starts notes that number with the head, and later ones find both here.
 */
export function attemptMemory(layout: StreamLayout) {
  const file = (create: boolean) =>
    memoryFile(namespaceFolder(layout, layout.streamLevels, create), FILE);
  return {
    read(): readonly Attempt[] {
      let kept;
      try {
        kept = file(false).read() as { schemaVersion?: unknown; attempts?: unknown } | undefined;
      } catch (error) {
        // Nothing was collected yet.
        if (error instanceof ObservationPathError) return [];
        throw error;
      }
      const attempts = kept?.schemaVersion === 1 ? kept.attempts : [];
      return Array.isArray(attempts) ? attempts.filter(isAttempt) : [];
    },
    keep(attempts: readonly Attempt[]) {
      file(true).keep({ schemaVersion: 1, attempts });
    },
  };
}

export interface AttemptUpdate {
  readonly seen: readonly Attempt[];
  readonly open: readonly Attempt[];
  /** Exact heads that landed without a gate record or a number in Git. */
  readonly manual?: ReadonlyMap<string, number>;
}

/** Apply only this observation's changes while the collector holds the stream lock.
 * Another collection may have added a refusal or removed a landing since we read the project. */
export function updateAttempts(
  layout: StreamLayout,
  { seen, open, manual }: AttemptUpdate,
  landed: ReadonlySet<number>,
) {
  const memory = attemptMemory(layout);
  const current = memory.read();
  // Either reader can discover that a head landed. That ends all its attempts, even a later retry.
  const change = ({ pullRequest, head }: Attempt) => `${pullRequest}:${head}`;
  const before = new Set(seen.map(change));
  const stored = new Set(current.map(change));
  const waiting = new Set(open.map(change));
  const retained = new Map<string, Attempt>();
  for (const item of [...current, ...open]) {
    const id = change(item);
    if (landed.has(item.pullRequest)) {
      // An unnumbered landing still needs its local association on the next read.
      // Keep just the latest stored attempt for this exact head, never a stale reader's copy.
      if (manual?.get(item.head) === item.pullRequest && !waiting.has(id)) {
        const previous = retained.get(id);
        if (!previous || Date.parse(item.at) > Date.parse(previous.at)) retained.set(id, item);
      }
      continue;
    }
    if (before.has(id) && (!stored.has(id) || !waiting.has(id))) continue;
    retained.set(`${id}:${item.at}`, item);
  }
  memory.keep([...retained.values()]);
}

/** The commits of a branch that did not land, with the pull request they are of. */
export type OpenCommits = ReadonlyMap<string, CommitNode & { readonly pullRequest: number }>;

/** The commits of each attempt that main does not hold. */
export async function openCommits(
  repository: string,
  attempts: readonly Attempt[],
  main: string,
): Promise<OpenCommits> {
  const pulls = new Map(attempts.map(({ pullRequest, head }) => [head, pullRequest]));
  const branches = [];
  for (const head of await knownCommits(repository, [...pulls.keys()]))
    branches.push({
      pullRequest: pulls.get(head)!,
      graph: await offMainGraph(repository, [head], main),
    });
  // A branch can stand on another one, whose commits are not its own.
  branches.sort((a, b) => a.graph.size - b.graph.size);
  const commits = new Map<string, CommitNode & { readonly pullRequest: number }>();
  for (const { pullRequest, graph } of branches)
    for (const [id, node] of graph) if (!commits.has(id)) commits.set(id, { ...node, pullRequest });
  return commits;
}

export interface RefusedInput {
  readonly refused: readonly Attempt[];
  readonly commits: OpenCommits;
  readonly merges: MarkInput['merges'];
  readonly events: readonly ObserverEvent[];
  readonly visits: readonly SessionPlace[];
  readonly observedAt: string;
  readonly stream: ObservationStream;
}

async function mergeRefusedSessions(
  repository: string,
  sessions: ReadonlyMap<string, MarkedSession>,
  input: Pick<RefusedInput, 'refused' | 'commits' | 'merges'>,
): Promise<{
  readonly own: ReadonlyMap<string, MarkedSession>;
  readonly wanted: ReadonlySet<string>;
}> {
  const { refused, commits } = input;
  const numberOf = ({ pullRequest, head }: PlacedMark) =>
    pullRequest ?? commits.get(head)?.pullRequest;
  // A landing that has the work, or may have it, comes first.
  const isOpen = ({ aim, doubts, mark }: MarkedSession['marks'][number]) =>
    !aim && doubts.length === 0 && !mark.elsewhere;
  const names = new Map<number, string>();
  const aims = new Map(
    refused.map(({ pullRequest, head, at }) => {
      const marks = [...sessions.values()].flatMap((session) => session.marks);
      // What a session said after the refusal still belongs to it.
      const until = marks
        .filter((item) => isOpen(item) && numberOf(item.mark) === pullRequest)
        .reduce((end, mark) => (instant(end) < instant(mark.at) ? mark.at : end), at);
      const delivery = String(pullRequest);
      names.set(pullRequest, delivery);
      const { tree } = commits.get(head)!;
      return [
        pullRequest,
        { delivery, pullRequest, commit: head, base: null, tree, mergedAt: until },
      ];
    }),
  );
  const own = new Map<string, MarkedSession>();
  const branches = new Map<string, Branch>();
  const branchKey = (name: string, index: number) => `${name}\0${index}`;
  for (const [name, session] of sessions) {
    let works = false;
    const marks = session.marks.map((item) => {
      if (!isOpen(item)) return item;
      const aim = aims.get(numberOf(item.mark) ?? 0);
      if (!aim) return item;
      works = true;
      return { ...item, aim };
    });
    if (!works) continue;
    for (const [index, item] of marks.entries()) {
      if (index > 0 && !marks[index - 1]!.mark.elsewhere) continue;
      const isNew = item.aim !== session.marks[index]!.aim;
      const branch =
        isNew && item.runsOn
          ? beginOf(item.mark.head, (commit) => commits.get(commit)?.parents)
          : null;
      if (branch) branches.set(branchKey(name, index), branch);
    }
    own.set(name, { ...session, marks });
  }
  const started = await branchStarts(repository, branches, input.merges);
  for (const [name, session] of own) {
    let changed = false;
    const marks = session.marks.map((item, index) => {
      const begun = started.get(branchKey(name, index));
      if (begun === undefined) return item;
      changed = true;
      return { ...item, begun };
    });
    const first = marks[0]?.begun;
    if (changed) own.set(name, { ...session, marks, ...(first ? { begun: first } : {}) });
  }
  return { own, wanted: new Set(names.values()) };
}

/** The windows of the sessions that worked on a refused change, by the same marks as for a landed one. */
export async function refusedWindows(
  repository: string,
  sessions: ReadonlyMap<string, MarkedSession>,
  input: RefusedInput,
): Promise<readonly string[]> {
  const { own, wanted } = await mergeRefusedSessions(repository, sessions, input);
  return markWindows(own, input).lines.filter((line) =>
    wanted.has(JSON.parse(line).context.delivery),
  );
}

/**
 * Proven own and foreign intervals of every session that has at least one `elsewhere: true` mark,
 * combining landed deliveries and refused attempts.
 */
export async function readSharedSessionScopes(
  repository: string,
  input: MarkInput & {
    readonly refused?: readonly Attempt[];
    readonly commits?: OpenCommits;
  },
): Promise<ReadonlyMap<string, SharedSessionScope>> {
  const sharedIds = new Set(
    input.marks.filter((mark) => mark.elsewhere).map((mark) => mark.session),
  );
  if (sharedIds.size === 0) return new Map();
  const marks = input.marks.filter((mark) => sharedIds.has(mark.session));
  const sessions = new Map(await readMarkedSessions(repository, { ...input, marks }));
  if (input.refused?.length && input.commits) {
    const { own } = await mergeRefusedSessions(repository, sessions, {
      refused: input.refused,
      commits: input.commits,
      merges: input.merges,
    });
    for (const [name, session] of own) sessions.set(name, session);
  }
  return sharedSessionScopes(sessions);
}
