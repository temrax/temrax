// The title of a delivery is read for the page alone and never journaled.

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

export interface PageTitles extends ReadonlyMap<string, string> {
  /** Available for the text filter when the plan supplies display titles. */
  readonly subjects?: ReadonlyMap<string, string>;
}

const MERGE_SUBJECT = /^Merge pull request #[1-9][0-9]{0,8} from \S/u;
const UNSAFE = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu;
const LENGTH = 120;

/** Both subjects and plan headings are foreign text. */
function shown(text: string): string | undefined {
  const characters = [...text.replace(UNSAFE, '').trim()];
  if (characters.length === 0) return undefined;
  return characters.length <= LENGTH
    ? characters.join('')
    : `${characters.slice(0, LENGTH - 1).join('')}…`;
}

const PLAN_ID = /^M[0-9]+(?:\.[0-9]+[a-z]?)?(?=\s|$)/u;

export function hasPlanId(titles: ReadonlyMap<string, string>): boolean {
  for (const title of titles.values()) if (PLAN_ID.test(title)) return true;
  return false;
}

function* headings(file: string) {
  let fence = '';
  let heading: string | undefined;
  let delivered: boolean | undefined;
  for (const line of file.split(/\r?\n/u)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence) && line.trim() === marker) fence = '';
      continue;
    }
    if (fence) continue;
    const prefix = /^ {0,3}#{1,6}[ \t]+/u.exec(line);
    if (prefix) {
      if (heading) yield { heading, delivered };
      heading = line
        .slice(prefix[0].length)
        .trimEnd()
        .replace(/[ \t]#+$/u, '');
      delivered = undefined;
      continue;
    }
    const tick =
      /^ {0,3}-[ \t]+\[([ xX])\][ \t]+(delivered(?::[ \t]*\S.*)?|dropped:.*)[ \t]*$/u.exec(line);
    if (tick)
      delivered = delivered === undefined && tick[1] !== ' ' && tick[2]!.startsWith('delivered');
  }
  if (heading) yield { heading, delivered };
}

/** The plan and the chapter can both name a milestone. A package needs its
 * own unambiguous delivery tick, and only its first landing gets the name. */
export function planTitles(
  subjects: ReadonlyMap<string, string>,
  files: readonly string[],
): PageTitles {
  const names = new Map<string, string | undefined>();
  for (const file of files) {
    for (const { heading, delivered } of headings(file)) {
      const id = PLAN_ID.exec(heading)?.[0];
      if (!id) continue;
      const milestone = !id.includes('.');
      if (milestone && names.get(id) === heading) continue;
      const eligible = !names.has(id) && shown(heading) !== id && (milestone || delivered);
      names.set(id, eligible ? heading : undefined);
    }
  }
  const titles = new Map(subjects);
  for (const [commit, subject] of subjects) {
    const id = PLAN_ID.exec(subject)?.[0];
    if (!id) continue;
    const heading = names.get(id);
    if (!heading) continue;
    names.delete(id);
    const title = shown(heading);
    if (title) titles.set(commit, title);
  }
  return Object.assign(titles, { subjects });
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
