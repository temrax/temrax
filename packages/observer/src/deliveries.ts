// Deliveries as Git records them: a merge on the main line that a stored merge decision or its
// subject names, with the delivery that its pull request number or the subject's first word names.
import type { StoredDecision, StoredDirectDecision } from './decision-commits.ts';
import { deliveryTitles, hasPlanId, planTitles } from './delivery-titles.ts';
import {
  firstParentLog,
  GitReadFailure,
  hostedOrigin,
  isDescendantInGraph,
  mainLog,
  readPlan,
  refName,
} from './local-git.ts';
import { readList } from './read-list.ts';
import type { Attempt } from './refused.ts';

export interface DeliverySettings {
  /** The main line, for example `refs/remotes/origin/main`. */
  readonly main: string;
  /**
   * The pattern a delivery id, the merge subject's first word, matches whole. `null`: the project
   * sets none, and a delivery is named by its pull request number.
   */
  readonly idPattern: string | null;
}

/** What had to be green: the tests, or the tests and a review the project requires. */
export type OutcomeLevel = 'tests' | 'tests + review';

/** The gate's decision that let a merge onto the main line: a stored one, or the merge queue's. */
export interface LandingDecision {
  readonly base: string;
  readonly head: string;
  /** The main line is known to hold the head's own commits: no squash. */
  readonly headOnMain: boolean;
  /** The digest of the test result the gate counted. `null`: the queue's record names none here. */
  readonly verify: string | null;
  /** `null`: the queue's record does not say here whether a review counted. */
  readonly level: OutcomeLevel | null;
}

export interface DeliveryMerge {
  readonly delivery: string;
  /** The merge commit on the main line. */
  readonly commit: string;
  /** The first parent when Git knows it. */
  readonly base?: string | null;
  readonly tree: string;
  /**
   * The merge commit's committer time in UTC. A commit the pull request brought itself is older than
   * its merge, so there it is the time the decision was stored.
   */
  readonly mergedAt: string;
  /** A fast-forward for which only the local gate decision is known. */
  readonly estimated?: true;
  /** The local end an earlier collection may have used before GitHub dated this landing. */
  readonly decisionAt?: string;
  /** An unverified commit whose title would otherwise take another change's number. */
  readonly commitOnly?: true;
  /** Direct Git updates and unconfirmed numbers use the commit as their name. */
  readonly pullRequest: number | null;
  /** Absent: no decision shows that everything required was green at this commit. */
  readonly decision?: LandingDecision;
}

export interface DeliveryMerges {
  readonly merges: readonly DeliveryMerge[];
  /** Merges naming a pull request whose subject's first word is no delivery id. */
  readonly unregistered: number;
}

export type Landing = Pick<DeliveryMerge, 'commit' | 'base' | 'mergedAt'>;

/** A head of a pull request that is on the main line, as Git or a record names it. */
export interface LandedHead {
  readonly head: string;
  readonly pullRequest: number;
  /** The commit on the main line that brought this very head. Absent: a later head can have landed. */
  readonly landing?: string;
}

/** A delivery id is also an event identifier, so it can stand in `context.delivery`. */
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
// The subject of "Squash and merge" on GitHub ends with the pull request number.
const PULL_REQUEST_SUFFIX = / \(#([1-9][0-9]{0,8})\)$/u;
// "Create a merge commit" is the preset button there. Its commit holds the branch as second parent.
const MERGE_SUBJECT = /^Merge pull request #([1-9][0-9]{0,8}) from \S/u;
// Git's own words for a merge that somebody made in a clone. Main is then the second parent as often as the first.
const LOCAL_MERGE = /^Merge (?:remote-tracking )?(?:branch|branches|commit|tag) /u;
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;
const DIGEST = /^[0-9a-f]{64}$/u;
const COMMITTED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/u;

function idMatcher(pattern: string): RegExp {
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > 200)
    throw new TypeError('idPattern must be a pattern text of 1 to 200 characters');
  // The pattern compiles on its own first: text such as `a)|(b` would balance only in the group.
  new RegExp(pattern, 'u');
  // One anchored group, so the engine tries every alternative against the whole word.
  return new RegExp(`^(?:${pattern})$`, 'u');
}

/**
 * The delivery a merge subject names: its first word, the text before the first space, when that
 * word is an event identifier and the pattern matches it whole. Anything else names none.
 */
export function subjectDelivery(subject: string, idPattern: string): string | null {
  return deliveryOf(subject, idMatcher(idPattern));
}

function nameOf(subject: string, pullRequest: number, matcher: RegExp | null): string | null {
  return matcher === null ? String(pullRequest) : deliveryOf(subject, matcher);
}

function deliveryOf(subject: string, matcher: RegExp): string | null {
  const space = subject.indexOf(' ');
  const word = space === -1 ? subject : subject.slice(0, space);
  return IDENTIFIER.test(word) && matcher.test(word) ? word : null;
}

/**
 * Reads the deliveries of the main line from Git: every first-parent commit whose subject ends in
 * ` (#<number>)`, with the delivery its subject's first word names, and without a pattern every merge
 * commit with GitHub's preset subject. A merge whose first word names none is counted, never guessed.
 */
export async function readDeliveryMerges(
  repository: string,
  settings: DeliverySettings,
): Promise<DeliveryMerges> {
  const { merges, unregistered } = await readMainLine(repository, settings);
  return { merges, unregistered };
}

/** A commit that main once ended with. */
export interface LineEntry {
  readonly commit: string;
  readonly tree: string;
  readonly mergedAt: string;
  /** What main was before. */
  readonly base: string | null;
  /** Whether a pull request is known that it landed. */
  readonly named: boolean;
}

interface LineCommit {
  readonly commit: string;
  readonly tree: string;
  readonly parents: readonly string[];
  readonly committedAt: string;
  readonly subject: string;
}

function lineCommits(log: string): readonly LineCommit[] {
  const commits: LineCommit[] = [];
  for (const line of log.split('\n')) {
    const [commit, tree, committed, subject, parents] = line.split('\0');
    if (commit === undefined || tree === undefined || committed === undefined) continue;
    if (subject === undefined || !COMMIT.test(commit) || !COMMIT.test(tree)) continue;
    // Git writes the committer time in strict ISO 8601 with an offset; anything else is no time.
    if (!COMMITTED.test(committed) || !Number.isFinite(Date.parse(committed))) continue;
    commits.push({
      commit,
      tree,
      parents: (parents ?? '').split(' ').filter((parent) => COMMIT.test(parent)),
      committedAt: new Date(committed).toISOString(),
      subject,
    });
  }
  return commits;
}

type MergeDecision = (StoredDecision | StoredDirectDecision) & {
  readonly merge: NonNullable<StoredDecision['merge']>;
  readonly decidedAt: string;
};

const treeKey = (base: string | undefined, tree: string) => `${base}\n${tree}`;

/**
 * The decisions to merge, by the commit they let onto the main line: the head itself, or a commit
 * with the decided tree on the decided base. A repeated decision replaces the earlier one.
 */
function mergeDecisions(decisions: readonly StoredDecision[]) {
  const byHead = new Map<string, MergeDecision>();
  const byTree = new Map<string, MergeDecision>();
  const merges = decisions
    .filter(
      (item): item is StoredDecision & MergeDecision =>
        item.merge !== null && item.decidedAt !== null,
    )
    .sort((a, b) => Date.parse(a.decidedAt) - Date.parse(b.decidedAt));
  for (const decision of merges) {
    byHead.set(decision.head, decision);
    byTree.set(treeKey(decision.merge.base, decision.merge.tree), decision);
  }
  return { byHead, byTree };
}

/**
 * The commits that main ended with, one after the other, oldest first. A fast-forward puts the pull
 * request's own commits there, and only its head is a landing. When the branch had merged main before, the
 * first parents of its head lead along the branch. The base of the decision still names what main was.
 */
async function landedLine(
  repository: string,
  main: string,
  byHead: Map<string, MergeDecision>,
  direct: readonly StoredDirectDecision[],
) {
  const commits = lineCommits(await firstParentLog(repository, main));
  let held = new Map(commits.map((item) => [item.commit, item]));
  /** Whether `held` has every commit of main, not only its first parents. */
  let whole = false;
  // A direct decision is proof only at the named project and branch, and only for
  // the actual head. Never use a tree match, a rebased copy or a PR number for it.
  const origin = direct.length ? await hostedOrigin(repository) : null;
  const matches = direct.filter(
    ({ project, target }) =>
      origin &&
      origin.host === project.host &&
      origin.port === project.port &&
      origin.path === project.path &&
      (main === 'refs/remotes/origin/' + target || main === 'refs/heads/' + target),
  );
  const baseOf = ({ commit, parents }: LineCommit) => byHead.get(commit)?.merge.base ?? parents[0];
  if (
    matches.some(({ merge }) => !held.has(merge.base)) ||
    commits.some((item) => byHead.has(item.commit) && !held.has(baseOf(item)!))
  ) {
    held = new Map(lineCommits(await mainLog(repository, main)).map((item) => [item.commit, item]));
    whole = true;
  }
  if (matches.length) {
    const graph = new Map([...held].map(([id, item]) => [id, item.parents]));
    for (const decision of matches) {
      const { head, merge, decidedAt } = decision;
      if (
        decidedAt !== null &&
        held.get(head)?.tree === merge.tree &&
        held.has(merge.base) &&
        merge.base !== head &&
        isDescendantInGraph(graph, merge.base, head)
      )
        byHead.set(head, { ...decision, decidedAt });
    }
  }
  const line: LineCommit[] = [];
  const seen = new Set<string>();
  for (let item = commits.at(-1); item !== undefined && !seen.has(item.commit);) {
    line.push(item);
    seen.add(item.commit);
    // A base that this clone does not hold leaves the first parent.
    item = held.get(baseOf(item) ?? '') ?? held.get(item.parents[0] ?? '');
  }
  return { commits: line.reverse(), held, whole };
}

/** Compare only the work. A rebase can omit commits that changed no file. */
function changedTrees(row: readonly LineCommit[], baseTree: string) {
  return row.filter(({ tree }, i) => tree !== (i === 0 ? baseTree : row[i - 1]!.tree));
}

/**
 * Identify a rewritten row by its files and subjects on the decided base. Empty commits can
 * carry criteria, so even a complete match does not witness the pull request head.
 */
async function rebasedHeads(
  repository: string,
  commits: readonly LineCommit[],
  { byHead, byTree }: ReturnType<typeof mergeDecisions>,
) {
  const place = new Map(commits.map((item, index) => [item.commit, index]));
  const rebased = new Map<string, MergeDecision>();
  const rewritten = new Set<string>();
  const rewrites = new Map<string, { parent: string; base: string }>();
  /** The commits below the last one of each row: they are parts of it, no landings. */
  const parts = new Set<string>();
  for (const decision of new Set(byTree.values())) {
    const { head, pullRequest, merge } = decision;
    const base = place.get(merge.base);
    if (base === undefined || place.has(head) || byHead.get(head) !== decision) continue;
    const last = commits.findIndex(({ tree }, index) => index > base && tree === merge.tree);
    const row = commits.slice(base + 1, last + 1);
    if (row.length === 0 || row.some(({ parents }) => parents.length !== 1)) continue;
    // The number that GitHub writes behind the title of a squash says it already.
    if (titleNumber(row.at(-1)!.subject) === pullRequest) continue;
    const own = await firstParentLog(repository, head, merge.base).then(lineCommits, (error) => {
      if (error instanceof GitReadFailure) return [];
      throw error;
    });
    if (own.some((item) => item.parents.length !== 1)) continue;
    const baseTree = commits[base]!.tree;
    const written = changedTrees(row, baseTree);
    const work = changedTrees(own, baseTree);
    const same = ({ commit, tree, subject }: LineCommit, index: number) =>
      commit !== written[index]?.commit &&
      tree === written[index]?.tree &&
      subject === written[index].subject;
    if (!work.length || work.length !== written.length || !work.every(same)) continue;
    if (goesOn(commits, last)) continue;
    const end = row.at(-1)!;
    rebased.set(end.commit, decision);
    for (const { commit } of work) rewritten.add(commit);
    // GitHub reports the last commit's parent. It is inside a multi-commit rewrite.
    // A leading empty step on main can instead be an intervening change of base.
    rewrites.set(end.commit, { parent: end.parents[0]!, base: written[0]!.parents[0]! });
    for (const { commit } of row.slice(0, -1)) parts.add(commit);
  }
  return { rebased, parts, rewrites, place, rewritten };
}

const ONE_GO_MS = 60_000;
/**
 * Whether the landing of a commit may have brought the next one, too. The branch can have got more commits
 * after the decision, and "Rebase and merge" writes all of them in one go.
 */
function goesOn(commits: readonly LineCommit[], index: number): boolean {
  const [first, next] = [commits[index]!, commits[index + 1]];
  if (first.parents.length !== 1 || next?.parents.length !== 1) return false;
  if (titleNumber(next.subject) !== null) return false;
  return Date.parse(next.committedAt) - Date.parse(first.committedAt) < ONE_GO_MS;
}

/** The pull request that the end of a subject names. */
function titleNumber(subject: string): number | null {
  const number = PULL_REQUEST_SUFFIX.exec(subject)?.[1];
  return number === undefined ? null : Number.parseInt(number, 10);
}

/** The pull request of each head that the gate decided about, unless two share it. */
function decidedPulls(
  decisions: readonly Pick<StoredDecision, 'head' | 'pullRequest'>[],
): ReadonlyMap<string, number> {
  const pulls = Map.groupBy(decisions, ({ head }) => head);
  return new Map(
    [...pulls].flatMap(([head, all]) => {
      const numbers = new Set(all.map(({ pullRequest }) => pullRequest));
      return numbers.size === 1 ? [[head, all[0]!.pullRequest] as const] : [];
    }),
  );
}

function firstPossibleLanding(
  identified: readonly ({
    readonly pullRequest: number | null | undefined;
    readonly decision: MergeDecision | undefined;
  } | null)[],
  decisions: readonly StoredDecision[],
  place: ReadonlyMap<string, number>,
): ReadonlyMap<number, number> {
  const first = new Map<number, number>();
  const last = new Map<number, number>();
  for (const [index, item] of identified.entries()) {
    if (item?.pullRequest == null) continue;
    last.set(item.pullRequest, index);
    if (item.decision && !first.has(item.pullRequest)) first.set(item.pullRequest, index);
  }
  // A later landing on a changed base may still be the pull request. If even the last one
  // was already on main at the decision base, this clone has only the old number.
  for (const { pullRequest, merge } of decisions) {
    if (!merge || first.has(pullRequest)) continue;
    const base = place.get(merge.base);
    const latest = last.get(pullRequest);
    if (base !== undefined && latest !== undefined && latest <= base)
      first.set(pullRequest, base + 1);
  }
  return first;
}

/** Cumulative unnamed-commit counts recorded while building the main line, for O(1) lookup per merge. */
export interface DirectCommitIndex {
  readonly totalUnnamed: number;
  readonly unnamedThrough: ReadonlyMap<string, number>;
}

/**
 * Keep unregistered landings and native merges for process changes, without guessing an id. With
 * the stored decisions a commit the gate let onto the main line is a merge whatever its subject is.
 */
export async function readMainLine(
  repository: string,
  settings: DeliverySettings,
  decisions: readonly StoredDecision[] = [],
  direct: readonly StoredDirectDecision[] = [],
  attempts: readonly Attempt[] = [],
) {
  if (
    typeof settings !== 'object' ||
    settings === null ||
    typeof settings.main !== 'string' ||
    !refName.test(settings.main)
  )
    throw new TypeError('main must be a branch ref');
  const matcher = settings.idPattern === null ? null : idMatcher(settings.idPattern);
  const decided = mergeDecisions(decisions);
  const { byHead, byTree } = decided;
  const { commits, held, whole } = await landedLine(repository, settings.main, byHead, direct);
  const { rebased, parts, rewrites, place, rewritten } = await rebasedHeads(
    repository,
    commits,
    decided,
  );
  const recorded = [...decisions, ...attempts];
  const pulls = decidedPulls(recorded);
  // A fast-forward writes no new commit. The head was still open at the last
  // attempt, so its own author session can be newer than the commit itself.
  const openAt = new Map<string, string>();
  for (const item of recorded) {
    const at = 'at' in item ? (item.afterMark ?? item.at) : item.decidedAt;
    const previous = openAt.get(item.head);
    if (at && pulls.has(item.head) && (!previous || Date.parse(at) > Date.parse(previous)))
      openAt.set(item.head, at);
  }
  const manualHeads = new Map<string, number>();
  const tried = new Set(recorded.map(({ pullRequest }) => pullRequest));
  const hints = new Set<string>();
  const merges: DeliveryMerge[] = [];
  const landings: Landing[] = [];
  // Keep the existing attribution hints separate from the heads that can establish a proof.
  const witnessedHeads = new Map<string, string>();
  const heads: LandedHead[] = [];
  const line: LineEntry[] = [];
  let totalUnnamed = 0;
  const unnamedThrough = new Map<string, number>();
  let unregistered = 0;
  /** The number that the gate or the subject gives a commit, and the gate's decision about it. */
  const identify = ({ commit, tree, parents, subject }: LineCommit, index: number) => {
    // A project with a pattern of its own names a delivery by its first word, which says nothing here.
    const branch = matcher === null && parents.length === 2 ? parents[1]! : null;
    const preset = branch === null ? undefined : MERGE_SUBJECT.exec(subject)?.[1];
    const pressed = preset === undefined ? null : Number.parseInt(preset, 10);
    const titled = titleNumber(subject) ?? pressed;
    const directHead = byHead.get(commit);
    const own = directHead ?? rebased.get(commit);
    const partial = titled === null && goesOn(commits, index);
    const merged = partial ? undefined : byTree.get(treeKey(parents[0], tree));
    // What the gate said about this very branch outweighs the subject, which can name an issue. A tree
    // alone does not: another pull request can lead to the same one. A project with its own pattern keeps
    // judging the merges its subjects name by their single events. The words of the button itself come first:
    // two branches can end on one commit, and then the gate can have looked at it for the other one.
    const button = branch !== null && !LOCAL_MERGE.test(subject);
    const certain = own?.pullRequest ?? (button ? (pressed ?? pulls.get(branch)) : undefined);
    // A manual fast-forward or merge can land a refused head without naming its pull.
    // A matching subject on another commit must not consume that refusal or its cost.
    const manual =
      matcher === null
        ? (pulls.get(commit) ??
          (branch === null || place.has(branch) ? undefined : pulls.get(branch)))
        : null;
    const known = certain ?? manual ?? titled ?? undefined;
    const named = known !== undefined && (matcher !== null || merged?.pullRequest !== known);
    const decision = own ?? (named ? undefined : merged);
    const hint =
      matcher === null && certain == null && manual == null && !decision && titled !== null;
    if (hint) hints.add(commit);
    const pullRequest =
      own?.pullRequest === null || (hint && tried.has(titled))
        ? null
        : (known ?? decision?.pullRequest);
    return { titled, directHead, own, decision, pullRequest };
  };
  const identified = commits.map((item, index) =>
    parts.has(item.commit) ? null : identify(item, index),
  );
  const grouped = Map.groupBy(identified, (item) => item?.pullRequest);
  const first =
    matcher === null
      ? firstPossibleLanding(identified, decisions, place)
      : new Map<number, number>();
  for (const [index, { commit, tree, parents, committedAt, subject }] of commits.entries()) {
    const found = identified[index];
    if (!found) continue;
    const { titled, directHead, own, decision } = found;
    const number = found.pullRequest ?? null;
    const former = number !== null && index < (first.get(number) ?? 0);
    // Two references to one issue are still separate commits.
    const repeated = hints.has(commit) && (grouped.get(number)?.length ?? 0) > 1;
    const pullRequest = former ? undefined : repeated ? null : found.pullRequest;
    const base = line.at(-1)?.commit ?? parents[0] ?? null;
    // The marks go by this time, too: the pull request's own commit is written before its landing.
    if (matcher === null && !decision && pullRequest != null) {
      const head =
        pulls.get(commit) === pullRequest ? commit : parents.length === 2 ? parents[1] : undefined;
      if (head && pulls.get(head) === pullRequest) manualHeads.set(head, pullRequest);
    }
    const lastOpen = manualHeads.has(commit) ? openAt.get(commit) : undefined;
    const mergedAt =
      lastOpen && Date.parse(lastOpen) > Date.parse(committedAt)
        ? lastOpen
        : landedAt({ commit, committedAt, titled: titled !== null }, decision);
    line.push({ commit, tree, base, mergedAt, named: pullRequest !== undefined });
    if (pullRequest === undefined) totalUnnamed += 1;
    else unnamedThrough.set(commit, totalUnnamed);
    if (pullRequest === undefined && parents.length < 2) continue;
    const landing = {
      commit,
      base: own?.merge.base ?? parents[0] ?? null,
      mergedAt,
    };
    landings.push(landing);
    if (pullRequest === undefined) continue;
    // A rebased row may have lost an empty commit with a new criterion. Keep its attribution,
    // but require a timeline witness just as for a squash. A direct head can itself be a merge.
    const parent = parents.length === 2 ? parents[1] : undefined;
    const witnessed = directHead?.head ?? parent;
    if (witnessed !== undefined) witnessedHeads.set(commit, witnessed);
    const head = own?.head ?? parent ?? decision?.head;
    if (pullRequest !== null && lastOpen)
      heads.push({ head: commit, pullRequest, landing: commit });
    else if (pullRequest !== null && head !== undefined && head !== commit)
      heads.push({ head, pullRequest, landing: commit });
    const delivery = pullRequest === null ? commit : nameOf(subject, pullRequest, matcher);
    if (delivery === null) unregistered += 1;
    else
      merges.push({
        delivery,
        commit,
        base: landing.base,
        tree,
        mergedAt: landing.mergedAt,
        pullRequest,
        ...(pullRequest === null && !decision ? { commitOnly: true as const } : {}),
        ...(decision === undefined ? {} : { decision: landingDecision(decision, commit, parents) }),
      });
  }
  /** All files that main held, also between the commits of one landing. */
  const trees = new Set(commits.map(({ tree }) => tree));
  const formerNames = firstWords(matcher === null ? commits : [], merges);
  const directCommitsIndex: DirectCommitIndex = { totalUnnamed, unnamedThrough };
  const tip = commits.at(-1)?.commit;
  return {
    merges,
    /** Only a page asks. Its earlier Git check may already have ruled out a plan at this tip. */
    async titles(withoutPlanAt?: string) {
      if (!tip) return new Map<string, string>();
      const subjects = await titlesOf(repository, tip, merges, held, whole);
      if (tip === withoutPlanAt || !hasPlanId(subjects)) return subjects;
      try {
        return planTitles(subjects, await readPlan(repository, tip));
      } catch (error) {
        if (error instanceof GitReadFailure) return subjects;
        throw error;
      }
    },
    unregistered,
    landings,
    heads,
    witnessedHeads,
    manualHeads,
    hints,
    rewritten,
    rewrites,
    line,
    trees,
    formerNames,
    directCommitsIndex,
  };
}

/** A merge commit holds its branch beside the first parents, so only then all of main is read. */
async function titlesOf(
  repository: string,
  main: string,
  merges: readonly DeliveryMerge[],
  held: ReadonlyMap<string, LineCommit>,
  whole: boolean,
): Promise<ReadonlyMap<string, string>> {
  const beside = merges.some(({ commit }) =>
    held.get(commit)?.parents.some((parent) => !held.has(parent)),
  );
  if (whole || !beside) return deliveryTitles(merges, held);
  const all = await mainLog(repository, main).then(lineCommits, (error) => {
    if (error instanceof GitReadFailure) return [...held.values()];
    throw error;
  });
  return deliveryTitles(merges, new Map(all.map((item) => [item.commit, item])));
}

// The old reader used the first word of a numbered subject. A gate decision can identify
// another change on that very commit, and different changes can share a word.
function firstWords(commits: readonly LineCommit[], merges: readonly DeliveryMerge[]) {
  const names = new Map<string, string | null>();
  const current = new Map(merges.map(({ commit, delivery }) => [commit, delivery]));
  const numbers = new Set(current.values());
  for (const { commit, subject } of commits) {
    const number = PULL_REQUEST_SUFFIX.exec(subject)?.[1];
    const word = number && deliveryOf(subject, IDENTIFIER);
    if (!number || !word) continue;
    const previous = names.get(word);
    const certain =
      current.get(commit) === number &&
      (previous === undefined || previous === number) &&
      (word === number || !numbers.has(word));
    names.set(word, certain ? number : null);
  }
  return names;
}

/**
 * When a commit came onto the main line. The pull request's own commit is older than that, so there it is
 * the time of the decision. Any other one was written for the landing, by hand perhaps hours after the
 * decision, or by Temrax shortly before it.
 */
function landedAt(
  { commit, committedAt, titled }: { commit: string; committedAt: string; titled: boolean },
  decision: MergeDecision | undefined,
): string {
  if (decision === undefined) return committedAt;
  if (decision.head === commit) return decision.decidedAt;
  const later = Date.parse(decision.decidedAt) > Date.parse(committedAt);
  return later && !titled ? decision.decidedAt : committedAt;
}

const landingDecision = (
  { head, merge }: MergeDecision,
  commit: string,
  parents: readonly string[],
): LandingDecision => ({
  base: merge.base,
  head,
  headOnMain: head === commit || parents.includes(head),
  verify: merge.verify,
  level: merge.reviewed ? 'tests + review' : 'tests',
});

const MERGED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u;

/** Whether a value is a delivery merge as `readDeliveryMerges` gives it, by exact type and form. */
export function isDeliveryMerge(value: unknown): value is DeliveryMerge {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const { delivery, commit, tree, mergedAt, pullRequest, decision, commitOnly } = value as Record<
    string,
    unknown
  >;
  if (typeof mergedAt !== 'string' || !MERGED_AT.test(mergedAt)) return false;
  const time = Date.parse(mergedAt);
  return (
    typeof delivery === 'string' &&
    IDENTIFIER.test(delivery) &&
    typeof commit === 'string' &&
    COMMIT.test(commit) &&
    typeof tree === 'string' &&
    COMMIT.test(tree) &&
    Number.isFinite(time) &&
    new Date(time).toISOString().slice(0, 10) === mergedAt.slice(0, 10) &&
    (commitOnly !== undefined
      ? commitOnly === true && pullRequest === null && delivery === commit && decision === undefined
      : pullRequest === null
        ? delivery === commit &&
          isLandingDecision(decision) &&
          decision.head === commit &&
          decision.headOnMain &&
          decision.verify !== null &&
          decision.level === 'tests' &&
          decision.base === (value as DeliveryMerge).base
        : Number.isSafeInteger(pullRequest) &&
          (pullRequest as number) > 0 &&
          (decision === undefined || isLandingDecision(decision)))
  );
}

function isLandingDecision(value: unknown): value is LandingDecision {
  if (typeof value !== 'object' || value === null) return false;
  const { base, head, headOnMain, verify, level } = value as Record<string, unknown>;
  return (
    [base, head].every((id) => typeof id === 'string' && COMMIT.test(id)) &&
    typeof headOnMain === 'boolean' &&
    (verify === null || (typeof verify === 'string' && DIGEST.test(verify))) &&
    (level === null || level === 'tests' || level === 'tests + review')
  );
}

/** Checks a list of delivery merges, refusing the whole list for one of another shape. */
export function checkMerges(merges: unknown): readonly DeliveryMerge[] {
  return readList(merges, isDeliveryMerge, 'merges');
}
