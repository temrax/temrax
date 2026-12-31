// The title of a delivery as its commits say it. It is read for the page alone and never journaled.

export interface TitleCommit {
  readonly parents: readonly string[];
  readonly subject: string;
}

export interface TitleLanding {
  readonly commit: string;
  /** What main was before this landing. */
  readonly base?: string | null;
  readonly pullRequest: number | null;
}

const MERGE_SUBJECT = /^Merge pull request #[1-9][0-9]{0,8} from \S/u;
const UNSAFE = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu;
const LENGTH = 120;

/** A subject is foreign text: no control or direction marks, and no longer than a line of the page. */
function shown(subject: string): string | undefined {
  const characters = [...subject.replace(UNSAFE, '').trim()];
  if (characters.length === 0) return undefined;
  return characters.length <= LENGTH
    ? characters.join('')
    : `${characters.slice(0, LENGTH - 1).join('')}…`;
}

/**
 * The titles of the landings, by their commit, in their order on main. A squash names its pull request
 * behind its title. Any other landing takes the oldest commit that it brought after its base, merges
 * aside. A landing whose commits or base the graph does not hold has no title.
 */
export function deliveryTitles(
  landings: readonly TitleLanding[],
  graph: ReadonlyMap<string, TitleCommit>,
): ReadonlyMap<string, string> {
  const titles = new Map<string, string>();
  // What main held before the landing at hand. The bases only go forward, so each commit is seen once.
  const before = new Set<string>();
  const reach = (base: string) => {
    const open = [base];
    for (let id = open.pop(); id !== undefined; id = open.pop()) {
      const item = before.has(id) ? undefined : graph.get(id);
      if (item === undefined) continue;
      before.add(id);
      open.push(...item.parents);
    }
  };
  for (const { commit, base, pullRequest } of landings) {
    const landed = graph.get(commit);
    if (landed === undefined || !base || !graph.has(base)) continue;
    reach(base);
    const suffix = ` (#${pullRequest})`;
    const title =
      pullRequest !== null && landed.subject.endsWith(suffix)
        ? landed.subject.slice(0, -suffix.length)
        : oldestSubject(landed, commit, base, graph, before);
    const safe = title === undefined ? undefined : shown(title);
    if (safe !== undefined) titles.set(commit, safe);
  }
  return titles;
}

function oldestSubject(
  { parents, subject }: TitleCommit,
  commit: string,
  base: string,
  graph: ReadonlyMap<string, TitleCommit>,
  before: ReadonlySet<string>,
): string | undefined {
  // A merge of the pull request brought its branch as second parent. A branch that took main in and
  // was fast-forwarded leads along its first parents.
  const merged = parents.length === 2 && (parents[0] === base || MERGE_SUBJECT.test(subject));
  let id = merged ? parents[1] : commit;
  let oldest: string | undefined;
  while (id !== undefined && !before.has(id)) {
    const item = graph.get(id);
    if (item === undefined) return undefined;
    if (item.parents.length < 2) oldest = item.subject;
    id = item.parents[0];
  }
  // The walk has to end in what main held. Where it ends earlier, the history is cut short.
  return id === undefined ? undefined : oldest;
}
