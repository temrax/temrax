// Deliveries as Git records them: a merge on the main line that a stored merge decision or its
// subject names, with the delivery that its pull request number or the subject's first word names.
import type { StoredDecision } from './decision-commits.ts';
import { firstParentLog, refName } from './local-git.ts';
import { readList } from './read-list.ts';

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
  readonly pullRequest: number;
  /** Absent: no decision shows that everything required was green at this commit. */
  readonly decision?: LandingDecision;
}

export interface DeliveryMerges {
  readonly merges: readonly DeliveryMerge[];
  /** Merges naming a pull request whose subject's first word is no delivery id. */
  readonly unregistered: number;
}

export type Landing = Pick<DeliveryMerge, 'commit' | 'base' | 'mergedAt'>;

/** The head of a pull request that is on the main line, as Git or a record names it. */
export interface LandedHead {
  readonly head: string;
  readonly pullRequest: number;
}

/** A delivery id is also an event identifier, so it can stand in `context.delivery`. */
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
// The subject of "Squash and merge" on GitHub ends with the pull request number.
const PULL_REQUEST_SUFFIX = / \(#([1-9][0-9]{0,8})\)$/u;
// "Create a merge commit" is the preset button there. Its commit holds the branch as second parent.
const MERGE_SUBJECT = /^Merge pull request #([1-9][0-9]{0,8}) from \S/u;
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

type MergeDecision = StoredDecision & {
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
    .filter((item): item is MergeDecision => item.merge !== null && item.decidedAt !== null)
    .sort((a, b) => Date.parse(a.decidedAt) - Date.parse(b.decidedAt));
  for (const decision of merges) {
    byHead.set(decision.head, decision);
    byTree.set(treeKey(decision.merge.base, decision.merge.tree), decision);
  }
  return { byHead, byTree };
}

/** The commits a fast-forward brought below its head: they are parts of it, no merges. */
function fastForwarded(commits: readonly LineCommit[], byHead: ReadonlyMap<string, MergeDecision>) {
  const place = new Map(commits.map((item, index) => [item.commit, index]));
  const parts = new Set<string>();
  for (const [index, { commit }] of commits.entries()) {
    const base = byHead.get(commit)?.merge.base;
    const first = base === undefined ? undefined : place.get(base);
    if (first === undefined) continue;
    for (const part of commits.slice(first + 1, index)) parts.add(part.commit);
  }
  return parts;
}

/**
 * Keep unregistered landings and native merges for process changes, without guessing an id. With
 * the stored decisions a commit the gate let onto the main line is a merge whatever its subject is.
 */
export async function readMainLine(
  repository: string,
  settings: DeliverySettings,
  decisions: readonly StoredDecision[] = [],
) {
  if (
    typeof settings !== 'object' ||
    settings === null ||
    typeof settings.main !== 'string' ||
    !refName.test(settings.main)
  )
    throw new TypeError('main must be a branch ref');
  const matcher = settings.idPattern === null ? null : idMatcher(settings.idPattern);
  const commits = lineCommits(await firstParentLog(repository, settings.main));
  const { byHead, byTree } = mergeDecisions(decisions);
  const parts = fastForwarded(commits, byHead);
  const merges: DeliveryMerge[] = [];
  const landings: Landing[] = [];
  /** A merge commit names the branch it brought itself. */
  const heads: LandedHead[] = [];
  let unregistered = 0;
  for (const { commit, tree, parents, committedAt, subject } of commits) {
    if (parts.has(commit)) continue;
    // A project with a pattern of its own names a delivery by its first word, which says nothing here.
    const preset = matcher === null && parents.length === 2 ? MERGE_SUBJECT.exec(subject) : null;
    const number = (PULL_REQUEST_SUFFIX.exec(subject) ?? preset)?.[1];
    const titled = number === undefined ? null : Number.parseInt(number, 10);
    const own = byHead.get(commit);
    const merged = byTree.get(treeKey(parents[0], tree));
    // The decision for this very commit outweighs its subject, which can name an issue. A tree alone
    // does not: another pull request can lead to the same one. A project with its own pattern keeps
    // judging the merges its subjects name by their single events.
    const named = titled !== null && (matcher !== null || merged?.pullRequest !== titled);
    const decided = own ?? (named ? undefined : merged);
    const pullRequest = own?.pullRequest ?? titled ?? decided?.pullRequest;
    if (pullRequest === undefined && parents.length < 2) continue;
    const landing = {
      commit,
      base: own?.merge.base ?? parents[0] ?? null,
      mergedAt: own?.decidedAt ?? (titled === null ? decided?.decidedAt : undefined) ?? committedAt,
    };
    landings.push(landing);
    if (pullRequest === undefined) continue;
    if (parents.length === 2) heads.push({ head: parents[1]!, pullRequest });
    const delivery = nameOf(subject, pullRequest, matcher);
    if (delivery === null) unregistered += 1;
    else
      merges.push({
        delivery,
        commit,
        base: landing.base,
        tree,
        mergedAt: landing.mergedAt,
        pullRequest,
        ...(decided === undefined ? {} : { decision: landingDecision(decided, commit, parents) }),
      });
  }
  return { merges, unregistered, landings, heads };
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
  const { delivery, commit, tree, mergedAt, pullRequest, decision } = value as Record<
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
    Number.isSafeInteger(pullRequest) &&
    (pullRequest as number) > 0 &&
    (decision === undefined || isLandingDecision(decision))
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
