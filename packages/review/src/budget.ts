import { createHash } from 'node:crypto';
import type { ReviewUnit } from '@temrax/schema/governance';
import { changedUnits } from './content.ts';

export interface RoundWork {
  readonly repository: string;
  readonly role: string;
  readonly operation: 'review' | 'role';
  readonly order: string;
  readonly pullRequest: number;
  readonly judged: readonly ReviewUnit[];
  /** The corrected files outside the judged list that reopen a verdict asking for changes. */
  readonly corrected?: readonly ReviewUnit[];
}

type Past = RoundWork & {
  readonly digest: string;
  readonly legacy?: boolean;
  /** Such a correction opened this round. */
  readonly reopened?: boolean;
};

export interface RoundBudget {
  readonly units: number;
  readonly history: readonly string[];
  readonly links: readonly string[];
  readonly delta: readonly string[];
}

// Keep raw paths out of the grant store. A new PR shares work through its order and
// the base side of any judged path. The original PR stays linked across edits.
function linksOf(work: RoundWork & { readonly legacy?: boolean }) {
  const hash = (key: unknown[]) => createHash('sha256').update(JSON.stringify(key)).digest('hex');
  const pull = hash(['pr', work.repository, work.pullRequest]);
  // Reconstruct old entries for charging inside their original PR only.
  // No stored order means no path link, including for a grant.
  if (work.legacy) return [pull];
  return [
    pull,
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

/** Records are in append order, including those of replacement pull requests. */
export function roundBudget(work: RoundWork, records: readonly Past[]): RoundBudget {
  const { entries, links } = linked(work, records);
  let units = 1;
  let delta: string[] = [];
  for (const [i, item] of entries.entries()) {
    const next = entries[i + 1];
    delta = changedUnits(item.judged, (next ?? work).judged);
    if (!next && work.corrected)
      delta = [...new Set([...delta, ...work.corrected.map((unit) => unit.path)])].sort();
    if (delta.length > 0 || next?.reopened) units++;
  }
  return { units, delta, links, history: entries.map((item) => item.digest) };
}
