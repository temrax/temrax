// Deliveries as Git records them: a merge on the main line whose subject names its pull request,
// joined to the one row of the package registry at that merge that links the same pull request.
import { fileAt, firstParentLog, refName, repositoryPath } from './local-git.ts';
import { readList } from './read-list.ts';

export interface DeliverySettings {
  /** The main line, for example `refs/remotes/origin/main`. */
  readonly main: string;
  /** The repository path of the package registry, for example `docs/delivery/packages.md`. */
  readonly registry: string;
  /** The pattern a delivery id in the registry's first column matches, whole. */
  readonly idPattern: string;
}

export interface DeliveryMerge {
  readonly delivery: string;
  /** The merge commit on the main line. */
  readonly commit: string;
  readonly tree: string;
  /** The merge commit's committer time in UTC. */
  readonly mergedAt: string;
  readonly pullRequest: number;
}

export interface DeliveryMerges {
  readonly merges: readonly DeliveryMerge[];
  /** Merges naming a pull request that no registry row at the merge links. */
  readonly unregistered: number;
  /** Merges whose pull request several rows link. */
  readonly ambiguous: number;
}

/** A delivery id is also an event identifier, so it can stand in `context.delivery`. */
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
// GitHub's squash and merge subjects end with the pull request number.
const PULL_REQUEST_SUFFIX = / \(#([1-9][0-9]{0,8})\)$/u;
// A Markdown link inside one cell. Neither label nor target holds a bracket, so an unclosed `[`
// cannot swallow the link after it, and each scan stops at the next bracket: linear in the cell.
const LINK = /\[([^[\]]*)\]\(([^()[\]\s]*)\)/gu;
// A target that ends in a pull request path names that pull request.
const TARGET_PULL_REQUEST = /\/pull\/([1-9][0-9]{0,8})$/u;
// A label that is a number, with or without `#`, names that number.
const LABEL_NUMBER = /^#?([0-9]{1,12})$/u;
const LABEL_PULL_REQUEST = /^#([1-9][0-9]{0,8})$/u;
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;
const COMMITTED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/u;

function idMatcher(pattern: string): RegExp {
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > 200)
    throw new TypeError('idPattern must be a pattern text of 1 to 200 characters');
  return new RegExp(pattern, 'u');
}

/**
 * The pull request a link names. A target ending in `/pull/<n>` names `n`, whatever its label says,
 * unless the label is a number other than `n`: then the link names nothing. A target without that
 * ending names the number of a `#<n>` label, the registry's first link form.
 */
function linkedPullRequest(label: string, target: string): number | null {
  const fromTarget = TARGET_PULL_REQUEST.exec(target)?.[1];
  if (fromTarget === undefined) {
    const fromLabel = LABEL_PULL_REQUEST.exec(label)?.[1];
    return fromLabel === undefined ? null : Number.parseInt(fromLabel, 10);
  }
  const number = Number.parseInt(fromTarget, 10);
  const named = LABEL_NUMBER.exec(label)?.[1];
  return named === undefined || Number.parseInt(named, 10) === number ? number : null;
}

/** The rows of a registry text that link a pull request: their id and the linked numbers. */
export function registryRows(text: string, idPattern: string) {
  const matcher = idMatcher(idPattern);
  const rows: { readonly id: string; readonly pullRequests: ReadonlySet<number> }[] = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('|')) continue;
    const cells = line.split('|');
    const id = cells[1]?.trim();
    if (id === undefined || !IDENTIFIER.test(id)) continue;
    const whole = matcher.exec(id);
    if (whole === null || whole[0] !== id) continue;
    const pullRequests = new Set<number>();
    // Cell by cell: a link never spans a cell boundary.
    for (const cell of cells)
      for (const [, label, target] of cell.matchAll(LINK)) {
        const number = linkedPullRequest(label!, target!);
        if (number !== null) pullRequests.add(number);
      }
    if (pullRequests.size > 0) rows.push({ id, pullRequests });
  }
  return rows;
}

/**
 * Reads the deliveries of the main line from Git: every first-parent commit whose subject ends in
 * ` (#<number>)`, with the registry row at that commit that links the same pull request. A merge
 * that no row or several rows link is counted, never guessed.
 */
export async function readDeliveryMerges(
  repository: string,
  settings: DeliverySettings,
): Promise<DeliveryMerges> {
  if (
    typeof settings !== 'object' ||
    settings === null ||
    typeof settings.main !== 'string' ||
    !refName.test(settings.main) ||
    typeof settings.registry !== 'string' ||
    !repositoryPath.test(settings.registry)
  )
    throw new TypeError('main must be a branch ref and registry a repository path');
  idMatcher(settings.idPattern);
  const merges: DeliveryMerge[] = [];
  let unregistered = 0;
  let ambiguous = 0;
  for (const line of (await firstParentLog(repository, settings.main)).split('\n')) {
    if (line === '') continue;
    const [commit, tree, committed, subject] = line.split('\0');
    if (
      commit === undefined ||
      tree === undefined ||
      committed === undefined ||
      subject === undefined
    )
      continue;
    const number = PULL_REQUEST_SUFFIX.exec(subject)?.[1];
    if (number === undefined || !COMMIT.test(commit) || !COMMIT.test(tree)) continue;
    // Git writes the committer time in strict ISO 8601 with an offset; anything else is no time.
    if (!COMMITTED.test(committed) || !Number.isFinite(Date.parse(committed))) continue;
    const pullRequest = Number.parseInt(number, 10);
    const registry = await fileAt(repository, commit, settings.registry);
    const ids = new Set(
      (registry === null ? [] : registryRows(registry, settings.idPattern))
        .filter((row) => row.pullRequests.has(pullRequest))
        .map((row) => row.id),
    );
    if (ids.size === 0) unregistered += 1;
    else if (ids.size > 1) ambiguous += 1;
    else
      merges.push({
        delivery: [...ids][0]!,
        commit,
        tree,
        mergedAt: new Date(committed).toISOString(),
        pullRequest,
      });
  }
  return { merges, unregistered, ambiguous };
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
