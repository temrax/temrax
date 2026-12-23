// Which branch a landing came from when no stored decision says it: somebody clicked "Squash and merge".
// When the main line had moved before, the landed commit has another tree than the branch, so what it
// changed is compared. Only marked commits that lead nowhere yet are looked at, with the branches that
// hold them. A head binds only by proof:
//   1. the head of the pull request itself, fetched as `refs/pull/<n>/head` or named by GitHub;
//   2. the same change: squashing the head onto the main line of then gives what landed, file by file.
//      Where both sides changed a file, Git merges it and prints the result. Git writes nothing.
// Two branches for one landing and two landings for one branch stay open.
import type { DeliveryMerge } from './deliveries.ts';
import {
  branchesHolding,
  branchGraph,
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
  readonly tree: string;
  readonly parents: readonly string[];
}

type Graph = Awaited<ReturnType<typeof readGraph>>;

/** How often one collection asks Git about a single file or pair. What is left then stays open. */
const SINGLE_QUESTIONS = 500;

/**
 * The commits of branches that went into a landing which no record names, by its delivery. The tree of
 * a landing that equals the one of a marked commit is no question here: that is known already.
 */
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
  const { main, marked, named } = input;
  const nothing = new Map<string, string>();
  const known = await knownCommits(repository, [...marked.keys()]);
  if (known.size === 0) return nothing;
  const near = await readGraph(repository, [...known], main);
  const worked = [...near.commits.values()].filter(({ id }) => known.has(id));
  const trees = new Set(worked.map(({ tree }) => tree));
  const landed = new Set(input.merges.map(({ tree }) => tree));
  const settled = new Set(
    worked
      .filter(({ tree }) => landed.has(tree))
      .flatMap(({ id }) => near.history(id).map((held) => held.id)),
  );
  const lost = worked.map(({ id }) => id).filter((id) => !settled.has(id));
  const open = input.merges.filter(
    ({ decision, base, tree }) => decision === undefined && base && !trees.has(tree),
  );
  if (open.length === 0 || lost.length === 0) return nothing;

  // The last commit of a branch can be one that nobody marked.
  const tips = await branchesHolding(repository, lost);
  const heads = [...new Set([...lost, ...tips.map(({ commit }) => commit)])];
  const graph = await readGraph(repository, heads, main);
  const proven = new Map<string, Set<string>>();
  const prove = (head: string, { delivery }: DeliveryMerge) =>
    proven.set(head, (proven.get(head) ?? new Set()).add(delivery));
  const byNumber = Map.groupBy(open, ({ pullRequest }) => pullRequest);
  const fetched = tips.map((tip) => ({ head: tip.commit, pullRequest: tip.pullRequest ?? 0 }));
  for (const { pullRequest, head } of [...named, ...fetched]) {
    const [merge, ...others] = byNumber.get(pullRequest) ?? [];
    if (merge && others.length === 0 && graph.commits.has(head)) prove(head, merge);
  }
  for (const [merge, matching] of await sameChanges(repository, main, graph, open)) {
    const histories = matching.map((head) => new Set(graph.history(head).map(({ id }) => id)));
    const oneBranch = histories.some((held) => matching.every((head) => held.has(head)));
    // A branch that was rebased stands there twice. One session that marked both copies shows that.
    const workers = histories.map((held) => [...held].flatMap((id) => [...(marked.get(id) ?? [])]));
    const oneSession = new Set(workers.flat()).size === 1 && workers.every((own) => own.length > 0);
    if (oneBranch || oneSession) for (const head of matching) prove(head, merge);
  }
  // As for every landed head: what it holds went into the same change, unless it landed on its own.
  const bound = new Map<string, Set<string>>();
  for (const [head, deliveries] of proven)
    for (const { id } of graph.history(head)) {
      if (id !== head && proven.has(id)) continue;
      bound.set(id, new Set([...(bound.get(id) ?? []), ...deliveries]));
    }
  return new Map(
    [...bound].flatMap(([commit, deliveries]) =>
      deliveries.size === 1 ? [[commit, [...deliveries][0]!] as const] : [],
    ),
  );
}

/** The commits off the main line, newest first, with their history. */
async function readGraph(repository: string, tips: readonly string[], main: string) {
  const commits = new Map<string, BranchCommit>();
  for (const line of (await branchGraph(repository, tips, main)).split('\n')) {
    const [id, parents, at, tree] = line.split('\0');
    if (!id || !at || !tree) continue;
    commits.set(id, { id, tree, at: Date.parse(at), parents: parents!.split(' ').filter(Boolean) });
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
  return { commits, history };
}

/** The commit of the main line that each commit off it was built on last. */
async function readForks(repository: string, main: string, { commits }: Graph) {
  // Every parent that is missing here is on the main line, unless the list was cut.
  const cut = new Set<string>();
  if (commits.size >= GRAPH_COMMITS)
    for (const parent of new Set([...commits.values()].flatMap(({ parents }) => parents)))
      if (!commits.has(parent) && (await isAncestor(repository, parent, main)) !== true)
        cut.add(parent);
  const places = new Map<string, ReadonlySet<string>>();
  // Git lists a commit before its parents.
  for (const { id, parents } of [...commits.values()].toReversed())
    places.set(id, new Set(parents.flatMap((parent) => [...(places.get(parent) ?? [parent])])));
  // A branch that merged the main line has several places. The last one counts.
  const several = [...places.values()].some(({ size }) => size > 1);
  const line = several ? (await firstParentLog(repository, main)).split('\n') : [];
  const order = new Map(line.map((entry, index) => [entry.split('\0')[0]!, index]));
  const forks = new Map<string, string>();
  for (const [id, all] of places) {
    const [place, ...others] = all;
    if (place === undefined || [...all].some((parent) => cut.has(parent))) continue;
    const ordered = others.length === 0 || [...all].every((parent) => order.has(parent));
    const last = others.reduce((a, b) => (order.get(a)! > order.get(b)! ? a : b), place);
    const fork = ordered ? last : await mergeBase(repository, id, main);
    if (fork !== null) forks.set(id, fork);
  }
  return forks;
}

/** The heads whose squash onto the main line of then gives exactly one landing, by that landing. */
async function sameChanges(
  repository: string,
  main: string,
  graph: Graph,
  open: readonly DeliveryMerge[],
) {
  const forks = await readForks(repository, main, graph);
  const heads = [...forks].map(([id, fork]) => ({ id, fork, at: graph.commits.get(id)!.at }));
  const first = Math.min(...heads.map(({ at }) => at));
  const merges = open.filter(({ mergedAt }) => Date.parse(mergedAt) >= first);
  const changes = await changesBetween(repository, [
    ...merges.map(({ commit, base }) => [commit, base!] as const),
    ...heads.map(({ id, fork }) => [id, fork] as const),
  ]);
  // A landing without a content of its own proves nothing.
  const landings = merges
    .map((merge, index) => ({ merge, changed: changes[index]! }))
    .filter(({ changed }) => changed.some(({ from, to }) => from !== to));
  const byFirstFile = Map.groupBy(landings, ({ changed }) => changed[0]!.path);
  const { gives } = squashing(repository);
  const found = new Map<DeliveryMerge, string[]>();
  for (const [index, { id, fork, at }] of heads.entries()) {
    const branch = new Map(changes[merges.length + index]!.map((change) => [change.path, change]));
    const matching = [];
    for (const landing of [...branch.keys()].flatMap((path) => byFirstFile.get(path) ?? [])) {
      const { mergedAt, base } = landing.merge;
      if (Date.parse(mergedAt) < at) continue;
      if (await gives(branch, landing.changed, { fork, base: base! })) matching.push(landing.merge);
    }
    const [merge, ...others] = matching;
    if (merge && others.length === 0) found.set(merge, [...(found.get(merge) ?? []), id]);
  }
  return found;
}

const isNone = (content: string) => /^0+$/u.test(content);

/** Whether the change of a branch, squashed onto a commit of the main line, gives what landed there. */
function squashing(repository: string) {
  let left = SINGLE_QUESTIONS;
  // The commits of a branch often hold the same content of a file, and many branches one fork.
  const answers = new Map<string, unknown>();
  const once = async <T>(key: string, ask: () => Promise<T>): Promise<T | undefined> => {
    if (!answers.has(key) && left > 0) {
      left -= 1;
      answers.set(key, await ask());
    }
    return answers.get(key) as T | undefined;
  };
  const merged = (ours: string, base: string, theirs: string) =>
    once(`${ours} ${base} ${theirs}`, () => mergedFile(repository, { ours, base, theirs }));
  /** What the main line did to its files between two of its commits. */
  const moved = (from: string, to: string) =>
    once(`${from}..${to}`, async () => {
      const [changes] = await changesBetween(repository, [[to, from]]);
      return new Map(changes!.map((change) => [change.path, change]));
    });
  const gives = async (
    branch: ReadonlyMap<string, FileChange>,
    landed: readonly FileChange[],
    { fork, base }: { readonly fork: string; readonly base: string },
  ) => {
    // Names first: nothing is asked for a landing with a file that the branch did not touch.
    if (landed.some(({ path, modes }) => branch.get(path)?.modes !== modes)) return false;
    // What the branch changed and the landing did not has to stand on the main line already.
    if (landed.length < branch.size) {
      const main = await moved(fork, base);
      const missing = new Set(branch.keys()).difference(new Set(landed.map(({ path }) => path)));
      for (const path of missing) {
        const there = main?.get(path);
        const own = branch.get(path)!;
        if (there?.to !== own.to || there.modes.slice(7) !== own.modes.slice(7)) return false;
      }
    }
    for (const { path, from, to } of landed) {
      const own = branch.get(path)!;
      if (own.from === from && own.to === to) continue;
      if ([own.from, own.to, from, to].some(isNone)) return false;
      if ((await merged(from, own.from, own.to)) !== to) return false;
    }
    return true;
  };
  return { gives };
}
