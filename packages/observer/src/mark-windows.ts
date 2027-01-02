// The work windows of sessions that left marks: a command such as `temrax deliver` noted which
// session called it and on which commit. The work before a mark was for the change of that commit, so
// a session with several changes is divided at its marks. A mark whose commit leads to no landed
// change divides as well, and the work before it stays without a delivery until that change lands.
import type { ObservationStream, ObserverEvent } from '@temrax/schema/observer-event';
import type { DeliveryMerge, LandedHead, LineEntry } from './deliveries.ts';
import { pseudonym, sha256 } from './digest.ts';
import {
  changedFiles,
  commitTimes,
  GitReadFailure,
  isAncestor,
  isDescendantInGraph,
  isShallow,
  knownCommits,
  mainGraphReader,
  mergedTrees,
  offMainGraph,
  rangeGraph,
  reflog,
  type CommitNode,
} from './local-git.ts';
import { squashOf, type SquashMemory } from './squash-memory.ts';
import { instant, markSpan } from './visits.ts';
import {
  folderKey,
  madeIn,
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
  /** Whether its folder made the commit. Without it the history of the folder is asked, if it is still there. */
  readonly made?: boolean | null;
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
  /** When each session was first at work, by the name the journal stores. */
  readonly starts?: ReadonlyMap<string, string>;
  /** What earlier collections had Git work out. */
  readonly squashes?: SquashMemory;
}

type Merge = Pick<
  DeliveryMerge,
  'delivery' | 'mergedAt' | 'commit' | 'base' | 'tree' | 'pullRequest' | 'decision' | 'decisionAt'
>;
/** The merge a mark worked for, `null` for none known, 'past' when the session only looked at a landing. */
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
    if (merge.pullRequest !== null) {
      let byPr = mergesByPull.get(merge.pullRequest);
      if (!byPr) mergesByPull.set(merge.pullRequest, (byPr = []));
      byPr.push(merge);
    }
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
  const readMainGraph = mainGraphReader(repository, input.main);
  if (knownHeads.length > 0) {
    try {
      for (const [id, node] of await offMainGraph(repository, knownHeads, input.main))
        offGraph.set(id, node);
    } catch (error) {
      if (!(error instanceof GitReadFailure)) throw error;
      const knownOnMain = await readMainGraph();
      for (const head of knownHeads) {
        const onMainNow =
          knownOnMain !== null
            ? knownOnMain.has(head)
            : (await isAncestor(repository, head, input.main)) === true;
        if (onMainNow) {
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
  const needMainCheck = knownHeads.some(
    (head) => marked.has(head) && !onMain.has(head) && offGraph.has(head),
  );
  const knownOnMain = needMainCheck ? await readMainGraph() : null;
  for (const head of knownHeads) {
    if (!marked.has(head) || onMain.has(head)) continue;
    // `rev-list --not main` can stop early when main commit dates are out of order.
    if (
      !offGraph.has(head) ||
      (knownOnMain !== null
        ? knownOnMain.has(head)
        : (await isAncestor(repository, head, input.main)) === true)
    ) {
      onMain.add(head);
      onMainHeads.push(head);
    }
  }
  // The commits that main holds now, from the first landing on, with their parents.
  let windowGraph: ReadonlyMap<string, readonly string[]> | null = null;
  if (onMainHeads.length > 0 && merges.length > 0) {
    const oldest = merges[0]!;
    const oldestBefore = oldest.decision?.headOnMain ? oldest.decision.base : oldest.base;
    // A landing without a name can stand above the last one that has one.
    const tip = input.line?.at(-1)?.commit ?? merges.at(-1)!.commit;
    windowGraph = await rangeGraph(repository, tip, oldestBefore ? [oldestBefore] : []).catch(
      () => null,
    );
  }
  const graph = windowGraph;
  const parentsOf = (commit: string) => offGraph.get(commit)?.parents ?? graph?.get(commit);
  // Which commits a landing brought is known when its own head can be read, or when main holds the
  // branch. Another head of the same pull request can be an older one, and Git shows that. It has to work
  // out the squash, so it is asked only for the landings since the first marked commit.
  const begin = [...marked]
    .flatMap((head) => placed.get(head)?.placed ?? [])
    .reduce((a, b) => (before(a, b) ? a : b), new Date().toISOString());
  const explained = new Set<Merge>();
  const perhaps: HeadOfLanding[] = [];
  for (const head of known)
    for (const { merge, item } of damaged.has(head) ? [] : recordedFor(head))
      if (item.landing !== undefined || merge.decision?.headOnMain) explained.add(merge);
      // Main can hold it through another landing, and that says nothing about this one.
      else perhaps.push({ head, merge });
  const asking = perhaps.filter(({ merge }) => !before(merge.mergedAt, begin));
  for (const merge of await landedAs(repository, asking, input.squashes)) explained.add(merge);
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
  /** Every landed head that holds a commit, the first one before the others. */
  const holders = new Map<string, Merge[]>();
  for (const { merges: brought, head } of landedHeads) {
    const open = [head];
    const passed = new Set(open);
    for (let commit = open.pop(); commit !== undefined; commit = open.pop()) {
      holders.set(commit, [...(holders.get(commit) ?? []), brought[0]!]);
      for (const parent of offGraph.get(commit)!.parents)
        if (offGraph.has(parent) && !passed.has(parent)) {
          passed.add(parent);
          open.push(parent);
        }
    }
  }
  /**
   * The changes that may have brought a commit. The record of a landing can name a head that somebody threw
   * away, so it goes on to the next one until a landing has the files of its head.
   */
  const mayHaveBrought = (commit: string): readonly Merge[] => {
    const all = holders.get(commit) ?? [];
    const proven = all.findIndex((merge) => explained.has(merge));
    return all.length > 0
      ? all.slice(0, proven < 0 ? all.length : proven + 1)
      : (landings.get(commit)?.merges.slice(0, 1) ?? []);
  };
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
  const stretches = new Map([...lines].map(([worktree, text]) => [worktree, timedStretches(text)]));
  /** What the folder of a mark held after its commit, the latest first. */
  const heldAfter = ({ worktree, head, at }: PlacedMark) => {
    const all = worktree === null ? [] : (stretches.get(worktree) ?? []);
    const stretch = all.find(({ held }) => held.some((item) => item.commit === head));
    return (stretch?.held ?? [])
      .toReversed()
      .filter((item) => !before(item.at, at.slice(0, 19) + 'Z'))
      .map((item) => item.commit);
  };
  const replaced = (commit: string) => !landings.has(commit) && !onMain.has(commit);
  const asked = new Set(
    input.marks.flatMap((mark) => [mark.head, ...(replaced(mark.head) ? heldAfter(mark) : [])]),
  );
  // What replaced a commit can be on main without a mark of its own.
  const taken = await heldByMain(
    repository,
    [...asked].filter((commit) => !landings.has(commit) && !offGraph.has(commit)),
    input.main,
  );
  const mainHas = (commit: string) =>
    onMain.has(commit) || taken.has(commit) || graph?.has(commit) === true;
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
    // A session can have put the commit on main itself. The number in its words can be that of an issue.
    if (all.some((merge) => merge.commit === commit && !explained.has(merge) && !merge.decision))
      return null;
    const open = all.filter((merge) => !before(merge.mergedAt, at));
    if (new Set(open.map((merge) => merge.delivery)).size > 1) return null;
    if (open.length > 0) return open[0]!;
    // Many a session begins on main and says its role there. It looked at a landing, which is no work on another
    // change. Every other commit divides: the work before the mark was for it, whether its change had landed,
    // came to main without a name or did not land at all.
    if (line.size === 0) return onMain.has(commit) || all.length > 0 ? 'past' : null;
    return line.has(commit) && all.length > 0 ? 'past' : null;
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
    return beginOf(head, parentsOf);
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
  // An amended commit and a rebased one keep their author and the time they were written.
  const written = await commitTimes(repository, [
    ...new Set([...landings.keys(), ...offGraph.keys(), ...onMain]),
  ]);
  const formOf = (commit: string) => written.get(commit)?.form;
  const forms = Map.groupBy(
    [...landings.keys()].filter((commit) => formOf(commit) !== undefined),
    formOf,
  );
  /** The landings that brought another form of a commit. */
  const otherForms = (commit: string) =>
    (forms.get(formOf(commit)) ?? []).filter((other) => other !== commit).flatMap(mayHaveBrought);
  /**
   * The earlier landing that brought a commit in another form. The branch was written anew after another
   * one had begun on the commit, and that one brought it as it was. Nobody can say which of them counts.
   */
  const rewritten = (commit: string, aim: Merge) =>
    otherForms(commit).find(
      (merge) => merge.delivery !== aim.delivery && before(merge.mergedAt, aim.mergedAt),
    );
  const earlyNumber = (mark: PlacedMark, merge: Merge) => {
    const first = begun.get(merge);
    return first !== undefined && before(mark.at, first);
  };
  const aimOf = (mark: PlacedMark): Aim => {
    if (mark.elsewhere) return null;
    if (mark.pullRequest != null) {
      const own = mergesByPull.get(mark.pullRequest) ?? [];
      const open = own.find((merge) => !before(merge.mergedAt, mark.at));
      // The work was for a change that had landed, or that did not land yet. It is for no other one.
      if (!open) return null;
      // A number from before the first commit can be right, since a branch can be written anew. It was a
      // slip when the session then named the change that holds the very commit it stood on.
      return earlyNumber(mark, open) && corrected(mark) ? null : open;
    }
    const aim = pick(mark.head, mark.at);
    if (aim && aim !== 'past' && rewritten(mark.head, aim)) return null;
    if (aim !== null || !replaced(mark.head)) return aim;
    // An amended commit is in no history. Its folder still shows which commit replaced it.
    // The branch can go on for another change after that, so the search ends with the first commit main has.
    const next = heldAfter(mark).find((commit) => landings.has(commit) || mainHas(commit));
    const found = next === undefined ? null : pick(next, mark.at);
    return found === 'past' ? null : found;
  };
  const both = (commit: string) => {
    const [aim] = landings.get(commit)?.merges ?? [];
    const earlier = aim && rewritten(commit, aim);
    return earlier ? [[aim, earlier]] : [];
  };
  /**
   * The changes that the work before a mark may belong to, though it is not certain: an earlier landing
   * may have brought the commit, another form of it landed, or another head has the same files. A change that
   * has the work says so, too, when only an older head is known.
   */
  const doubtsOf = (mark: PlacedMark, aim: Aim): readonly string[] => {
    if (mark.elsewhere || aim === 'past') return [];
    if (mark.pullRequest != null) {
      // The number may be right after a rewrite. Only the commit itself can confirm it here.
      return aim && earlyNumber(mark, aim) && !landings.get(mark.head)?.merges.includes(aim)
        ? [aim.delivery]
        : [];
    }
    if (aim) {
      // The commit belongs to the pull request, but another head of it landed.
      const older = perhaps.some(({ merge }) => merge === aim) && !explained.has(aim);
      // A record names the head for another pull request, too. Then nothing tells the two apart.
      const { head } = landings.get(mark.head) ?? mark;
      const shared = recorded.get(head)?.some((item) => item.pullRequest !== aim.pullRequest);
      const rivals = shared ? recordedFor(head).map(({ merge }) => merge.delivery) : [];
      return older || shared ? [...new Set([aim.delivery, ...rivals])] : [];
    }
    const commits = [mark.head, ...(replaced(mark.head) ? heldAfter(mark) : [])];
    const groups = commits.flatMap((commit) => [
      doubtful.has(commit) ? [...landings.get(commit)!.merges, ...mayHaveBrought(commit)] : [],
      ...both(commit),
      landings.has(commit) ? [] : otherForms(commit),
      alike.get(commit) ?? [],
    ]);
    const open = groups.flat().filter(({ mergedAt }) => !before(mergedAt, mark.at));
    return [...new Set(open.map(({ delivery }) => delivery))];
  };
  const byGitHub = 'noreply@github.com';
  /** Whether the session was at work when the commit was made. Without its first record nothing says so. */
  const madeSince = (session: string, commit: string) => {
    const start = input.starts?.get(pseudonym('session', session));
    const put = written.get(commit)?.placed;
    return start === undefined || put === undefined || !before(put, start.slice(0, 19) + 'Z');
  };
  /** Whether the commit a session began on can be work of its own, made in a folder that nobody knows. */
  const perhapsOwn = ({ session, head }: PlacedMark, next: string) => {
    const who = written.get(head)?.by;
    const same = who !== undefined && who !== byGitHub && who === written.get(next)?.by;
    return same && madeSince(session, head);
  };
  /** The first mark on a commit. Two sessions can share a folder, and one that makes a commit marks it at once. */
  const firstOn = new Map<string, PlacedMark>();
  for (const mark of input.marks) {
    const known = firstOn.get(mark.head);
    if (!known || before(mark.at, known.at)) firstOn.set(mark.head, mark);
  }
  const madeOf = (mark: PlacedMark) =>
    mark.made ?? madeIn((mark.worktree && lines.get(mark.worktree)) || '', mark.head);
  /** Whether every landing that brought the commit was over by the time of the mark. */
  const wasOver = ({ head, at }: PlacedMark) =>
    landings.get(head)?.merges.every((merge) => before(merge.mergedAt, at)) === true;
  /** Whether the session had divided its work at this commit of its own before. */
  const dividedAt = ({ session, head, at }: PlacedMark) => {
    const first = firstOn.get(head);
    return first?.session === session && before(first.at, at) && madeOf(first) === true;
  };
  /**
   * Whether a session only began at a mark: on what main held by then, or on the branch below its own. The
   * work before such a mark goes on to the change that came next. `marks` are those of one session, in time.
   * 'perhaps': it made its next commit in the folder of the mark, but only after main had taken this one, or
   * main has the commit and nothing shows since when.
   */
  const beganOn = (mark: PlacedMark, marks: readonly PlacedMark[]): boolean | 'perhaps' => {
    if (mark.elsewhere || mark.pullRequest != null) return false;
    const { head, at } = mark;
    const held = line.get(head);
    if (held && !before(at, held.mergedAt)) {
      const own = firstOn.get(head) === mark && marks.some((o) => o.head === head && madeOf(o));
      // The user or another session can have made it in this folder before this one was at work.
      return !own || !madeSince(mark.session, head);
    }
    // The folder has to say so: without its history the commit can be the session's own.
    if (madeOf(mark) !== false) return false;
    const next = marks.find(
      (other) => before(at, other.at) && other.worktree === mark.worktree && other.head !== head,
    );
    if (next && madeOf(next) === true) {
      if (holds(next.head, head, (commit) => offGraph.get(commit)?.parents)) return true;
      if (holds(next.head, head, parentsOf)) return 'perhaps';
    }
    // It can have been the tip of main, until a push by hand led the first parents along another branch. And
    // nobody works on a branch any more that had landed by then.
    return (landings.has(head) ? wasOver(mark) : mainHas(head)) && 'perhaps';
  };
  const holds = (
    head: string,
    commit: string,
    parents: (commit: string) => readonly string[] | undefined,
  ) => {
    const passed = new Set<string>();
    const open = [head];
    const form = formOf(commit);
    for (let one = open.pop(); one !== undefined; one = open.pop()) {
      // A rebase writes the commits of the lower branch anew as well.
      if (one === commit || (form !== undefined && formOf(one) === form)) return true;
      if (passed.has(one)) continue;
      passed.add(one);
      open.push(...(parents(one) ?? []));
    }
    return false;
  };
  const provenAt = (commit: string) => landings.get(commit)?.merges.find((m) => explained.has(m));
  /**
   * The change of a branch whose last commits came to main without its number: the gate let an earlier head through,
   * and somebody pushed what was committed there afterwards.
   */
  const wentOn = (mark: PlacedMark): readonly string[] => {
    const { worktree, head, at } = mark;
    if (mark.elsewhere || mark.pullRequest != null || madeOf(mark) !== true) return [];
    const there = input.marks.filter((other) => worktree !== null && other.worktree === worktree);
    const later = there.filter((other) => before(at, other.at)).map((other) => other.head);
    const pushed = [head, ...heldAfter(mark), ...later].some(
      (commit) => mainHas(commit) && !provenAt(commit),
    );
    if (!pushed) return [];
    const stretch = (stretches.get(worktree ?? '') ?? []).find(({ held }) =>
      held.some(({ commit }) => commit === head),
    );
    return there
      .filter((other) => before(other.at, at))
      .filter((other) => !stretch || stretch.held.some(({ commit }) => commit === other.head))
      .flatMap((other) => provenAt(other.head) ?? [])
      .filter(({ decision }) => decision?.headOnMain)
      .map(({ delivery }) => delivery);
  };
  /** The changes with the files of a commit whose head turned out to be another one. */
  const onlyAlike = ({ head }: PlacedMark) =>
    landings.has(head) ? [] : (alike.get(head) ?? []).map(({ delivery }) => delivery);
  /**
   * Whether a session stands on a commit off the first parents of main that its folder did not make, or whose
   * change had landed by then. Then nobody can say for which change it reads from there on.
   */
  const borrows = (mark: PlacedMark) =>
    !mark.elsewhere &&
    mark.pullRequest == null &&
    !(line.size === 0 ? onMain : line).has(mark.head) &&
    (madeOf(mark) === false || wasOver(mark));
  const signs = { doubtsOf, perhapsOwn, wentOn, onlyAlike, borrows };
  return { aimOf, branchOf, folderOf, beganOn, dividedAt, ...signs };
}

/** Those of the commits that main holds. One that Git does not know any more is none of them. */
async function heldByMain(repository: string, commits: readonly string[], main: string) {
  try {
    const known = await knownCommits(repository, commits);
    const off = await offMainGraph(repository, [...known], main);
    return new Set([...known].filter((commit) => !off.has(commit)));
  } catch (error) {
    if (!(error instanceof GitReadFailure)) throw error;
    return new Set<string>();
  }
}

interface HeadOfLanding {
  readonly head: string;
  readonly merge: Merge;
}

/** The landings that hold what a squash of the head beside them gives. */
async function landedAs(
  repository: string,
  pairs: readonly HeadOfLanding[],
  squashes?: SquashMemory,
): Promise<readonly Merge[]> {
  // The first commit of a repository has nothing before it.
  const known = pairs.flatMap(({ head, merge }) => {
    const onto = baseOf(merge);
    return onto ? [{ merge, head, onto, squash: squashOf(onto, head) }] : [];
  });
  const before = squashes?.read() ?? new Map<string, string | null>();
  const open = known.filter(({ squash }) => !before.has(squash));
  // Without an answer of Git every head may be an older one, and the next collection asks again.
  const answers = await mergedTrees(repository, open).catch((error: unknown) => {
    if (error instanceof GitReadFailure) return null;
    throw error;
  });
  const trees = new Map(before);
  for (const [index, { squash }] of open.entries()) if (answers) trees.set(squash, answers[index]!);
  // Only what this collection asked for stays, so the memory does not outgrow the landings.
  if (answers && open.length > 0 && !(await isShallow(repository)))
    squashes?.keep(
      new Map(
        known.flatMap(({ squash }) => (trees.has(squash) ? [[squash, trees.get(squash)!]] : [])),
      ),
    );
  return known.flatMap(({ merge, squash }) => (trees.get(squash) === merge.tree ? [merge] : []));
}

/** The first commit of a branch, and the state of main it was built on. */
export interface Branch {
  readonly first: string;
  readonly main: string;
}

/** Where the branch that ends at `head` began. `parentsOf` answers only for commits of the branch. */
export function beginOf(
  head: string,
  parentsOf: (commit: string) => readonly string[] | undefined,
): Branch | null {
  let first: string | null = null;
  let main = head;
  for (let own = parentsOf(main); own; own = parentsOf(main)) {
    // A branch without a root on main has no beginning there.
    if (own[0] === undefined) return null;
    first = main;
    main = own[0];
  }
  return first === null ? null : { first, main };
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
    readonly unknown: readonly Pick<Merge, 'commit' | 'mergedAt' | 'base'>[];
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
    // A merge commit has files only beside what main was before it.
    const bases = suspects.flatMap(({ earlier }) =>
      earlier.flatMap(({ commit, base }) => (base ? [[commit, base] as const] : [])),
    );
    files = await changedFiles(repository, [...new Set(read)], new Map(bases));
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
  /** When the session marked itself next, at work or where it began something else. */
  readonly following?: string | undefined;
  /** Those of them that an earlier collection can have given the work to, by nothing but equal files. */
  readonly against?: readonly string[];
  readonly aim: Merge | null;
  /** The role of the work before this mark, and of the work after it. */
  readonly role: string;
  readonly next: string;
  /** The command that left the mark works on, unlike a session that names a pull request. */
  readonly runsOn: boolean;
  /** Before this time the branch of this mark cannot have existed. */
  readonly begun?: string;
}

// A session keeps the role it named until it names another one. Its work before the first name was
// in that role, unless a command of its own shows that it was writing a change by then.
function withRoles(marks: readonly PlacedMark[], aims: Awaited<ReturnType<typeof readAims>>) {
  const { aimOf, beganOn, dividedAt, doubtsOf, perhapsOwn, wentOn, onlyAlike, borrows } = aims;
  let current: string | undefined;
  /** Where the session began since its last work, and the change of that commit. */
  let began: { readonly mark: PlacedMark; readonly aim: Aim }[] = [];
  /** Whether it had a borrowed start before. Every change it reaches from then on says so. */
  let borrowed = false;
  const sorted = marks.toSorted((a, b) => (before(a.at, b.at) ? -1 : 1));
  return sorted.map((mark) => {
    const role = current ?? mark.role ?? UNNAMED;
    current = mark.role ?? role;
    const runsOn = mark.pullRequest == null;
    const own = aimOf(mark);
    borrowed ||= borrows(mark);
    const only = own !== 'past' && beganOn(mark, sorted);
    const aim = only === true || (only === 'perhaps' && own === null) ? 'past' : own;
    const doubts = new Set(doubtsOf(mark, aim));
    if (aim === 'past') {
      if (own !== 'past' && !dividedAt(mark)) began.push({ mark, aim: own });
    } else {
      const other = began.some((from) => from.aim !== aim && perhapsOwn(from.mark, mark.head));
      if (aim && (borrowed || other)) doubts.add(aim.delivery);
      if (aim === null && doubts.size === 0) wentOn(mark).forEach((name) => doubts.add(name));
      began = [];
    }
    const against = aim === null ? onlyAlike(mark).filter((name) => doubts.has(name)) : [];
    return { mark, at: mark.at, aim, doubts: [...doubts], against, role, next: current, runsOn };
  });
}
// Not `implementer`: that one is always the session's own word.
const UNNAMED = 'author';

/** The marked sessions by the name the journal stores. */
export async function readMarkedSessions(
  repository: string,
  input: MarkInput,
): Promise<ReadonlyMap<string, MarkedSession>> {
  const sessions = new Map<string, MarkedSession>();
  if (input.marks.length === 0) return sessions;
  const aims = await readAims(repository, input);
  const { branchOf, folderOf } = aims;
  const branches = new Map<string, Branch>();
  const branchKey = (name: string, index: number) => `${name}\0${index}`;
  for (const [id, own] of Map.groupBy(input.marks, (mark) => mark.session)) {
    const all = withRoles(own, aims);
    const marks = all.flatMap(({ aim, ...item }, index): TimedMark[] =>
      aim === 'past' ? [] : [{ ...item, aim, following: all[index + 1]?.at }],
    );
    if (marks.length === 0) continue;
    const name = pseudonym('session', id);
    for (const [index, { mark, aim, runsOn }] of marks.entries()) {
      if (index > 0 && !marks[index - 1]!.mark.elsewhere) continue;
      // Who names a pull request steers it, and that work begins before the branch.
      const branch = aim && runsOn ? branchOf(mark.head, aim) : null;
      if (branch) branches.set(branchKey(name, index), branch);
    }
    const firstMark = marks[0]!.mark;
    const place = own.some((item) => before(item.at, firstMark.at)) ? null : folderOf(firstMark);
    sessions.set(name, { id, marks, ...(place ? { place } : {}) });
  }
  const started = await branchStarts(repository, branches, input.merges);
  for (const [name, session] of sessions) {
    let changed = false;
    const marks = session.marks.map((item, index) => {
      const begun = started.get(branchKey(name, index));
      if (begun === undefined) return item;
      changed = true;
      return { ...item, begun };
    });
    const first = marks[0]?.begun;
    if (changed) sessions.set(name, { ...session, marks, ...(first ? { begun: first } : {}) });
  }
  return sessions;
}

/** Before which time each of the branches cannot have existed. */
export async function branchStarts(
  repository: string,
  branches: ReadonlyMap<string, Branch>,
  merges: MarkInput['merges'],
): Promise<ReadonlyMap<string, string>> {
  const times = await commitTimes(repository, [
    ...new Set([...branches.values()].flatMap(({ first, main }) => [first, main])),
  ]);
  const starts = new Map<string, string>();
  for (const [name, { first, main }] of branches) {
    const { written } = times.get(first)!;
    const { placed } = times.get(main)!;
    // After a rebase main is younger than the work. Then its last landing before that work counts.
    const begun = before(written, placed)
      ? merges
          .map((merge) => merge.mergedAt)
          .filter((mergedAt) => !before(written, mergedAt))
          .reduce<string | undefined>((a, b) => (a === undefined ? b : later(a, b)), undefined)
      : placed;
    if (begun !== undefined) starts.set(name, begun);
  }
  return starts;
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

/** When each session was first at work, by the name the journal stores. */
export function sessionStarts(events: readonly ObserverEvent[]): ReadonlyMap<string, string> {
  const starts = new Map<string, string>();
  for (const event of events) {
    const { session } = event.context;
    const works =
      event.kind === 'usage' || (event.kind === 'time_span' && event.payload.phase === 'turn');
    if (!works || session === undefined || event.occurredAt === null) continue;
    const start = starts.get(session);
    if (start === undefined || before(event.occurredAt, start))
      starts.set(session, event.occurredAt);
  }
  return starts;
}

/** One half-open interval `[start, end)` on a multi-project session's timeline (`start: null` = beginning). */
export interface SharedInterval {
  readonly start: string | null;
  readonly end: string;
}

/** Proven own and proven foreign intervals of a session marked in another project. */
export interface SharedSessionScope {
  readonly own: readonly SharedInterval[];
  readonly foreign: readonly SharedInterval[];
  /** Intervals before a branch start where non-own work raises a missing-source doubt on that delivery. */
  readonly preBegunGaps: readonly SharedInterval[];
  /** True when the session's first mark is an own delivery that could extend earlier in a local worktree. */
  readonly firstOwnBeforeBegun?: { readonly end: string } | undefined;
}

const inInterval = (at: string, interval: SharedInterval) =>
  (interval.start === null || !before(at, interval.start)) && before(at, interval.end);

/** Classifies a timestamp of a multi-project session against its proven own and foreign intervals. */
export function classifySharedTime(
  at: string | null,
  scope: SharedSessionScope,
): 'own' | 'foreign' | 'undecidable' {
  if (at === null) return 'undecidable';
  if (scope.own.some((interval) => inInterval(at, interval))) return 'own';
  if (scope.foreign.some((interval) => inInterval(at, interval))) return 'foreign';
  return 'undecidable';
}

/**
 * Proven own and proven foreign intervals for every session that has at least one `elsewhere: true`
 * mark. Single-project sessions are omitted so their existing behavior stays unchanged.
 */
export function sharedSessionScopes(
  sessions: ReadonlyMap<string, MarkedSession>,
): ReadonlyMap<string, SharedSessionScope> {
  const scopes = new Map<string, SharedSessionScope>();
  for (const [name, session] of sessions) {
    if (!session.marks.some((item) => item.mark.elsewhere)) continue;
    const own: SharedInterval[] = [];
    const foreign: SharedInterval[] = [];
    const preBegunGaps: SharedInterval[] = [];
    let from: string | null = null;
    const advance = (to: string) => {
      from = from === null ? to : later(from, to);
    };
    const first = session.marks[0];
    const firstOwnBeforeBegun =
      first && !first.mark.elsewhere && first.aim && session.begun !== undefined
        ? { end: session.begun }
        : undefined;
    for (const [index, item] of session.marks.entries()) {
      const { mark, at, aim, begun: markBegun, runsOn, following } = item;
      if (mark.elsewhere) {
        if (from === null || before(from, at)) foreign.push({ start: from, end: at });
        advance(at);
        continue;
      }
      const clamp = index === 0 ? session.begun : markBegun;
      if (clamp !== undefined) {
        const early: string = from === null ? clamp : later(from, clamp);
        if (aim && (from === null || before(from, early)))
          preBegunGaps.push({ start: from, end: early });
        from = early;
      }
      if (aim) {
        if (from === null || before(from, at)) own.push({ start: from, end: at });
        advance(at);
        if (runsOn && (following === undefined || !before(following, aim.mergedAt))) {
          if (from === null || before(from, aim.mergedAt))
            own.push({ start: from, end: aim.mergedAt });
          advance(aim.mergedAt);
        }
      } else {
        advance(at);
      }
    }
    scopes.set(name, {
      own,
      foreign,
      preBegunGaps,
      ...(firstOwnBeforeBegun ? { firstOwnBeforeBegun } : {}),
    });
  }
  return scopes;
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
    /** Timestamps of shared-session usages kept out of the journal, for pre-branch doubt checks. */
    readonly excludedUsages?: ReadonlyMap<string, readonly string[]>;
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
  const starts = new Map(sessionStarts(input.events));
  const usages = new Map<string, string[]>();
  const landings = new Map<string, string[]>();
  /** The changes with a doubt from an earlier collection, and the ends of the work that one placed. */
  const doubted = new Set<string>();
  const stored = new Set<string>();
  const placed = new Map<string, Set<string>>();
  for (const event of input.events) {
    const { session, delivery } = event.context;
    if (event.source.adapter === WINDOW_SOURCE && delivery !== undefined) {
      if (event.kind === 'gap') {
        doubted.add(delivery);
        stored.add(event.eventId);
      } else if (event.kind === 'time_span' && event.payload.edge === 'end') {
        const key = `${session} ${event.occurredAt}`;
        placed.set(key, (placed.get(key) ?? new Set()).add(delivery));
      }
    }
    if (session === undefined || event.occurredAt === null || !sessions.has(session)) continue;
    if (event.kind === 'usage') {
      const own = usages.get(session) ?? [];
      own.push(event.occurredAt);
      usages.set(session, own);
    }
    const landing = delivery === undefined ? undefined : landed.get(delivery);
    if (event.source.adapter === WINDOW_SOURCE && landing !== undefined)
      landings.set(session, [...(landings.get(session) ?? []), landing]);
  }
  if (input.excludedUsages) {
    for (const [name, times] of input.excludedUsages) {
      if (!starts.has(name) || !sessions.has(name)) continue;
      let start = starts.get(name)!;
      const own = usages.get(name) ?? [];
      for (const at of times) {
        if (before(at, start)) start = at;
        own.push(at);
      }
      starts.set(name, start);
      usages.set(name, own);
    }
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
    // What came before the branch could exist was for something else, and nobody can say for what. Reading
    // for this change can be among it, so the change says that a part may be missing.
    const early = begun && !onlyOneChange(session, from, visits.get(name) ?? []) ? begun : from;
    const read = (usages.get(name) ?? []).some((at) => !before(at, from) && before(at, early));
    const unread = read && marks[0]!.aim ? [marks[0]!.aim.delivery] : [];
    from = later(from, early);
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
    for (const [
      index,
      { mark, at, aim, begun: markBegun, doubts: own, role, next, runsOn, following, against },
    ] of marks.entries()) {
      let clampedUnread: readonly string[] = [];
      if (index > 0 && markBegun !== undefined) {
        const early = later(from, markBegun);
        const read = (usages.get(name) ?? []).some(
          (when) => !before(when, from) && before(when, early),
        );
        if (read && aim) clampedUnread = [aim.delivery];
        from = early;
      }
      // An earlier collection gave this work to another change, and the journal keeps that. Now it counts for
      // neither, so both say that it may be missing.
      const earlier = placed.get(`${name} ${at}`) ?? new Set<string>();
      const other = aim ? [...earlier].filter((delivery) => delivery !== aim.delivery) : [];
      const both = aim && other.length > 0 ? [aim.delivery, ...other] : [];
      const open = [...new Set([...own, ...(index === 0 ? unread : clampedUnread), ...both])];
      const idOf = (...delivery: readonly string[]) =>
        sha256([WINDOW_SOURCE, name, mark.head, at, 'doubt', ...delivery].join('\n'));
      const since = from;
      const worked = usages.get(name)?.some((when) => !before(when, since) && !before(at, when));
      // What another change has got by then is missing nowhere. A change that has it can still turn out uncertain.
      const raised = !worked
        ? []
        : open.filter(
            (delivery) =>
              earlier.size === 0 ||
              both.includes(delivery) ||
              against?.includes(delivery) ||
              delivery === aim?.delivery,
          );
      for (const delivery of raised)
        doubts.push({
          ...{ schemaVersion: 1, kind: 'gap', eventId: idOf(delivery), occurredAt: null },
          ...{ observedAt: input.observedAt, stream: input.stream },
          source: { adapter: WINDOW_SOURCE, adapterVersion: 1, formatVersion: '1' },
          context: { delivery },
          payload: { dimension: 'attribution', reason: 'missing_source', records: 1 },
        });
      // What an earlier collection doubted counts until this one sees it otherwise, and it cannot while a push
      // by hand hides the landing. The first form of these ids named no change.
      const unnamed = idOf();
      const again = [
        unnamed,
        ...[...doubted]
          .filter((item) => !open.includes(item) && landed.has(item))
          .map((item) => idOf(item)),
      ];
      for (const id of again) if (stored.has(id)) settled.add(id);
      if (aim) window(aim.delivery, role, at);
      from = later(from, at);
      // The command that lands a change runs on after its mark, and so does the session.
      if (aim && runsOn && (following === undefined || !before(following, aim.mergedAt))) {
        // An earlier collection closed this stretch at the gate. Keep that end and
        // place only the remaining work in a new stretch up to the confirmed landing.
        const { decisionAt } = aim;
        if (
          decisionAt &&
          before(decisionAt, aim.mergedAt) &&
          placed.get(`${name} ${decisionAt}`)?.has(aim.delivery)
        )
          window(aim.delivery, next, decisionAt);
        window(aim.delivery, next, aim.mergedAt);
      }
    }
  }
  return { lines, since, doubts, settled };
}
