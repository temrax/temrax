// Compact headline summary for the Overview area (`#/overview`). Derived once from `CostModel`
// with the exact same selection, completeness and minimum-sample rules as `figures.js`, holding
// zero per-outcome detail arrays so `temrax ui` can render Overview immediately.
import type { Amount, CostModel, Outcome } from './cost-model.ts';

export interface OverviewAmount {
  readonly valued: number;
  readonly method: 'exact' | 'interval' | 'upper' | 'lower' | null;
  readonly min: string | null;
  readonly max: string | null;
  readonly sure: boolean;
}

export interface RedLandedOutcome {
  readonly id: string;
  readonly pullRequest: number | null;
}

export interface OverviewSummary {
  readonly hasDeliveries: boolean;
  readonly outcomeCount: number;
  readonly previous: boolean;
  readonly proofsStarted: boolean;
  readonly verified: number;
  readonly landed: number;
  readonly proofOpen: number;
  readonly oldCount: number;
  readonly refused: number;
  readonly open: number;
  readonly allIn: OverviewAmount | null;
  readonly medianSeconds: number | null;
  readonly medianCount: number;
  readonly reviewedCount: number;
  readonly askedForChangesCount: number;
  /** Percentage (0–100) when at least 3 reviewed outcomes exist; `null` below 3. */
  readonly askedForChangesShare: number | null;
  /** Landed changes with failed pre-merge tests and no strictly later green landed test run. */
  readonly redLanded: readonly RedLandedOutcome[];
}

const MINIMUM = 3;

const roleOf = ({ role, name }: { readonly role: string; readonly name: string | null }) =>
  role === 'other' ? (name ?? role) : role;

const mayLackReviews = ({ work, reviewsKept }: Outcome) =>
  !reviewsKept && work.some(({ role }) => role === 'review');

function openRoles(outcome: Outcome): readonly string[] {
  const { work, absence, demanded, implementer } = outcome;
  const without = (['implementer', 'qa', 'review'] as const).filter(
    (role) =>
      !work.some((entry) => entry.role === role) &&
      (role === 'implementer' ? implementer !== 'unused' : absence[role] !== 'unused'),
  );
  const open = work
    .filter(
      (entry) => entry.cost === null || (entry.priced > 0 && entry.priced < (entry.runs ?? 0)),
    )
    .map(roleOf);
  const more = mayLackReviews(outcome) ? ['review'] : [];
  return [...new Set([...open, ...without, ...more, ...demanded.map(roleOf)])];
}

function isMeasured(outcome: Outcome): boolean {
  if (outcome.cost.valued === 0) return false;
  const gaps = Object.keys(outcome.cost.gaps).length + openRoles(outcome).length;
  return outcome.complete && gaps === 0;
}

function totalOf(amounts: readonly Amount[], sure: boolean) {
  const count = (key: 'valued' | 'upper' | 'lower') =>
    amounts.reduce((sum, amount) => sum + amount[key], 0);
  const add = (key: 'min' | 'max') =>
    amounts.reduce((sum, amount) => sum + BigInt(amount[key]), 0n);
  const valued = count('valued');
  let method: OverviewAmount['method'] = amounts.some((amount) => amount.interval)
    ? 'interval'
    : 'exact';
  if (count('upper') > 0) method = 'upper';
  if (count('lower') > 0) method = 'lower';
  if (valued === 0) method = null;
  return {
    valued,
    method,
    min: method === null || method === 'upper' ? null : add('min'),
    max: method === null || method === 'lower' ? null : add('max'),
    sure,
  };
}

function perOutcome(
  total: ReturnType<typeof totalOf>,
  verifiedCount: number,
): OverviewAmount | null {
  if (verifiedCount === 0) return null;
  const by = BigInt(verifiedCount);
  const min = total.min === null ? null : total.min / by;
  const max = total.max === null ? null : (total.max + by - 1n) / by;
  return {
    valued: total.valued,
    method: total.method,
    min: min === null ? null : String(min),
    max: max === null ? null : String(max),
    sure: total.sure,
  };
}

const comparisonTime = ({ comparisonSeconds, startToLandedSeconds }: Outcome): number | null =>
  comparisonSeconds === undefined ? startToLandedSeconds : comparisonSeconds;

function medianOf(values: readonly (number | null)[]): {
  readonly count: number;
  readonly value: number | null;
} {
  const known = values.filter((value): value is number => value !== null).sort((a, b) => a - b);
  if (known.length < MINIMUM) return { count: known.length, value: null };
  const middle = known.length >> 1;
  const value = known.length % 2 === 1 ? known[middle]! : (known[middle - 1]! + known[middle]!) / 2;
  return { count: known.length, value };
}

function finishedReviews(outcome: Outcome) {
  const finished = outcome.evidence.reviews.filter((item) => item.status === 'finished');
  return finished.length === 0 ? null : finished;
}

const countedOutcome = (item: Outcome) => item.state === 'verified' || item.state === 'earlier';

const VERIFY_FAILURE = new Set([
  'verification_missing',
  'verification_order_unknown',
  'verification_not_green',
]);

function landedTestsPassed(item: Outcome): boolean {
  if (item.landedAt === null || item.level === 'no test') return false;
  if (item.reasons.some((reason) => VERIFY_FAILURE.has(reason))) return false;
  return (
    item.state === 'verified' ||
    item.state === 'proof_open' ||
    item.state === 'earlier' ||
    item.queued ||
    item.evidence.verification.some((run) => run.status === 'passed')
  );
}

/**
 * Landed changes whose last test run before the merge was not green, still unresolved because no
 * strictly later landed change proved passing tests on the main branch. Newest first.
 */
function redLandedOf(items: readonly Outcome[]): readonly RedLandedOutcome[] {
  let latestGreen = -Infinity;
  for (const item of items) {
    if (!landedTestsPassed(item)) continue;
    const at = Date.parse(item.landedAt!);
    if (Number.isFinite(at) && at > latestGreen) latestGreen = at;
  }
  return items
    .filter((item) => {
      if (item.landedAt === null || !item.reasons.includes('verification_not_green')) return false;
      const at = Date.parse(item.landedAt);
      return !Number.isFinite(at) || at >= latestGreen;
    })
    .sort((a, b) => {
      const ta = Date.parse(a.landedAt!);
      const tb = Date.parse(b.landedAt!);
      if (Number.isFinite(ta) && Number.isFinite(tb) && tb !== ta) return tb - ta;
      return b.id.localeCompare(a.id);
    })
    .map(({ id, pullRequest }) => ({ id, pullRequest }));
}

/** Keep the old figures only while the selection has no change under the new rule. */
function figureSelection(items: readonly Outcome[], proofsStarted: boolean | undefined) {
  const earlier = items.filter((item) => item.state === 'earlier');
  const current = items.filter((item) => item.state !== 'earlier');
  const legacy =
    earlier.length > 0 &&
    proofsStarted === false &&
    !current.some((item) => item.state === 'verified' || item.state === 'proof_open');
  const previous = earlier.length > 0 && (legacy || current.length === 0);
  const outcomes = legacy ? items : previous ? earlier : current;
  return { outcomes, previous, legacy, oldCount: earlier.length };
}

/** Builds the compact headline summary for Overview from one `CostModel`. */
export function overviewSummary(cost: CostModel | null): OverviewSummary | null {
  if (cost === null) return null;
  const items = cost.outcomes;
  if (items.length === 0) {
    return {
      hasDeliveries: false,
      outcomeCount: 0,
      previous: false,
      proofsStarted: Boolean(cost.proofsStarted),
      verified: 0,
      landed: 0,
      proofOpen: 0,
      oldCount: 0,
      refused: 0,
      open: 0,
      allIn: null,
      medianSeconds: null,
      medianCount: 0,
      reviewedCount: 0,
      askedForChangesCount: 0,
      askedForChangesShare: null,
      redLanded: [],
    };
  }
  const { outcomes, previous, oldCount } = figureSelection(items, cost.proofsStarted);
  const landed = outcomes.filter((item) => item.landedAt !== null);
  const verified = outcomes.filter(countedOutcome);
  const total = totalOf(
    outcomes.map((item) => item.cost),
    outcomes.every(isMeasured),
  );
  const verifiedTime = medianOf(verified.map(comparisonTime));
  const landedTime = medianOf(landed.map(comparisonTime));
  const medianSeconds = verifiedTime.value ?? landedTime.value;
  const medianCount = verifiedTime.value !== null ? verifiedTime.count : landedTime.count;
  const reviewedLanded = landed.filter((item) => finishedReviews(item) !== null);
  const reviewedCount = reviewedLanded.length;
  const askedForChangesCount = reviewedLanded.filter(
    (item) => !finishedReviews(item)!.every((review) => review.verdict === 'approve'),
  ).length;
  const askedForChangesShare =
    reviewedCount >= MINIMUM ? Math.round((askedForChangesCount / reviewedCount) * 100) : null;

  return {
    hasDeliveries: true,
    outcomeCount: outcomes.length,
    previous,
    proofsStarted: Boolean(cost.proofsStarted),
    verified: verified.length,
    landed: landed.length,
    proofOpen: outcomes.filter((item) => item.state === 'proof_open').length,
    oldCount,
    refused: outcomes.filter((item) => item.state === 'refused').length,
    open: outcomes.filter((item) => item.state === 'open').length,
    allIn: perOutcome(total, verified.length),
    medianSeconds,
    medianCount,
    reviewedCount,
    askedForChangesCount,
    askedForChangesShare,
    redLanded: redLandedOf(items),
  };
}
