// A landing can have the same tree as a change that was handed over and then amended.
// Only a witnessed head connects the proof to the criteria of the change that actually landed.
import { namespaceFolder, ObservationPathError, type StreamLayout } from './layout.ts';
import { fullId } from './local-git.ts';
import { memoryFile } from './memory-file.ts';
import type { DeliveryFacts } from './predicates.ts';
import type { DeliveryMerge } from './deliveries.ts';
import { readEvents } from './event-content.ts';
import type { EntryReader } from './journal.ts';
import { withQueueDecisions } from './queue-decisions.ts';

/** Only the facts the observer needs. The caller reads and retains the complete local record. */
export interface ProofRecord {
  readonly subject: { readonly base: string; readonly tree: string; readonly head: string };
  readonly verify: string;
  readonly review: { readonly request: boolean } | null;
  readonly unreadable: number;
  readonly criteria: readonly {
    readonly state: 'proven' | 'open' | 'dropped';
    readonly by: 'test' | 'check' | 'file' | null;
  }[];
  /** Reason given with `Criterion none: <reason>` when a landed change intentionally names no criterion. */
  readonly none?: string | null;
}

export type OpenLanding =
  | 'no_criteria'
  | 'criteria_open'
  | 'review_without_request'
  | 'other_base'
  | 'other_head'
  | 'head_unknown'
  | 'no_record'
  | 'records_unreadable';

export type LandingProof<P extends ProofRecord = ProofRecord> =
  | { readonly state: 'verified'; readonly record: P }
  | { readonly state: 'open'; readonly reason: OpenLanding; readonly record: P | null };

export interface ProofFacts<P extends ProofRecord = ProofRecord> {
  readonly proofs: readonly P[];
  readonly unreadable: boolean;
  /** When the first proof entered the store of this clone. */
  readonly since: string | null;
  /** Witnessed heads keyed by the landed commit. */
  readonly heads: ReadonlyMap<string, string>;
  /** For platform witnesses, which commits precede the last and first rewritten work. */
  readonly rewrites?: ReadonlyMap<string, { parent: string; base: string }>;
}

export interface ProofCounts {
  readonly proven: number;
  readonly open: number;
  readonly unreadable: number;
  readonly request: boolean | null;
}

/** What is missing for Verified. The one rule, for a proof of this computer and for a shared result. */
export function openBecause({ proven, open, unreadable, request }: ProofCounts) {
  if (unreadable > 0 || open > 0) return 'criteria_open';
  if (proven === 0) return 'no_criteria';
  if (request === false) return 'review_without_request';
  return null;
}

function missing({ criteria, unreadable, review }: ProofRecord): OpenLanding | null {
  const count = (state: ProofRecord['criteria'][number]['state']) =>
    criteria.filter((item) => item.state === state).length;
  return openBecause({
    proven: count('proven'),
    open: count('open'),
    unreadable,
    request: review?.request ?? null,
  });
}

/** A missing proof says nothing about changes that predate the local store. */
export function landingProof<P extends ProofRecord>(
  merge: DeliveryMerge,
  facts: ProofFacts<P>,
): LandingProof<P> | null {
  const { commit, decision, tree } = merge;
  const head = decision?.head === commit ? commit : facts.heads.get(commit);
  // A manual squash can keep both the branch head and its tree after the base moved.
  const base = decision?.base ?? merge.base;
  if (head && base) {
    const rewrite = facts.rewrites?.get(commit);
    if (rewrite && rewrite.base !== base)
      return { state: 'open', reason: 'other_base', record: null };
    const matching = facts.proofs.filter((record) => record.subject.head === head);
    if (matching.length && matching.every((record) => record.subject.base !== base))
      return { state: 'open', reason: 'other_base', record: null };
  }
  if (!decision) return null;
  let verified: P | null = null;
  let otherHead = false;
  let sameHead = false;
  for (const record of facts.proofs) {
    if (record.subject.tree !== tree) continue;
    if (record.subject.head !== head) {
      otherHead = true;
      continue;
    }
    sameHead = true;
    if (record.subject.base !== decision.base) continue;
    if (decision.verify !== null && record.verify !== decision.verify) continue;
    const reason = missing(record);
    if (reason !== null) return { state: 'open', reason, record };
    verified ??= record;
  }
  if (verified) return { state: 'verified', record: verified };
  if (facts.since === null || Date.parse(merge.mergedAt) < Date.parse(facts.since)) return null;
  const reason = facts.unreadable
    ? 'records_unreadable'
    : head === undefined
      ? 'head_unknown'
      : otherHead && !sameHead
        ? 'other_head'
        : 'no_record';
  return { state: 'open', reason, record: null };
}

/** An unavailable memory costs a squash its witness. Git still speaks for a merge commit. */
export function landedHeadMemory(layout: StreamLayout) {
  const file = (create: boolean) =>
    memoryFile(namespaceFolder(layout, layout.streamLevels, create), 'landed-heads.json');
  return {
    read(): ReadonlyMap<string, string> {
      const result = new Map<string, string>();
      try {
        const value = file(false).read() as
          { schemaVersion?: unknown; heads?: unknown } | undefined;
        if (value?.schemaVersion !== 1 || !Array.isArray(value.heads)) return result;
        for (const entry of value.heads) {
          if (!Array.isArray(entry) || entry.length !== 2) continue;
          const [commit, head] = entry;
          if (
            typeof commit === 'string' &&
            typeof head === 'string' &&
            fullId.test(commit) &&
            fullId.test(head) &&
            commit.length === head.length
          )
            result.set(commit, head);
        }
      } catch (error) {
        if (!(error instanceof ObservationPathError)) throw error;
      }
      return result;
    },
    keep(heads: ReadonlyMap<string, string>): void {
      try {
        file(true).keep({ schemaVersion: 1, heads: [...heads] });
      } catch (error) {
        if (!(error instanceof ObservationPathError)) throw error;
      }
    },
  };
}

/** Index the proofs once. Most changes need only their own tree's records. */
export function proofsByLanding<P extends ProofRecord>(
  deliveries: readonly DeliveryFacts[],
  facts: ProofFacts<P>,
  lines: readonly string[] = [],
  readEntry?: EntryReader,
): ReadonlyMap<string, LandingProof<P>> {
  const result = new Map<string, LandingProof<P>>();
  if (facts.since === null && !facts.proofs.length) return result;
  const byTree = Map.groupBy(facts.proofs, (record) => record.subject.tree);
  const byHead = Map.groupBy(facts.proofs, (record) => record.subject.head);
  // Use the same deduplicated journal entries as the analysis. Queue decisions need no usage or timing calculations.
  const undecided = deliveries.some((item) =>
    item.merges.some((merge) => !merge.decision && merge.pullRequest !== null),
  );
  const decided = undecided
    ? withQueueDecisions(deliveries, readEvents(lines, undefined, undefined, readEntry).events)
    : deliveries;
  for (const { merges } of decided)
    for (const merge of merges) {
      const head = facts.heads.get(merge.commit);
      const records = !merge.decision && head ? byHead.get(head) : byTree.get(merge.tree);
      const proof = landingProof(merge, { ...facts, proofs: records ?? [] });
      if (proof !== null) result.set(merge.commit, proof);
    }
  return result;
}
