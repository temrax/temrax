// Which branch a landing came from when no stored decision says it: somebody clicked "Squash and merge".
// When the main line had moved before, the landed commit has another tree than the branch, so what it
// changed is compared. Only marked commits that lead nowhere yet are looked at, with the branches that
// hold them. A head binds only by proof:
//   1. the head of the pull request itself, fetched as `refs/pull/<n>/head` or named by GitHub;
//   2. the same change by the same author: squashing the head onto the main line of then gives what
//      landed, file by file. Where both sides changed a file, Git merges it and prints the result.
// Everything that contradicts, or that could not be looked at, leaves its commits open. Git writes nothing.
import type { DeliveryMerge } from './deliveries.ts';
import {
  branchesHolding,
  branchGraph,
  changesBetween,
  commitAuthors,
  firstParentLog,
  GRAPH_COMMITS,
  GitReadFailure,
  HOLDING_BRANCHES,
  knownCommits,
  mergedFile,
  type FileChange,
} from './local-git.ts';

export interface PullHead {
  readonly pullRequest: number;
  readonly head: string;
}

export interface LandedHeadsInput {
  /** The landings whose head no record names. */
  readonly merges: readonly DeliveryMerge[];
  readonly main: string;
  /** The commits that sessions left a mark on, with the sessions. */
  readonly marked: ReadonlyMap<string, ReadonlySet<string>>;
  /** The head of a pull request as GitHub named it in this collection. */
  readonly named: readonly PullHead[];
  /** What records say about heads. They count alone, for their pull requests and their commits. */
  readonly recorded: readonly PullHead[];
}

interface BranchCommit {
  readonly id: string;
  readonly at: number;
  readonly tree: string;
  readonly author: string;
  readonly parents: readonly string[];
}

type Graph = Awaited<ReturnType<typeof readGraph>>;
type Changes = ReadonlyMap<string, FileChange>;

interface Landing {
  readonly merge: DeliveryMerge;
  readonly at: number;
  readonly changed: Changes;
}

interface Head {
  readonly commit: BranchCommit;
  readonly fork: string;
  readonly changed: Changes;
}

/** How often one collection asks Git about a single file or pair. */
const SINGLE_QUESTIONS = 200;
/** Up to this many commits each one is compared, and above only marked ones and the ends of branches. */
const EVERY_COMMIT = 200;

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
  const { main, marked, merges } = input;
  const nothing = new Map<string, string>();
  const decided = new Set(input.recorded.map(({ pullRequest }) => pullRequest));
  const known = await knownCommits(repository, [
    ...new Set([...marked.keys(), ...input.recorded.map(({ head }) => head)]),
  ]);
  const works = [...known].filter((id) => marked.has(id));
  if (works.length === 0) return nothing;
  const near = await readGraph(repository, works, main);
  const worked = works.flatMap((id) => near.commits.get(id) ?? []);
  const byTree = Map.groupBy(worked, ({ tree }) => tree);
  const equal = merges.filter(({ tree }) => byTree.has(tree));
  const settled = new Set(
    equal.flatMap(({ tree }) => byTree.get(tree)!.flatMap(({ id }) => [...near.history(id)])),
  );
  const lost = worked.map(({ id }) => id).filter((id) => !settled.has(id));
  const open = merges.filter(
    ({ decision, base, tree, pullRequest }) =>
      decision === undefined && base && !byTree.has(tree) && !decided.has(pullRequest),
  );
  if (open.length === 0 || lost.length === 0) return nothing;

  // The last commit of a branch can be one that nobody marked.
  const tips = await branchesHolding(repository, lost);
  const records = input.recorded.map(({ head }) => head).filter((head) => known.has(head));
  const ends = [...new Set([...lost, ...tips.map(({ commit }) => commit)])];
  const graph = await readGraph(repository, [...new Set([...ends, ...records])], main);
  // Commits that must not go with another head: they have, or could have, a landing of their own.
  const kept = new Set(records.flatMap((head) => [...graph.history(head)]));
  const heads = graph.commits.size > EVERY_COMMIT ? ends : [...graph.commits.keys()];
  const { landings, compared } = await readChanges(repository, main, graph, open, heads);

  const pulls: PullHead[] = [...input.named];
  for (const { pullRequest, commit } of tips)
    if (pullRequest !== null) pulls.push({ pullRequest, head: commit });
  const proven = new Map<Head, Landing>();
  const byNumber = Map.groupBy(landings, ({ merge }) => merge.pullRequest);
  const found = new Set<Landing>();
  for (const { pullRequest, head } of pulls) {
    const own = compared.get(head);
    const [landing, ...others] = byNumber.get(pullRequest) ?? [];
    kept.add(head);
    // A number can come from another project whose history was imported.
    if (!own || !landing || others.length > 0 || !(own.commit.at <= landing.at)) continue;
    proven.set(own, landing);
    found.add(landing);
  }
  const whole = tips.length < HOLDING_BRANCHES && graph.commits.size < GRAPH_COMMITS;
  if (whole) {
    const same = await sameChanges(repository, {
      landings: landings.filter((landing) => !found.has(landing)),
      heads: [...compared.values()].filter(({ commit }) => !kept.has(commit.id)),
    });
    const mayBe = await readWriters(repository, [...same.found.keys()], equal, byTree);
    for (const head of same.contested) kept.add(head.commit.id);
    for (const [landing, matching] of same.found) {
      const accepted =
        areOneBranch(matching, graph, marked) &&
        matching.every(({ commit }) => mayBe(landing, commit.author));
      for (const head of matching)
        if (accepted) proven.set(head, landing);
        else kept.add(head.commit.id);
    }
  }
  for (const { commit } of proven.keys()) kept.add(commit.id);
  return bindCommits(repository, graph, compared, proven, kept);
}

/** Whether the heads are one branch: one of them holds the others, or one session made the copies. */
function areOneBranch(
  heads: readonly Head[],
  graph: Graph,
  marked: ReadonlyMap<string, ReadonlySet<string>>,
) {
  const histories = heads.map(({ commit }) => graph.history(commit.id));
  if (histories.some((held) => heads.every(({ commit }) => held.has(commit.id)))) return true;
  // As after a rebase. A commit below two copies says nothing about who made them.
  const workers = histories.map((held, index) =>
    [...held]
      .filter((id) => !histories.some((other, at) => at !== index && other.has(id)))
      .flatMap((id) => [...(marked.get(id) ?? [])]),
  );
  return new Set(workers.flat()).size === 1 && workers.every((own) => own.length > 0);
}

/** As for every landed head: what it holds went into the same change, unless it has a landing of its own. */
async function bindCommits(
  repository: string,
  graph: Graph,
  compared: ReadonlyMap<string, Head>,
  proven: ReadonlyMap<Head, Landing>,
  kept: ReadonlySet<string>,
) {
  const bound = new Map<string, Set<string>>();
  const bind = (id: string, { merge }: Landing) =>
    bound.set(id, (bound.get(id) ?? new Set()).add(merge.delivery));
  const asked: { id: string; parent: string; landing: Landing }[] = [];
  for (const [{ commit, fork, changed }, landing] of proven) {
    bind(commit.id, landing);
    const allLanded = [...changed.keys()].every((path) => landing.changed.has(path));
    for (const id of graph.history(commit.id)) {
      if (kept.has(id)) continue;
      const { parents } = graph.commits.get(id)!;
      if (allLanded && graph.forks.get(id) === fork) bind(id, landing);
      else if (parents.length === 1) asked.push({ id, parent: parents[0]!, landing });
    }
  }
  // Below a merge of the main line, or beside files that stood there before, older work can lie that
  // landed on its own. Such a commit counts when the landing brought every file it changed.
  const own = await changesBetween(
    repository,
    asked.map(({ id, parent }) => [id, parent] as const),
  );
  for (const [index, { id, landing }] of asked.entries()) {
    const files = own[index]!;
    if (files.length > 0 && files.every(({ path }) => landing.changed.has(path))) bind(id, landing);
  }
  return new Map(
    [...bound].flatMap(([commit, deliveries]) =>
      deliveries.size === 1 ? [[commit, [...deliveries][0]!] as const] : [],
    ),
  );
}

/** The commits off the main line, their history, and where each one was built on the main line last. */
async function readGraph(repository: string, tips: readonly string[], main: string) {
  const commits = new Map<string, BranchCommit>();
  for (const line of (await branchGraph(repository, tips, main)).split('\n')) {
    const [id, parents, at, tree, author] = line.split('\0');
    if (!id || at === undefined || !tree) continue;
    const held = parents!.split(' ').filter(Boolean);
    commits.set(id, { id, tree, at: Date.parse(at), author: author!.toLowerCase(), parents: held });
  }
  const history = (head: string): ReadonlySet<string> => {
    const held = new Set<string>();
    const next = [head];
    for (let id = next.pop(); id !== undefined; id = next.pop()) {
      if (held.has(id) || !commits.has(id)) continue;
      held.add(id);
      next.push(...commits.get(id)!.parents);
    }
    return held;
  };
  const places = new Map<string, ReadonlySet<string>>();
  // Git lists a commit before its parents. A parent that is missing here is on the main line.
  for (const { id, parents } of [...commits.values()].toReversed())
    places.set(id, new Set(parents.flatMap((parent) => [...(places.get(parent) ?? [parent])])));
  // A branch that merged the main line has several places. The last one counts.
  const several = [...places.values()].some(({ size }) => size > 1);
  const line = several ? (await firstParentLog(repository, main)).split('\n') : [];
  const order = new Map(line.map((entry, index) => [entry.split('\0')[0]!, index]));
  const forks = new Map<string, string>();
  for (const [id, all] of places) {
    const [place, ...others] = all;
    if (place === undefined) continue;
    if (others.length > 0 && ![...all].every((parent) => order.has(parent))) continue;
    forks.set(
      id,
      others.reduce((a, b) => (order.get(a)! > order.get(b)! ? a : b), place),
    );
  }
  return { commits, history, forks };
}

/** What each open landing changed, and each head since it was built on the main line last. */
async function readChanges(
  repository: string,
  main: string,
  graph: Graph,
  open: readonly DeliveryMerge[],
  heads: readonly string[],
) {
  const own = heads.flatMap((id) => {
    const fork = graph.forks.get(id);
    return fork === undefined ? [] : [{ commit: graph.commits.get(id)!, fork }];
  });
  const first = Math.min(...own.map(({ commit }) => commit.at).filter(Number.isFinite));
  const merges = open
    .map((merge) => ({ merge, at: Date.parse(merge.mergedAt) }))
    .filter(({ at }) => at >= first);
  const changes = await changesBetween(repository, [
    ...merges.map(({ merge }) => [merge.commit, merge.base!] as const),
    ...own.map(({ commit, fork }) => [commit.id, fork] as const),
  ]);
  const files = changes.map((list) => new Map(list.map((change) => [change.path, change])));
  const landings: Landing[] = merges.map((entry, index) => ({ ...entry, changed: files[index]! }));
  const compared = new Map<string, Head>(
    own.map((entry, index) => [
      entry.commit.id,
      { ...entry, changed: files[merges.length + index]! },
    ]),
  );
  return { landings, compared };
}

/** The heads whose squash gives exactly one landing, by that landing, and those that stay open. */
async function sameChanges(
  repository: string,
  { landings, heads }: { readonly landings: readonly Landing[]; readonly heads: readonly Head[] },
) {
  // A landing without a content of its own proves nothing.
  const telling = landings.filter(({ changed }) =>
    [...changed.values()].some(({ from, to }) => from !== to),
  );
  const byFirstFile = Map.groupBy(telling, ({ changed }) => [...changed.keys()][0]!);
  const gives = squashing(repository);
  const matches = new Map<Head, Landing[]>();
  const unsure = new Set<Landing>();
  const contested = new Set<Head>();
  for (const head of heads)
    for (const landing of [...head.changed.keys()].flatMap((path) => byFirstFile.get(path) ?? [])) {
      if (landing.at < head.commit.at) continue;
      const answer = await gives(head, landing);
      if (answer === false) continue;
      matches.set(head, [...(matches.get(head) ?? []), landing]);
      // No answer, or a commit without a readable time: this could be the branch, so no other one is.
      if (answer === null || Number.isNaN(head.commit.at)) unsure.add(landing);
    }
  const found = new Map<Landing, Head[]>();
  for (const [head, [landing, ...others]] of matches)
    if (others.length > 0 || unsure.has(landing!)) contested.add(head);
    else found.set(landing!, [...(found.get(landing!) ?? []), head]);
  return { found, contested };
}

const isNone = (content: string) => /^0+$/u.test(content);

/** Whether a head, squashed onto the base of a landing, gives what landed. `null`: nobody can say it. */
function squashing(repository: string) {
  let left = SINGLE_QUESTIONS;
  // The commits of a branch often hold the same content of a file, and many branches one fork.
  const answers = new Map<string, unknown>();
  const once = async <T>(key: string, ask: () => Promise<T>): Promise<T | null> => {
    if (!answers.has(key)) {
      if (left === 0) return null;
      left -= 1;
      answers.set(key, await ask());
    }
    return answers.get(key) as T;
  };
  return async ({ fork, changed }: Head, landing: Landing): Promise<boolean | null> => {
    // Names first: nothing is asked for a landing with a file that the branch did not touch.
    for (const { path, modes } of landing.changed.values())
      if (changed.get(path)?.modes !== modes) return false;
    let answer: boolean | null = true;
    // What the branch changed and the landing did not has to stand on the main line already.
    const missing = [...changed.values()].filter(({ path }) => !landing.changed.has(path));
    if (missing.length > 0) {
      const base = landing.merge.base!;
      const moved = await once(`${fork}..${base}`, async () => {
        const [changes] = await changesBetween(repository, [[base, fork]]);
        return new Map(changes!.map((change) => [change.path, change]));
      });
      if (moved === null) answer = null;
      else
        for (const { path, to, modes } of missing) {
          const there = moved.get(path);
          if (there?.to !== to || there.modes.slice(7) !== modes.slice(7)) return false;
        }
    }
    for (const { path, from, to } of landing.changed.values()) {
      const own = changed.get(path)!;
      if (own.from === from && own.to === to) continue;
      const sides = { ours: from, base: own.from, theirs: own.to };
      if ([to, ...Object.values(sides)].some(isNone)) return false;
      const merged = await once(Object.values(sides).join(' '), () =>
        mergedFile(repository, sides),
      );
      if (merged === null) answer = null;
      else if (merged !== to) return false;
    }
    return answer;
  };
}

/**
 * Whether a landing names the author of a branch: by the same address, by a line for co-authors, or as
 * another landing did whose tree shows its branch. On GitHub many use an address of its own.
 */
async function readWriters(
  repository: string,
  landings: readonly Landing[],
  equal: readonly DeliveryMerge[],
  byTree: ReadonlyMap<string, readonly BranchCommit[]>,
) {
  if (landings.length === 0) return () => false;
  const commits = [
    ...landings.map(({ merge }) => merge.commit),
    ...equal.map(({ commit }) => commit),
  ];
  const authors = await commitAuthors(repository, [...new Set(commits)]);
  const alias = new Map<string, Set<string>>();
  for (const { commit, tree } of equal) {
    const [author] = authors.get(commit) ?? [];
    if (author === undefined) continue;
    const own = alias.get(author) ?? new Set<string>();
    for (const branch of byTree.get(tree)!) own.add(branch.author);
    alias.set(author, own);
  }
  return ({ merge }: Landing, author: string) => {
    const [own, ...others] = authors.get(merge.commit) ?? [];
    if (own === undefined || author === '') return false;
    return own === author || others.includes(author) || alias.get(own)?.has(author) === true;
  };
}
