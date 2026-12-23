// Which branch a landing came from when no stored decision says it: somebody clicked "Squash and merge".
// When the main line had moved before, the landed commit has another tree than the branch, so what it
// changed is compared. A head binds only by proof:
//   1. the head of the pull request itself, fetched as `refs/pull/<n>/head` or named by GitHub;
//   2. the same change: the landing took the same files from the same content to the same content. Where
//      the main line had changed one of them too, Git merges that file, and the result is what landed.
// Two branches for one landing, two landings for one branch and a commit in two pull requests stay open.
import type { DeliveryMerge } from './deliveries.ts';
import {
  branchGraph,
  branchTips,
  changesBetween,
  firstParentLog,
  GRAPH_COMMITS,
  GitReadFailure,
  isAncestor,
  knownCommits,
  mergeBase,
  mergedFile,
  type FileChange,
} from './local-git.ts';

export interface LandedHeadsInput {
  readonly merges: readonly DeliveryMerge[];
  readonly main: string;
  /** The commits that sessions left a mark on, with the sessions. */
  readonly marked: ReadonlyMap<string, ReadonlySet<string>>;
  /** The head of a pull request as GitHub named it in this collection. */
  readonly named: readonly { readonly pullRequest: number; readonly head: string }[];
}

interface BranchCommit {
  readonly id: string;
  readonly at: number;
  readonly parents: readonly string[];
}

/** Files merged in one collection. A project with more of them at once leaves the rest open. */
const MERGED_FILES = 500;

/** The commits off the main line that went into a landing, with its delivery. */
export async function readLandedHeads(
  repository: string,
  input: LandedHeadsInput,
): Promise<ReadonlyMap<string, string>> {
  try {
    return await landedHeads(repository, input);
  } catch (error) {
    // Without this answer a head stays open, as before.
    if (error instanceof GitReadFailure) return new Map();
    throw error;
  }
}

async function landedHeads(repository: string, input: LandedHeadsInput) {
  const { main, marked } = input;
  const open = input.merges.filter(({ decision, base }) => decision === undefined && base);
  if (open.length === 0) return new Map<string, string>();
  const heads = [...marked.keys(), ...input.named.map(({ head }) => head)];
  const known = await knownCommits(repository, [...new Set(heads)]);
  const tips = await branchTips(repository, main);
  const graph = await readGraph(
    repository,
    [...new Set([...known, ...tips.map(({ commit }) => commit)])],
    main,
  );
  const exact = [
    ...input.named,
    ...tips.map(({ commit, pullRequest }) => ({ head: commit, pullRequest })),
  ];
  const bound = new Map<string, Set<string>>();
  const bind = (head: string, delivery: string) => {
    for (const { id } of graph.history(head))
      bound.set(id, (bound.get(id) ?? new Set()).add(delivery));
  };
  const byNumber = Map.groupBy(open, ({ pullRequest }) => pullRequest);
  for (const { pullRequest, head } of exact) {
    const [merge, ...others] = byNumber.get(pullRequest ?? 0) ?? [];
    if (merge && others.length === 0) bind(head, merge.delivery);
  }
  for (const [merge, matching] of await sameChanges(repository, graph, open)) {
    const last = matching.find((head) => {
      const held = new Set(graph.history(head).map(({ id }) => id));
      return matching.every((other) => held.has(other));
    });
    // A branch that was rebased stands there twice. One session that marked both copies shows that.
    const workers = matching.map((head) =>
      graph.history(head).flatMap(({ id }) => [...(marked.get(id) ?? [])]),
    );
    const oneSession = new Set(workers.flat()).size === 1 && workers.every((own) => own.length > 0);
    if (last !== undefined || oneSession) for (const head of matching) bind(head, merge.delivery);
  }
  return new Map(
    [...bound].flatMap(([commit, deliveries]) =>
      deliveries.size === 1 ? [[commit, [...deliveries][0]!] as const] : [],
    ),
  );
}

/** The commits off the main line, with their history and the place where each one left it. */
async function readGraph(repository: string, tips: readonly string[], main: string) {
  const commits = new Map<string, BranchCommit>();
  if (tips.length > 0)
    for (const line of (await branchGraph(repository, tips, main)).split('\n')) {
      const [id, parents, at] = line.split('\0');
      if (id && at)
        commits.set(id, {
          id,
          at: Date.parse(at),
          parents: (parents ?? '').split(' ').filter(Boolean),
        });
    }
  // Every parent that is missing here is on the main line, unless the list was cut.
  const cut = new Set<string>();
  if (commits.size >= GRAPH_COMMITS)
    for (const parent of new Set([...commits.values()].flatMap(({ parents }) => parents)))
      if (!commits.has(parent) && (await isAncestor(repository, parent, main)) !== true)
        cut.add(parent);
  const left = new Map<string, ReadonlySet<string>>();
  // Git lists a commit before its parents.
  for (const { id, parents } of [...commits.values()].toReversed())
    left.set(id, new Set(parents.flatMap((parent) => [...(left.get(parent) ?? [parent])])));
  // A branch that merged the main line has several places. The last one counts.
  const several = [...left.values()].some(({ size }) => size > 1);
  const line = several ? (await firstParentLog(repository, main)).split('\n') : [];
  const order = new Map(line.map((entry, index) => [entry.split('\0')[0]!, index]));
  const forks = new Map<string, string>();
  for (const [id, places] of left) {
    const [place, ...others] = places;
    if (place === undefined || [...places].some((parent) => cut.has(parent))) continue;
    const ordered = [...places].every((parent) => order.has(parent));
    const last = others.reduce((a, b) => (order.get(a)! > order.get(b)! ? a : b), place);
    const fork = others.length === 0 || ordered ? last : await mergeBase(repository, id, main);
    if (fork !== null) forks.set(id, fork);
  }
  const history = (head: string): BranchCommit[] => {
    const held = new Set<string>();
    const next = [head];
    for (let id = next.pop(); id !== undefined; id = next.pop()) {
      if (held.has(id) || !commits.has(id)) continue;
      held.add(id);
      next.push(...commits.get(id)!.parents);
    }
    return [...held].map((id) => commits.get(id)!);
  };
  return { commits, forks, history };
}

const names = (changes: readonly FileChange[]) => changes.map(({ path }) => path).join('\0');
const text = (changes: readonly FileChange[]) =>
  changes.map(({ path, modes, from, to }) => [path, modes, from, to].join('\0')).join('\0');

/** The heads whose whole change is the change of one landing, by that landing. */
async function sameChanges(
  repository: string,
  graph: Awaited<ReturnType<typeof readGraph>>,
  open: readonly DeliveryMerge[],
) {
  const heads = [...graph.forks].map(([id, fork]) => ({ id, fork, at: graph.commits.get(id)!.at }));
  const first = Math.min(...heads.map(({ at }) => at));
  const merges = open.filter(({ mergedAt }) => Date.parse(mergedAt) >= first);
  const changes = await changesBetween(repository, [
    ...merges.map(({ commit, base }) => [commit, base!] as const),
    ...heads.map(({ id, fork }) => [id, fork] as const),
  ]);
  const landed = merges
    .map((merge, index) => ({ merge, changed: changes[index]! }))
    .filter(({ changed }) => changed.length > 0);
  const byText = Map.groupBy(landed, ({ changed }) => text(changed));
  const byNames = Map.groupBy(landed, ({ changed }) => names(changed));
  let left = MERGED_FILES;
  // The commits of a branch often hold the same content of a file.
  const contents = new Map<string, string | null>();
  const contentOf = async (ours: string, base: string, theirs: string) => {
    const key = `${ours} ${base} ${theirs}`;
    if (!contents.has(key) && left > 0) {
      left -= 1;
      contents.set(key, await mergedFile(repository, { ours, base, theirs }));
    }
    return contents.get(key) ?? null;
  };
  const merged = async (landing: readonly FileChange[], branch: readonly FileChange[]) => {
    for (const [index, mine] of branch.entries()) {
      const theirs = landing[index]!;
      if (mine.modes !== theirs.modes) return false;
      if (mine.from === theirs.from && mine.to === theirs.to) continue;
      if (/^0+$/u.test(mine.from + theirs.from) || /^0+$/u.test(mine.to)) return false;
      if ((await contentOf(theirs.from, mine.from, mine.to)) !== theirs.to) return false;
    }
    return true;
  };
  const found = new Map<DeliveryMerge, string[]>();
  for (const [index, { id, at }] of heads.entries()) {
    const branch = changes[merges.length + index]!;
    if (branch.length === 0) continue;
    const after = (list: typeof landed = []) =>
      list.filter(({ merge }) => Date.parse(merge.mergedAt) >= at);
    let matching = after(byText.get(text(branch)));
    if (matching.length === 0)
      for (const landing of after(byNames.get(names(branch))))
        if (await merged(landing.changed, branch)) matching = [...matching, landing];
    if (matching.length !== 1) continue;
    const { merge } = matching[0]!;
    found.set(merge, [...(found.get(merge) ?? []), id]);
  }
  return found;
}
