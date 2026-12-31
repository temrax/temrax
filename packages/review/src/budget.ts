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
  /** Additional inputs charge a round but never change a replacement link. */
  readonly criteria?: string | null;
  readonly request?: string | null;
  readonly missingInput?: true;
  /** The corrected files outside the judged list that reopen a verdict asking for changes. */
  readonly corrected?: readonly ReviewUnit[];
}

type Past = RoundWork & {
  readonly digest: string;
  readonly legacy?: boolean;
  /** Such a correction opened this round. */
  readonly reopened?: boolean;
  /** The last reviewed head landed on this target and is in the reviewed base. */
  readonly landed?: boolean;
};

export interface RoundBudget {
  readonly units: number;
  readonly inputsChanged?: true;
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

// Complete the links before discounting any work. A landed pull still connects
// replacements and still identifies any permission already spent.
function chargeable(work: RoundWork, entries: readonly Past[]) {
  if (!entries.some((entry) => entry.landed)) return entries;
  const completed = new Set<number>();
  for (const [number, rounds] of Map.groupBy(entries, (entry) => entry.pullRequest)) {
    const last = rounds.at(-1)!;
    if (number === work.pullRequest || !last.landed) continue;
    const paths = new Set(last.judged.map(({ path }) => path));
    const covered = rounds.every(
      (round) =>
        !round.legacy &&
        round.order === work.order &&
        round.judged.every(({ path }) => paths.has(path)),
    );
    if (covered) completed.add(number);
  }
  return entries.filter((entry) => !completed.has(entry.pullRequest));
}

/** Records are in append order, including those of replacement pull requests. */
export function roundBudget(work: RoundWork, records: readonly Past[]): RoundBudget {
  return roundUsage(work, records).budget;
}

/** Keep the count before the proposed review separate from the budget bound to a grant. */
export function roundUsage(work: RoundWork, records: readonly Past[]) {
  const { entries: history, links } = linked(work, records);
  const entries = chargeable(work, history);
  const linkedRounds = new Map<number, number>();
  let used = 0;
  let units = 1;
  let inputsChanged = false;
  let delta: string[] = [];
  for (const [i, item] of entries.entries()) {
    // Unchanged replacements share a unit. Attribute it only to the pull that opened it.
    const pull = item.pullRequest;
    if (units !== used && pull !== work.pullRequest)
      linkedRounds.set(pull, (linkedRounds.get(pull) ?? 0) + 1);
    used = units;
    const next = entries[i + 1];
    const after = next ?? work;
    inputsChanged =
      !!item.missingInput ||
      !!after.missingInput ||
      (item.criteria ?? null) !== (after.criteria ?? null) ||
      (item.request ?? null) !== (after.request ?? null);
    delta = changedUnits(item.judged, after.judged);
    if (!next && work.corrected)
      delta = [...new Set([...delta, ...work.corrected.map((unit) => unit.path)])].sort();
    if (delta.length > 0 || next?.reopened || inputsChanged) units++;
  }
  const budget: RoundBudget = {
    units,
    delta,
    links,
    ...(inputsChanged ? { inputsChanged: true as const } : {}),
    history: history.map((item) => item.digest),
  };
  return { used, budget, linkedRounds };
}
