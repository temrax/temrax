// Deliveries as Git records them: a merge on the main line whose subject names its pull request,
// with the delivery the subject's first word names.
import { firstParentLog, refName } from './local-git.ts';
import { readList } from './read-list.ts';

export interface DeliverySettings {
  /** The main line, for example `refs/remotes/origin/main`. */
  readonly main: string;
  /** The pattern a delivery id, the merge subject's first word, matches whole. */
  readonly idPattern: string;
}

export interface DeliveryMerge {
  readonly delivery: string;
  /** The merge commit on the main line. */
  readonly commit: string;
  /** The first parent when Git knows it. */
  readonly base?: string | null;
  readonly tree: string;
  /** The merge commit's committer time in UTC. */
  readonly mergedAt: string;
  readonly pullRequest: number;
}

export interface DeliveryMerges {
  readonly merges: readonly DeliveryMerge[];
  /** Merges naming a pull request whose subject's first word is no delivery id. */
  readonly unregistered: number;
}

export type Landing = Pick<DeliveryMerge, 'commit' | 'base' | 'mergedAt'>;

/** A delivery id is also an event identifier, so it can stand in `context.delivery`. */
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
// GitHub's squash and merge subjects end with the pull request number.
const PULL_REQUEST_SUFFIX = / \(#([1-9][0-9]{0,8})\)$/u;
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;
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

function deliveryOf(subject: string, matcher: RegExp): string | null {
  const space = subject.indexOf(' ');
  const word = space === -1 ? subject : subject.slice(0, space);
  return IDENTIFIER.test(word) && matcher.test(word) ? word : null;
}

/**
 * Reads the deliveries of the main line from Git: every first-parent commit whose subject ends in
 * ` (#<number>)`, with the delivery its subject's first word names. A merge whose first word names
 * none is counted, never guessed.
 */
export async function readDeliveryMerges(
  repository: string,
  settings: DeliverySettings,
): Promise<DeliveryMerges> {
  const { merges, unregistered } = await readMainLine(repository, settings);
  return { merges, unregistered };
}

/** Keep unregistered landings and native merges for process changes, without guessing an id. */
export async function readMainLine(repository: string, settings: DeliverySettings) {
  if (
    typeof settings !== 'object' ||
    settings === null ||
    typeof settings.main !== 'string' ||
    !refName.test(settings.main)
  )
    throw new TypeError('main must be a branch ref');
  const matcher = idMatcher(settings.idPattern);
  const merges: DeliveryMerge[] = [];
  const landings: Landing[] = [];
  let unregistered = 0;
  for (const line of (await firstParentLog(repository, settings.main)).split('\n')) {
    if (line === '') continue;
    const [commit, tree, committed, subject, parents] = line.split('\0');
    const parent = parents?.split(' ')[0];
    if (
      commit === undefined ||
      tree === undefined ||
      committed === undefined ||
      subject === undefined
    )
      continue;
    const number = PULL_REQUEST_SUFFIX.exec(subject)?.[1];
    if (number === undefined && !parents?.includes(' ')) continue;
    if (!COMMIT.test(commit) || !COMMIT.test(tree)) continue;
    // Git writes the committer time in strict ISO 8601 with an offset; anything else is no time.
    if (!COMMITTED.test(committed) || !Number.isFinite(Date.parse(committed))) continue;
    const landing = {
      commit,
      base: parent && COMMIT.test(parent) ? parent : null,
      mergedAt: new Date(committed).toISOString(),
    };
    landings.push(landing);
    if (number === undefined) continue;
    const delivery = deliveryOf(subject, matcher);
    if (delivery === null) unregistered += 1;
    else
      merges.push({
        delivery,
        commit,
        base: landing.base,
        tree,
        mergedAt: landing.mergedAt,
        pullRequest: Number.parseInt(number, 10),
      });
  }
  return { merges, unregistered, landings };
}

const MERGED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u;

/** Whether a value is a delivery merge as `readDeliveryMerges` gives it, by exact type and form. */
export function isDeliveryMerge(value: unknown): value is DeliveryMerge {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const { delivery, commit, tree, mergedAt, pullRequest } = value as Record<string, unknown>;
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
    (pullRequest as number) > 0
  );
}

/** Checks a list of delivery merges, refusing the whole list for one of another shape. */
export function checkMerges(merges: unknown): readonly DeliveryMerge[] {
  return readList(merges, isDeliveryMerge, 'merges');
}
