// The work windows of sessions that left marks: a command such as `temrax deliver` noted which
// session called it and on which commit. The work before a mark was for the change of that commit, so
// a session with several changes is divided at its marks. A mark whose commit leads to no landed
// change divides as well, and the work before it stays without a delivery until that change lands.
import type { ObservationStream, ObserverEvent } from '@temrax/schema/observer-event';
import type { DeliveryMerge, LandedHead, LineEntry } from './deliveries.ts';
import { pseudonym, sha256 } from './digest.ts';
import {
  branchTips,
  changedBlobs,
  changedFiles,
  commitTimes,
  GitReadFailure,
  isAncestor,
  isDescendantInGraph,
  knownCommits,
  offMainGraph,
  rangeGraph,
  reflog,
  type CommitNode,
} from './local-git.ts';
import { instant, markSpan } from './visits.ts';
import {
  folderKey,
  timedStretches,
  windowEdge,
  WINDOW_SOURCE,
  type SessionPlace,
} from './work-windows.ts';

/** What a mark tells here; the file it was read from holds the client, too. */
export interface PlacedMark {
  readonly session: string;
  readonly worktree: string | null;
  readonly head: string;
  readonly at: string;
  /** It was left in another project, so it only ends what the session did here before. */
  readonly elsewhere?: boolean;
  /** What the session says about itself. */
  readonly role?: string | null;
  readonly pullRequest?: number | null;
}

export interface MarkInput {
  readonly marks: readonly PlacedMark[];
  readonly merges: readonly DeliveryMerge[];
  readonly main: string;
  /**
   * Heads that Git or a record names for a pull request, whether or not a session marked them and
   * whether or not it landed. Never a commit below such a head: an earlier landing can have brought it.
   */
  readonly heads?: readonly LandedHead[];
  /** The commits that main ended with one after the other, as `readMainLine` gives them. */
  readonly line?: readonly LineEntry[];
  /** The worktrees Git lists, by their digest. */
  readonly roots: ReadonlyMap<string, string | null>;
}

type Merge = Pick<
  DeliveryMerge,
  'delivery' | 'mergedAt' | 'commit' | 'base' | 'tree' | 'pullRequest' | 'decision'
>;
/** The merge a mark worked for, `null` for none known, 'past' when its commit had landed before. */
type Aim = Merge | null | 'past';
/** The landing that brought a commit first, and the landed head that holds the commit. */
interface Brought {
  readonly merges: readonly Merge[];
  readonly head: string;
}

const before = (a: string, b: string) => instant(a) < instant(b);
const later = (a: string, b: string) => (before(a, b) ? b : a);

/**
 * What main held before a landing. A fast-forward puts several commits there, and the first parent of
 * its last one is one of them.
 */
const baseOf = ({ base, decision }: Merge) => (decision?.headOnMain ? decision.base : base);

/** Answers for one repository which merge the work at a commit went into, and where that work began. */
async function readAims(repository: string, input: MarkInput) {
  const merges = input.merges.toSorted((a, b) =>
    before(a.mergedAt, b.mergedAt) ? -1 : before(b.mergedAt, a.mergedAt) ? 1 : 0,
  );
  const mergeIndex = new Map<Merge, number>();
  const mergesByPull = new Map<number, Merge[]>();
  const mergesByTree = new Map<string, Merge[]>();
  const line = new Map((input.line ?? []).map((entry) => [entry.commit, entry]));
  for (const [index, merge] of merges.entries()) {
    mergeIndex.set(merge, index);
    let byPr = mergesByPull.get(merge.pullRequest);
    if (!byPr) mergesByPull.set(merge.pullRequest, (byPr = []));
    byPr.push(merge);
    // A landing that changed nothing has the files of whatever landed before it.
    if (merge.base && line.get(merge.base)?.tree === merge.tree) continue;
    let byTree = mergesByTree.get(merge.tree);
    if (!byTree) mergesByTree.set(merge.tree, (byTree = []));
    byTree.push(merge);
  }
  const marked = new Set(input.marks.map((mark) => mark.head));
  const recorded = Map.groupBy(input.heads ?? [], ({ head }) => head);
  const heads = [...new Set([...marked, ...recorded.keys()])];
  const known = await knownCommits(repository, heads);
  const knownHeads = heads.filter((head) => known.has(head));
  const offGraph = new Map<string, CommitNode>();
  const onMain = new Set<string>();
  const onMainHeads: string[] = [];
  /** Recorded heads whose history is damaged. They say nothing, and the marks of the sessions still count. */
  const damaged = new Set<string>();
  if (knownHeads.length > 0) {
    try {
      for (const [id, node] of await offMainGraph(repository, knownHeads, input.main))
        offGraph.set(id, node);
    } catch (error) {
      if (!(error instanceof GitReadFailure)) throw error;
      for (const head of knownHeads) {
        if ((await isAncestor(repository, head, input.main)) === true) {
          onMain.add(head);
          onMainHeads.push(head);
          continue;
        }
        const graph = await offMainGraph(repository, [head], input.main).catch(
          (failure: unknown) => {
            if (marked.has(head) || !(failure instanceof GitReadFailure)) throw failure;
            damaged.add(head);
            return new Map<string, CommitNode>();
          },
        );
        for (const [id, node] of graph) offGraph.set(id, node);
      }
    }
  }
  const placed = await commitTimes(repository, knownHeads);
  /**
   * The landings that a record names a head for. Numbers start again when a project moves, so an
   * older landing can have the same one. It cannot have brought a commit that was made later.
   */
  const recordedFor = (head: string) =>
    (recorded.get(head) ?? []).flatMap((item) => {
      const since = placed.get(head)?.placed;
      const merge = mergesByPull
        .get(item.pullRequest)
        ?.find(({ commit, mergedAt }) =>
          item.landing === undefined
            ? since !== undefined && !before(mergedAt, since)
            : commit === item.landing,
        );
      return merge ? [{ merge, item }] : [];
    });
  for (const head of knownHeads) {
    if (!marked.has(head) || onMain.has(head)) continue;
    // `rev-list --not main` can stop early when main commit dates are out of order.
    if (!offGraph.has(head) || (await isAncestor(repository, head, input.main)) === true) {
      onMain.add(head);
      onMainHeads.push(head);
    }
  }
  // The commits that main holds now, from the first landing on, with their parents.
  let windowGraph: ReadonlyMap<string, readonly string[]> | null = null;
  if (onMainHeads.length > 0 && merges.length > 0) {
    const oldest = merges[0]!;
    const oldestBefore = oldest.decision?.headOnMain ? oldest.decision.base : oldest.base;
    const tip = merges.at(-1)!.commit;
    windowGraph = await rangeGraph(repository, tip, oldestBefore ? [oldestBefore] : []).catch(
      () => null,
    );
  }
  const graph = windowGraph;
  const parentsOf = (commit: string) => offGraph.get(commit)?.parents ?? graph?.get(commit);
  // Which commits a landing brought is known when its own head can be read, or when main holds the
  // branch. Another head of the same pull request can be an older one. The files show that, unless main
  // had changed them as well. Then it counts while no session had built on it before the landing.
  const above = firstAbove(marked, placed, parentsOf);
  const explained = new Set<Merge>();
  const perhaps: { readonly head: string; readonly merge: Merge; readonly last: boolean }[] = [];
  for (const head of known)
    for (const { merge, item } of recordedFor(head)) {
      const grown = above.get(head);
      const held = !offGraph.has(head) && !damaged.has(head);
      if (item.landing !== undefined ? held || offGraph.has(head) : held && graph?.has(head))
        explained.add(merge);
      else if (item.landing === undefined && offGraph.has(head))
        perhaps.push({
          ...{ head, merge },
          last: !item.refused && !(grown && before(grown, merge.mergedAt)),
        });
    }
  const same = await landedAs(repository, perhaps, { offGraph, line });
  for (const [index, { merge, last }] of perhaps.entries())
    if (same[index] ?? last) explained.add(merge);
  const landings = new Map<string, Brought>();
  const landedHeads: Brought[] = [];
  /** The landings with the files of a commit whose head is another one: it is a copy, or it was written anew. */
  const alike = new Map<string, readonly Merge[]>();
  for (const head of knownHeads) {
    const node = onMain.has(head) ? undefined : offGraph.get(head);
    if (!node) continue;
    // A landing before the commit was made did not bring it.
    const own = recordedFor(head).map(({ merge }) => merge);
    const equal = (mergesByTree.get(node.tree) ?? []).filter((merge) => !own.includes(merge));
    // The same files prove the branch only while nothing names it or the head that landed. Two branches
    // can hold them.
    const closed = (merge: Merge) =>
      recorded.has(head) || merge.decision !== undefined || explained.has(merge);
    const brought = [...own, ...equal.filter((merge) => !closed(merge))]
      .filter((merge) => !before(merge.mergedAt, node.committedAt))
      .sort((a, b) => mergeIndex.get(a)! - mergeIndex.get(b)!);
    if (brought.length > 0) landedHeads.push({ merges: brought, head });
    alike.set(
      head,
      equal.filter((merge) => closed(merge) && !before(merge.mergedAt, node.committedAt)),
    );
  }
  // Whatever a landed head holds went into the same change, unless an earlier landing brought it.
  landedHeads.sort((a, b) => mergeIndex.get(a.merges[0]!)! - mergeIndex.get(b.merges[0]!)!);
  for (const landing of landedHeads) {
    const open = [landing.head];
    for (let commit = open.pop(); commit !== undefined; commit = open.pop()) {
      if (landings.has(commit)) continue;
      landings.set(commit, landing);
      open.push(...offGraph.get(commit)!.parents.filter((parent) => offGraph.has(parent)));
    }
  }
  const headsOf = new Map<Merge, Set<string>>();
  const knownAs = (head: string, merge: Merge) =>
    headsOf.set(merge, (headsOf.get(merge) ?? new Set()).add(head));
  for (const head of recorded.keys())
    if (parentsOf(head)) for (const { merge } of recordedFor(head)) knownAs(head, merge);
  for (const { head, merges: landed } of landedHeads) {
    knownAs(head, landed[0]!);
    if (offGraph.get(head)!.tree === landed[0]!.tree) explained.add(landed[0]!);
  }
  if (graph !== null) {
    // In the order of main: what it held before a landing belongs to none, then what the landing brought.
    // The commits of a squashed branch reach main when a branch above it lands as it is.
    const passed = new Set<string>();
    const sweep = (from: string, landing: Brought | null) => {
      const open = [from];
      for (let commit = open.pop(); commit !== undefined; commit = open.pop()) {
        const held = graph.get(commit);
        const parents = held ?? offGraph.get(commit)?.parents;
        if (!parents || passed.has(commit)) continue;
        passed.add(commit);
        if (landing && held) landings.set(commit, landing);
        // Main held it before, whatever the walk above took it for.
        else if (held) landings.delete(commit);
        open.push(...parents);
      }
    };
    for (const merge of input.merges) {
      const before = baseOf(merge);
      if (before) sweep(before, null);
      // The lower branch can have grown since the upper one began, so its head may be off main.
      for (const head of headsOf.get(merge) ?? []) sweep(head, { merges: [merge], head });
      sweep(merge.commit, { merges: [merge], head: merge.commit });
    }
  } else
    for (const head of onMainHeads) {
      const first = await firstHolding(repository, head, merges);
      if (first && (await brought(repository, head, first)))
        landings.set(head, { merges: [first], head });
    }
  const begun = await firstWritten(repository, input.marks, landings);
  /** Whether the session later named another number on the same commit, whose change holds that commit. */
  const corrected = ({ session, head, at, pullRequest }: PlacedMark) => {
    const holding = new Set(landings.get(head)?.merges.map((merge) => merge.pullRequest));
    return input.marks.some(
      (later) =>
        later.session === session &&
        later.head === head &&
        before(at, later.at) &&
        later.pullRequest != null &&
        later.pullRequest !== pullRequest &&
        holding.has(later.pullRequest),
    );
  };
  const lines = new Map<string, string>();
  for (const mark of input.marks) {
    const root = mark.worktree && input.roots.get(mark.worktree);
    if (root && !lines.has(mark.worktree!))
      lines.set(mark.worktree!, await reflog(root).catch(() => ''));
  }
  /** What the folder of a mark held on the branch of its commit. */
  const heldWith = (mark: PlacedMark) => {
    const text = mark.worktree && lines.get(mark.worktree);
    const stretch =
      text &&
      timedStretches(text).find(({ held }) => held.some((item) => item.commit === mark.head));
    return stretch ? stretch.held : [];
  };
  /** What came after its commit there, the latest first. */
  const heldAfter = (mark: PlacedMark) =>
    heldWith(mark)
      .toReversed()
      .filter((item) => !before(item.at, mark.at.slice(0, 19) + 'Z'))
      .map((item) => item.commit);
  const replaced = (commit: string) => !landings.has(commit) && !onMain.has(commit);
  const asked = new Set(
    input.marks.flatMap((mark) => [mark.head, ...(replaced(mark.head) ? heldAfter(mark) : [])]),
  );
  const doubtful = await perhapsEarlier(repository, asked, {
    unknown: [
      ...merges.filter((merge) => !explained.has(merge) && !merge.decision?.headOnMain),
      ...[...line.values()].filter(({ named }) => !named),
    ],
    landings,
    parentsOf,
  });
  const pick = (commit: string, at: string): Aim => {
    if (doubtful.has(commit)) return null;
    const all = landings.get(commit)?.merges ?? [];
    const open = all.filter((merge) => !before(merge.mergedAt, at));
    if (new Set(open.map((merge) => merge.delivery)).size > 1) return null;
    if (open.length > 0) return open[0]!;
    // Its change had landed, or main itself ended with the commit: this is no work on another change.
    // Any other commit that main holds came there with a landing that names no pull request.
    const known = all.length > 0 || recordedFor(commit).length > 0;
    return known || (onMain.has(commit) && (line.size === 0 || line.has(commit))) ? 'past' : null;
  };
  /** The first commit of the branch that ends at `head`, and the state of main it was built on. */
  const branchOf = (head: string, merge: Merge) => {
    // A branch that landed as it was is on main now. Main did not hold it before that landing.
    const before = baseOf(merge);
    const parentsOf = (commit: string) =>
      offGraph.has(head)
        ? offGraph.get(commit)?.parents
        : before && graph && !isDescendantInGraph(graph, commit, before)
          ? graph.get(commit)
          : undefined;
    let first: string | null = null;
    let main = head;
    for (let own = parentsOf(main); own; own = parentsOf(main)) {
      // A branch without a root on main has no beginning there.
      if (own[0] === undefined) return null;
      first = main;
      main = own[0];
    }
    return first === null ? null : { first, main };
  };
  const landed = new Set(merges.map((merge) => merge.commit));
  /** The folder of a mark that still stands, and when commits were made in it. */
  const folderOf = (mark: PlacedMark) => {
    const folder = mark.worktree && input.roots.get(mark.worktree);
    const text = mark.worktree && lines.get(mark.worktree);
    if (!folder || !text) return null;
    // The oldest entry of a stretch is the move that began it. Main can also move without work.
    const made = timedStretches(text).flatMap(({ held }) =>
      held
        .slice(0, -1)
        .filter(({ commit }, index) => commit !== held[index + 1]!.commit && !landed.has(commit)),
    );
    return { folder, made: made.map(({ at }) => at) };
  };
  const aimOf = (mark: PlacedMark): Aim => {
    if (mark.elsewhere) return null;
    if (mark.pullRequest != null) {
      const own = mergesByPull.get(mark.pullRequest) ?? [];
      const open = own.find((merge) => !before(merge.mergedAt, mark.at));
      if (!open) return own.length > 0 ? 'past' : null;
      // A number from before the first commit can be right, since a branch can be written anew. It was a
      // slip when the session then named the change that holds the very commit it stood on.
      const first = begun.get(open);
      const early = first !== undefined && before(mark.at, first);
      return early && corrected(mark) ? null : open;
    }
    const aim = pick(mark.head, mark.at);
    if (aim !== null || !replaced(mark.head)) return aim;
    // An amended commit is in no history. Its folder still shows which commit replaced it.
    const next = heldAfter(mark)
      .map((commit) => pick(commit, mark.at))
      .find((found) => found !== null && found !== 'past');
    return next ?? null;
  };
  const grownFrom = new Map(
    perhaps.filter(({ merge }) => !explained.has(merge)).map(({ head, merge }) => [head, merge]),
  );
  /** The landings whose pull request had an older head below a commit that is not certainly in another one. */
  const builtOn = (commit: string) => {
    const found: Merge[] = [];
    const seen = new Set<string>();
    const certain = landings.has(commit) && !doubtful.has(commit);
    const open = certain ? [] : [...(offGraph.get(commit)?.parents ?? [])];
    for (let own = open.pop(); own !== undefined; own = open.pop()) {
      if (seen.has(own)) continue;
      seen.add(own);
      const merge = grownFrom.get(own);
      if (merge) found.push(merge);
      else open.push(...(offGraph.get(own)?.parents ?? []));
    }
    return found;
  };
  const standing = await onBranches(
    repository,
    input.marks.filter((mark) => replaced(mark.head) && !lines.get(mark.worktree ?? '')),
    input.main,
  );
  /** Whether nothing shows any more what became of a commit: no branch holds it, and its folder is gone. */
  const lost = (mark: PlacedMark) =>
    replaced(mark.head) && !lines.get(mark.worktree ?? '') && !standing.has(mark.head);
  /**
   * The changes that the work before a mark may belong to, though it is not certain: an earlier landing
   * may have brought the commit, another head has the same files, the commit stands on an older head or came
   * after it in the same folder, or the commit is gone and the session went on in the same folder.
   */
  const doubtsOf = (mark: PlacedMark): readonly string[] => {
    if (mark.elsewhere || mark.pullRequest != null) return [];
    const commits = [mark.head, ...(replaced(mark.head) ? heldAfter(mark) : [])];
    const next = lost(mark)
      ? input.marks
          .filter(
            ({ session, worktree, at }) =>
              session === mark.session && worktree === mark.worktree && before(mark.at, at),
          )
          .toSorted((a, b) => (before(a.at, b.at) ? -1 : 1))
          .map(aimOf)
          .find((aim) => aim !== null && aim !== 'past')
      : undefined;
    const groups = [
      ...commits.map((commit) => (doubtful.has(commit) ? landings.get(commit)!.merges : [])),
      ...commits.map((commit) => alike.get(commit) ?? []),
      ...commits.map(builtOn),
      heldWith(mark).flatMap(({ commit }) => grownFrom.get(commit) ?? []),
      next ? [next as Merge] : [],
    ];
    return [
      ...new Set(
        groups.flatMap((merges) => {
          const merge = merges.find(({ mergedAt }) => !before(mergedAt, mark.at));
          return merge ? [merge.delivery] : [];
        }),
      ),
    ];
  };
  return { aimOf, branchOf, folderOf, doubtsOf };
}

/**
 * Whether each landing is the squash of the head beside it, by the files that both changed. `null`: main had
 * changed one of these files since the branch left it, so the landing can hold it in a third form.
 */
async function landedAs(
  repository: string,
  pairs: readonly { readonly head: string; readonly merge: Merge }[],
  {
    offGraph,
    line,
  }: {
    readonly offGraph: ReadonlyMap<string, CommitNode>;
    readonly line: ReadonlyMap<string, LineEntry>;
  },
): Promise<readonly (boolean | null)[]> {
  const place = new Map([...line.keys()].map((commit, index) => [commit, index]));
  /** The last state of main that a branch holds, or `null` when it left main at another commit. */
  const forkOf = (head: string) => {
    let last: string | null = null;
    const seen = new Set<string>([head]);
    const open = [head];
    for (let commit = open.pop(); commit !== undefined; commit = open.pop()) {
      const node = offGraph.get(commit);
      if (!node) {
        if (!place.has(commit)) return null;
        if (last === null || place.get(last)! < place.get(commit)!) last = commit;
        continue;
      }
      for (const parent of node.parents) if (!seen.has(parent)) open.push(parent);
      for (const parent of node.parents) seen.add(parent);
    }
    return last;
  };
  const known = pairs.map(({ head, merge }) => {
    const [fork, base] = [forkOf(head), baseOf(merge)];
    return fork && base ? { head, fork, base, landed: merge.commit } : null;
  });
  const asked = known.flatMap((item) =>
    item
      ? [
          { commit: item.landed, since: item.base },
          { commit: item.head, since: item.fork },
          { commit: item.base, since: item.fork },
        ]
      : [],
  );
  let changes: readonly ReadonlyMap<string, string>[];
  try {
    changes = await changedBlobs(repository, asked);
  } catch (error) {
    if (!(error instanceof GitReadFailure)) throw error;
    return pairs.map(() => null);
  }
  let index = 0;
  return known.map((item) => {
    if (!item) return null;
    const [landed, own, meanwhile] = changes.slice(index, (index += 3)) as [
      ...[ReadonlyMap<string, string>, ReadonlyMap<string, string>, ReadonlyMap<string, string>],
    ];
    const equal =
      landed.size === own.size && [...own].every(([file, blob]) => landed.get(file) === blob);
    if (equal) return own.size > 0;
    return [...own.keys()].some((file) => meanwhile.has(file)) ? null : false;
  });
}

/** The commits that a branch holds and main does not, when one of the marks needs them. */
async function onBranches(
  repository: string,
  marks: readonly PlacedMark[],
  main: string,
): Promise<ReadonlyMap<string, unknown>> {
  if (marks.length === 0) return new Map();
  try {
    return await offMainGraph(repository, await branchTips(repository), main);
  } catch (error) {
    if (!(error instanceof GitReadFailure)) throw error;
    // Without an answer every commit may still stand on one.
    return new Map(marks.map(({ head }) => [head, null]));
  }
}

/** When the first marked commit was made that stands on a commit, for every commit below a mark. */
function firstAbove(
  marked: ReadonlySet<string>,
  placed: ReadonlyMap<string, { readonly placed: string }>,
  parentsOf: (commit: string) => readonly string[] | undefined,
): ReadonlyMap<string, string> {
  const heads = [...marked].flatMap((head) => {
    const time = placed.get(head);
    return time ? [{ head, at: time.placed }] : [];
  });
  const above = new Map<string, string>();
  for (const { head, at } of heads.sort((a, b) => (before(a.at, b.at) ? -1 : 1))) {
    const open = [...(parentsOf(head) ?? [])];
    for (let commit = open.pop(); commit !== undefined; commit = open.pop()) {
      if (above.has(commit)) continue;
      above.set(commit, at);
      open.push(...(parentsOf(commit) ?? []));
    }
  }
  return above;
}

/**
 * Those of the commits that an earlier landing may have brought whose head nobody knows. A branch
 * can stand on another one that somebody merged by hand. Then the commits of the lower one are no
 * work on the upper one. Such a landing leaves nothing of a commit to the upper landing alone. One
 * that only shares a file, as a list of changes that everybody writes to, is somebody else's.
 */
async function perhapsEarlier(
  repository: string,
  commits: ReadonlySet<string>,
  {
    unknown,
    landings,
    parentsOf,
  }: {
    /** The landings whose head nobody knows. */
    readonly unknown: readonly Pick<Merge, 'commit' | 'mergedAt'>[];
    readonly landings: ReadonlyMap<string, Brought>;
    readonly parentsOf: (commit: string) => readonly string[] | undefined;
  },
): Promise<ReadonlySet<string>> {
  const below = new Map<string, { readonly work: string; readonly upper: Merge }>();
  for (const commit of unknown.length > 0 ? commits : []) {
    const landing = landings.get(commit);
    if (!landing || landing.head === commit) continue;
    // A merge into the branch is not its work. The commit before it is.
    let work = commit;
    for (let own = parentsOf(work); own && own.length > 1; own = parentsOf(work)) work = own[0]!;
    if (parentsOf(work)) below.set(commit, { work, upper: landing.merges[0]! });
  }
  const works = [...new Set([...below.values()].map(({ work }) => work))];
  const times = await commitTimes(repository, works);
  const between = ({ work, upper }: { readonly work: string; readonly upper: Merge }) =>
    unknown.filter(
      ({ mergedAt }) =>
        !before(mergedAt, times.get(work)!.placed) && before(mergedAt, upper.mergedAt),
    );
  const suspects = [...below]
    .map(([commit, item]) => ({ commit, ...item, earlier: between(item) }))
    .filter(({ earlier }) => earlier.length > 0);
  if (suspects.length === 0) return new Set();
  const uppers = new Set(suspects.map(({ upper }) => upper));
  const since = [...uppers].flatMap((upper) => {
    const base = baseOf(upper);
    return base ? [[upper.commit, base] as const] : [];
  });
  let files: ReadonlyMap<string, ReadonlySet<string>>;
  let landed: ReadonlyMap<string, ReadonlySet<string>>;
  try {
    const read = suspects.flatMap(({ work, earlier }) => [work, ...earlier.map((m) => m.commit)]);
    files = await changedFiles(repository, [...new Set(read)]);
    const commits = [...uppers].map(({ commit }) => commit);
    landed = await changedFiles(repository, commits, new Map(since));
  } catch (error) {
    if (!(error instanceof GitReadFailure)) throw error;
    return new Set(suspects.map(({ commit }) => commit));
  }
  return new Set(
    suspects
      .filter(({ work, upper, earlier }) => {
        const own = files.get(work)!;
        // A file that came and went on the lower branch is in no landing.
        const left = own.intersection(landed.get(upper.commit)!);
        return earlier.some(({ commit }) => {
          const others = files.get(commit)!;
          return !own.isDisjointFrom(others) && left.isSubsetOf(others);
        });
      })
      .map(({ commit }) => commit),
  );
}

/**
 * When the first commit of each landing was written that a session names by its number, by its author's
 * clock. A landing whose own commits are not known here has none.
 */
async function firstWritten(
  repository: string,
  marks: readonly PlacedMark[],
  landings: ReadonlyMap<string, Brought>,
): Promise<ReadonlyMap<Merge, string>> {
  const named = new Set(marks.map((mark) => mark.pullRequest ?? null));
  const own: { readonly commit: string; readonly merge: Merge }[] = [];
  for (const [commit, { merges }] of landings)
    for (const merge of merges)
      // The commit of a squash or a merge is written at the landing.
      if (named.has(merge.pullRequest) && (commit !== merge.commit || merge.decision?.headOnMain))
        own.push({ commit, merge });
  const times = await commitTimes(repository, [...new Set(own.map(({ commit }) => commit))]);
  const first = new Map<Merge, string>();
  for (const { commit, merge } of own) {
    const written = times.get(commit)?.written;
    const known = first.get(merge);
    if (written !== undefined && (known === undefined || before(written, known)))
      first.set(merge, written);
  }
  return first;
}

/** The first merge whose commit holds `head`. Each later one holds it as well. */
async function firstHolding(repository: string, head: string, merges: readonly Merge[]) {
  let from = 0;
  let to = merges.length;
  while (from < to) {
    const middle = (from + to) >> 1;
    if ((await isAncestor(repository, head, merges[middle]!.commit)) === true) to = middle;
    else from = middle + 1;
  }
  return merges[from];
}

/** Whether the merge itself put the commit on the main line, which did not hold it before. */
async function brought(repository: string, head: string, merge: Merge) {
  if (head === merge.commit) return true;
  const before = baseOf(merge);
  return !!before && (await isAncestor(repository, head, before)) === false;
}

/** A marked session: its name in a client file, and its marks in time with what they were for. */
export interface MarkedSession {
  readonly id: string;
  readonly marks: readonly TimedMark[];
  /** Before this time the branch of the first mark cannot have existed. */
  readonly begun?: string;
  /** Where the first mark was left, and when commits were made there. */
  readonly place?: { readonly folder: string; readonly made: readonly string[] };
}

interface TimedMark {
  readonly mark: PlacedMark;
  /** The changes that do not get the work before this mark, although it may be theirs. */
  readonly doubts: readonly string[];
  readonly at: string;
  readonly aim: Merge | null;
  /** The role of the work before this mark, and of the work after it. */
  readonly role: string;
  readonly next: string;
  /** The command that left the mark works on, unlike a session that names a pull request. */
  readonly runsOn: boolean;
}

// A session keeps the role it named until it names another one. Its work before the first name was
// in that role, unless a command of its own shows that it was writing a change by then.
function withRoles(
  marks: readonly PlacedMark[],
  { aimOf, doubtsOf }: Pick<Awaited<ReturnType<typeof readAims>>, 'aimOf' | 'doubtsOf'>,
) {
  let current: string | undefined;
  return marks
    .toSorted((a, b) => (before(a.at, b.at) ? -1 : 1))
    .map((mark) => {
      const role = current ?? mark.role ?? UNNAMED;
      current = mark.role ?? role;
      const runsOn = mark.pullRequest == null;
      const aim = aimOf(mark);
      const doubts = aim === null ? doubtsOf(mark) : [];
      return { mark, at: mark.at, aim, doubts, role, next: current, runsOn };
    });
}
// Not `implementer`: that one is always the session's own word.
const UNNAMED = 'author';

/** The marked sessions by the name the journal stores. A mark after a landing tells nothing new. */
export async function readMarkedSessions(
  repository: string,
  input: MarkInput,
): Promise<ReadonlyMap<string, MarkedSession>> {
  const sessions = new Map<string, MarkedSession>();
  if (input.marks.length === 0) return sessions;
  const aims = await readAims(repository, input);
  const { branchOf, folderOf } = aims;
  const branches = new Map<string, { readonly first: string; readonly main: string }>();
  for (const [id, own] of Map.groupBy(input.marks, (mark) => mark.session)) {
    const marks = withRoles(own, aims).filter((mark): mark is TimedMark => mark.aim !== 'past');
    if (marks.length === 0) continue;
    const name = pseudonym('session', id);
    const { mark, aim, runsOn } = marks[0]!;
    // Who names a pull request steers it, and that work begins before the branch.
    const branch = aim && runsOn ? branchOf(mark.head, aim) : null;
    if (branch) branches.set(name, branch);
    const place = own.some((item) => before(item.at, mark.at)) ? null : folderOf(mark);
    sessions.set(name, { id, marks, ...(place ? { place } : {}) });
  }
  const times = await commitTimes(repository, [
    ...new Set([...branches.values()].flatMap(({ first, main }) => [first, main])),
  ]);
  for (const [name, { first, main }] of branches) {
    const { written } = times.get(first)!;
    const { placed } = times.get(main)!;
    // After a rebase main is younger than the work. Then its last landing before that work counts.
    const begun = before(written, placed)
      ? input.merges
          .map((merge) => merge.mergedAt)
          .filter((mergedAt) => !before(written, mergedAt))
          .reduce<string | undefined>((a, b) => (a === undefined ? b : later(a, b)), undefined)
      : placed;
    if (begun !== undefined) sessions.set(name, { ...sessions.get(name)!, begun });
  }
  return sessions;
}

/**
 * Whether nothing but its first mark is known of a session: up to that mark it stayed in the folder
 * of the mark, and no commit was made there before the branch began.
 */
function onlyOneChange(
  { marks, begun, place }: MarkedSession,
  from: string,
  visits: readonly SessionPlace[],
) {
  const first = visits[0];
  const until = visits.at(-1)?.until;
  if (!place || !begun || !first || before(from, first.since)) return false;
  const folder = folderKey(place.folder);
  return (
    folder !== null &&
    (!until || !before(until, marks[0]!.at)) &&
    visits.every(
      ({ worktree, since }, index) =>
        folderKey(worktree) === folder && (index === 0 || visits[index - 1]!.until === since),
    ) &&
    !place.made.some((at) => !before(at, from) && before(at, begun))
  );
}

/** Any other evidence places a marked session up to its first mark only. */
export function untilFirstMark(
  visits: readonly SessionPlace[],
  sessions: ReadonlyMap<string, MarkedSession>,
): SessionPlace[] {
  return visits.flatMap((visit) => {
    const name = visit.hook === undefined ? pseudonym('session', visit.session) : visit.session;
    const first = sessions.get(name)?.marks[0]!.at;
    if (first === undefined || (visit.until && before(visit.until, first))) return [visit];
    return before(visit.since, first) ? [{ ...visit, until: first }] : [];
  });
}

/**
 * The windows between the marks of each session. `since` names the time from which the marks of a
 * session decide alone.
 */
export function markWindows(
  sessions: ReadonlyMap<string, MarkedSession>,
  input: Pick<MarkInput, 'merges'> & {
    /** The events the journal holds with this collection. */
    readonly events: readonly ObserverEvent[];
    /** Where each session was at work, in time. */
    readonly visits: readonly SessionPlace[];
    readonly observedAt: string;
    readonly stream: ObservationStream;
  },
) {
  const lines: string[] = [];
  /** Work that a change does not get because of a doubt, and the ids of such gaps that are settled. */
  const doubts: Extract<ObserverEvent, { kind: 'gap' }>[] = [];
  const settled = new Set<string>();
  const visits = Map.groupBy(input.visits, (visit) =>
    visit.hook === undefined ? pseudonym('session', visit.session) : visit.session,
  );
  const since = new Map<string, string>();
  const landed = new Map(input.merges.map((merge) => [merge.delivery, merge.mergedAt]));
  const starts = new Map<string, string>();
  const usages = new Map<string, string[]>();
  const landings = new Map<string, string[]>();
  /** The changes with a doubt from an earlier collection, and the ends of the work that one placed. */
  const doubted = new Set<string>();
  const stored = new Set<string>();
  const placed = new Set<string>();
  for (const event of input.events) {
    const { session, delivery } = event.context;
    if (event.source.adapter === WINDOW_SOURCE && delivery !== undefined) {
      if (event.kind === 'gap') {
        doubted.add(delivery);
        stored.add(event.eventId);
      } else if (event.kind === 'time_span' && event.payload.edge === 'end')
        placed.add(`${session} ${event.occurredAt}`);
    }
    if (session === undefined || event.occurredAt === null || !sessions.has(session)) continue;
    const start = starts.get(session);
    if (event.kind === 'usage') {
      const own = usages.get(session) ?? [];
      own.push(event.occurredAt);
      usages.set(session, own);
    }
    const works =
      event.kind === 'usage' || (event.kind === 'time_span' && event.payload.phase === 'turn');
    if (works && (start === undefined || before(event.occurredAt, start)))
      starts.set(session, event.occurredAt);
    const landing = delivery === undefined ? undefined : landed.get(delivery);
    if (event.source.adapter === WINDOW_SOURCE && landing !== undefined)
      landings.set(session, [...(landings.get(session) ?? []), landing]);
  }
  for (const [name, session] of sessions) {
    const { id, marks, begun } = session;
    const start = starts.get(name);
    if (start === undefined) continue;
    // What the session did for changes that landed before its first mark is placed already.
    let from = (landings.get(name) ?? [])
      .filter((landing) => !before(marks[0]!.at, landing))
      .reduce(later, start);
    since.set(name, from);
    const decides = { place: { session: id, worktree: '', since: from }, ownEnd: true } as const;
    const span = markSpan(name, undefined, from);
    lines.push(windowEdge(input, { ...decides, span, edge: 'start', at: from }));
    // What came before the branch could exist was for something else, and nobody can say for what.
    if (begun && !onlyOneChange(session, from, visits.get(name) ?? [])) from = later(from, begun);
    const window = (delivery: string, role: string, end: string) => {
      const start = from;
      if (!before(start, end)) return;
      from = end;
      const place = { session: id, worktree: '', since: start };
      const span = markSpan(name, delivery, start);
      const both = { span, delivery, place, role, ownEnd: true };
      lines.push(
        windowEdge(input, { ...both, edge: 'start', at: start }),
        windowEdge(input, { ...both, edge: 'end', at: end }),
      );
    };
    for (const [index, { mark, at, aim, doubts: open, role, next, runsOn }] of marks.entries()) {
      const idOf = (...delivery: readonly string[]) =>
        sha256([WINDOW_SOURCE, name, mark.head, at, 'doubt', ...delivery].join('\n'));
      const since = from;
      const worked =
        !placed.has(`${name} ${at}`) &&
        usages.get(name)?.some((when) => !before(when, since) && !before(at, when));
      const raised = new Set(worked ? open : []);
      for (const delivery of raised)
        doubts.push({
          ...{ schemaVersion: 1, kind: 'gap', eventId: idOf(delivery), occurredAt: null },
          ...{ observedAt: input.observedAt, stream: input.stream },
          source: { adapter: WINDOW_SOURCE, adapterVersion: 1, formatVersion: '1' },
          context: { delivery },
          payload: { dimension: 'attribution', reason: 'missing_source', records: 1 },
        });
      // What an earlier collection doubted counts until this one sees it otherwise. The first form of
      // these ids named no change.
      const unnamed = idOf();
      const again = [
        unnamed,
        ...[...doubted].filter((item) => !raised.has(item)).map((item) => idOf(item)),
      ];
      for (const id of again) if (stored.has(id)) settled.add(id);
      if (aim) window(aim.delivery, role, at);
      from = later(from, at);
      // The command that lands a change runs on after its mark, and so does the session.
      const following = marks[index + 1]?.at;
      if (aim && runsOn && (following === undefined || !before(following, aim.mergedAt)))
        window(aim.delivery, next, aim.mergedAt);
    }
  }
  return { lines, since, doubts, settled };
}
