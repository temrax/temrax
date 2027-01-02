// The journal's checked state is about the project rules. The human-facing verdict needs
// the local evidence from every landing of the change as well.
import type { DeliveryMerge, OutcomeLevel } from './deliveries.ts';
import type { LandingProof, OpenLanding, ProofRecord } from './landing-proof.ts';

export type Check = OutcomeLevel | 'no test';
export type OutcomeProof<P extends ProofRecord = ProofRecord> =
  | { readonly state: 'verified'; readonly check: Check; readonly record: P }
  | { readonly state: 'open'; readonly reason: OpenLanding; readonly record: P | null }
  | { readonly state: 'earlier'; readonly check: OutcomeLevel | null };

interface OutcomeFacts {
  readonly delivery: string;
  readonly checked: boolean;
  readonly level?: OutcomeLevel;
  readonly merges: readonly DeliveryMerge[];
}

function checkOf(record: ProofRecord): Check {
  if (!record.criteria.some((item) => item.state === 'proven' && item.by === 'test'))
    return 'no test';
  return record.review === null ? 'tests' : 'tests + review';
}

export function isExplicitWithoutCriterion(
  proof:
    | LandingProof<ProofRecord>
    | OutcomeProof<ProofRecord>
    | { readonly state: 'earlier' }
    | undefined,
): boolean {
  return (
    proof?.state === 'open' &&
    proof.reason === 'no_criteria' &&
    typeof proof.record?.none === 'string' &&
    proof.record.none.trim().length > 0 &&
    proof.record.review?.request !== false
  );
}

function together<P extends ProofRecord>(
  { level, merges }: OutcomeFacts,
  proofs: ReadonlyMap<string, LandingProof<P>>,
  since: number,
): OutcomeProof<P> {
  let last: P | undefined;
  let missing = false;
  let earlier = false;
  let withoutCriterion: (OutcomeProof<P> & { readonly state: 'open' }) | undefined;
  let allWithoutCriterion = merges.length > 0;
  for (const merge of merges) {
    const proof = proofs.get(merge.commit);
    if (isExplicitWithoutCriterion(proof)) {
      withoutCriterion ??= proof as OutcomeProof<P> & { readonly state: 'open' };
      continue;
    }
    allWithoutCriterion = false;
    if (proof?.state === 'open') return proof;
    if (proof) last = proof.record;
    else if (Date.parse(merge.mergedAt) >= since) missing = true;
    else earlier = true;
  }
  if (missing) return { state: 'open', reason: 'no_record', record: null };
  if (withoutCriterion) {
    if (allWithoutCriterion) return withoutCriterion;
    // Mixed with verified or earlier landings: never classify the whole delivery as Criterion none.
    return {
      state: 'open',
      reason: 'no_criteria',
      record: withoutCriterion.record ? { ...withoutCriterion.record, none: null } : null,
    };
  }
  if (earlier || !last) return { state: 'earlier', check: level ?? null };
  return { state: 'verified', check: checkOf(last), record: last };
}

/** Merges are in main-line order. A checked change with no proof predating the store keeps its figures. */
export function outcomeProofs<P extends ProofRecord>(
  deliveries: readonly OutcomeFacts[],
  landingProofs: ReadonlyMap<string, LandingProof<P>>,
  since: string | null,
): ReadonlyMap<string, OutcomeProof<P>> {
  const answers = new Map<string, OutcomeProof<P>>();
  const start = since === null ? Infinity : Date.parse(since);
  for (const item of deliveries) {
    if (item.checked) answers.set(item.delivery, together(item, landingProofs, start));
  }
  return answers;
}
