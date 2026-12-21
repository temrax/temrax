import { createHash } from 'node:crypto';

interface Entry {
  readonly path: string;
  readonly base: string | null;
  readonly candidate: string | null;
}

export interface RoundWork {
  readonly repository: string;
  readonly role: string;
  readonly operation: 'review' | 'role';
  readonly order: string;
  readonly pullRequest: number;
  readonly judged: readonly Entry[];
}

type Past = RoundWork & { readonly digest: string };

export interface RoundBudget {
  readonly units: number;
  readonly history: readonly string[];
  readonly links: readonly string[];
  readonly delta: readonly string[];
}

// Keep raw paths out of the grant store. A new PR shares work through its order and
// the base side of any judged path. The original PR stays linked across edits.
function linksOf(work: RoundWork) {
  const hash = (key: unknown[]) => createHash('sha256').update(JSON.stringify(key)).digest('hex');
  return [
    hash(['pr', work.repository, work.pullRequest]),
    ...work.judged.map(({ path, base }) => hash(['path', work.repository, work.order, path, base])),
  ];
}

// Take the whole connected history. A replacement cannot shed older rounds by
// first adding a second path and then dropping the original one.
function linked(work: RoundWork, records: readonly Past[]) {
  const byLink = new Map<string, Past[]>();
  for (const item of records) {
    if (
      item.repository !== work.repository ||
      item.role !== work.role ||
      item.operation !== work.operation
    )
      continue;
    for (const key of linksOf(item)) {
      const bucket = byLink.get(key) ?? [];
      bucket.push(item);
      byLink.set(key, bucket);
    }
  }
  const links = new Set(linksOf(work));
  const included = new Set<Past>();
  for (const key of links) {
    for (const item of byLink.get(key) ?? []) {
      if (included.has(item)) continue;
      included.add(item);
      for (const link of linksOf(item)) links.add(link);
    }
  }
  return { entries: records.filter((item) => included.has(item)), links: [...links].sort() };
}

function differences(before: readonly Entry[], after: readonly Entry[]) {
  const remaining = new Map(before.map((item) => [item.path, item]));
  const paths: string[] = [];
  for (const { path, base, candidate } of after) {
    const last = remaining.get(path);
    if (!last || last.base !== base || last.candidate !== candidate) paths.push(path);
    remaining.delete(path);
  }
  return [...paths, ...remaining.keys()].sort();
}

/** Records are in append order, including those of replacement pull requests. */
export function roundBudget(work: RoundWork, records: readonly Past[]): RoundBudget {
  const { entries, links } = linked(work, records);
  let units = 1;
  let delta: string[] = [];
  for (const [i, item] of entries.entries()) {
    delta = differences(item.judged, (entries[i + 1] ?? work).judged);
    if (delta.length > 0) units++;
  }
  return { units, delta, links, history: entries.map((item) => item.digest) };
}
