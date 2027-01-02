// The one sentence a person reads after `temrax observe` (REQ-OBS-004): the cost of a verified
// outcome, or why it is unknown. Every figure comes from the report, and a gap is never zero.
import { formatUsd } from '@temrax/pricing';
import { cents, exact, type FigureView, type ObservationReport } from './report.ts';
import { isExplicitWithoutCriterion, type OutcomeProof } from './outcome-proof.ts';
import type { OutcomeLevel } from './deliveries.ts';

const NANO_SCALE = 1_000_000_000n;

function parseNano(usd: string): bigint {
  const [whole, fraction = ''] = usd.split('.') as [string, string?];
  return BigInt(whole) * NANO_SCALE + BigInt(fraction.padEnd(9, '0').slice(0, 9));
}

const changes = (count: number) => (count === 1 ? 'change' : 'changes');

type Bounds = Pick<FigureView, 'perDelivery'> & {
  readonly total: Pick<FigureView['total'], 'method'>;
};

function amountOf({ perDelivery, total }: Bounds): string | null {
  const min = perDelivery?.minUsd ?? null;
  const max = perDelivery?.maxUsd ?? null;
  const atLeast = min !== null && Number(min) > 0 ? cents(min, false) : null;
  if (total.method === 'lower' || max === null) {
    if (min === null || atLeast === null) return null;
    // An unknown upper bound can exceed a cent even when the known minimum does not.
    return `at least ${atLeast === '0.00' ? exact(min) : atLeast} USD`;
  }
  if (min === max)
    return Number(max) < 0.01 ? 'less than 0.01 USD' : `${Number(max).toFixed(2)} USD`;
  const atMost = cents(max, true);
  return atLeast === null || atLeast === '0.00'
    ? `up to ${atMost} USD`
    : `${atLeast} to ${atMost} USD`;
}

type Entry = ObservationReport['deliveries'][number];
type Evidence = ReadonlyMap<string, OutcomeProof | OutcomeLevel>;

/** A level from an older reader describes a check, never the proof for a landing. */
function proofOf(item: Entry, evidence: Evidence) {
  if (item.state !== 'checked') return undefined;
  const proof = evidence.get(item.delivery);
  return !proof || typeof proof === 'string' ? ({ state: 'earlier' } as const) : proof;
}

function mix(counted: readonly Entry[], proofs: Evidence) {
  let tested = 0,
    reviewed = 0;
  for (const item of counted) {
    const proof = proofOf(item, proofs);
    if (proof?.state !== 'verified') continue;
    if (proof.check === 'tests') tested++;
    if (proof.check === 'tests + review') reviewed++;
  }
  const none = counted.length - tested - reviewed;
  if (tested === counted.length) return ' checked by tests';
  if (reviewed === counted.length) return ' checked by tests and a second model';
  if (none === counted.length) return ' with no test involved';
  return (
    ' (' +
    [
      ...(tested ? [tested + ' checked by tests'] : []),
      ...(reviewed
        ? [reviewed + (tested ? ' by' : ' checked by') + ' tests and a second model']
        : []),
      ...(none ? [none + ' with no test involved'] : []),
    ].join(', ') +
    ')'
  );
}

export interface OutcomeLineContext {
  readonly proofsSince?: string | null;
  /** A non-GitHub project has verified commit(s) on the main line without a 1.3 or later merge decision. */
  readonly unrecordedDirectDeliveries?: boolean;
  /** The main line names results that no proof on this computer holds. */
  readonly unrecordedResults?: boolean;
}

export const unrecordedSentence =
  'This computer holds no record of results that the main line names, for example of deliveries made on another computer.';

function unknownReason(
  { deliveries, figures }: ObservationReport,
  verified: readonly Entry[],
  context?: OutcomeLineContext,
): string {
  if (deliveries.every((item) => item.reasons.includes('merge_unknown')))
    return context?.unrecordedDirectDeliveries
      ? 'Deliveries made with Temrax 1.2 outside GitHub cannot be counted. Your first delivery with this version will be counted.'
      : context?.unrecordedResults
        ? unrecordedSentence
        : 'No merged change was found on the main line of this project. After a delivery, run `git fetch` first.';
  if (verified.length === 0) {
    const said = deliveries.some((item) => item.state === 'checked')
      ? 'No change has landed Verified yet.'
      : 'This computer holds no proof that everything the project requires was green for a merged change. `temrax deliver` stores that proof.';
    return context?.unrecordedResults ? `${said} ${unrecordedSentence}` : said;
  }
  const them = `the verified ${changes(verified.length)}`;
  if (isPartlyPriced(verified))
    return `The usage recorded for ${them} has no known price or no token counts.`;
  return figures.unattributed.valued > 0
    ? `Sessions of this project were found, but none can be tied to ${them}.`
    : `No session of Claude Code, Codex or Antigravity on this computer belongs to ${them}.`;
}

/** Sum only members of this group. Open bounds stay open (matching `sumValuations`), and division rounds outward. */
function price(rows: readonly Entry[], divisor = 1) {
  if (!rows.length) return null;
  const by = BigInt(divisor);
  const divide = (amounts: readonly (string | null)[], up: boolean) => {
    if (amounts.includes(null)) return null;
    const sum = amounts.reduce((all, value) => all + parseNano(value!), 0n);
    return formatUsd(up ? (sum + by - 1n) / by : sum / by);
  };
  const method = rows.some(({ cost }) => cost.method === 'lower' || cost.maxUsd === null)
    ? 'lower'
    : rows.some(({ cost }) => cost.method === 'upper' || cost.minUsd === null)
      ? 'upper'
      : 'interval';
  if (method === 'lower') {
    const known = rows.map(({ cost }) => (cost.method === 'upper' ? null : cost.minUsd));
    const minUsd = known.some((value) => value !== null)
      ? divide(
          known.map((value) => value ?? '0'),
          false,
        )
      : null;
    return amountOf({ perDelivery: { minUsd, maxUsd: null }, total: { method } });
  }
  return amountOf({
    perDelivery: {
      minUsd:
        method === 'upper'
          ? null
          : divide(
              rows.map(({ cost }) => cost.minUsd),
              false,
            ),
      maxUsd: divide(
        rows.map(({ cost }) => cost.maxUsd),
        true,
      ),
    },
    total: { method },
  });
}

/** As in the report, where an amount with a call without a price or token counts is `partial`. */
const isPartlyPriced = (rows: readonly Entry[]) =>
  rows.some(({ cost }) => Object.keys(cost.gaps).length > 0);
const partialOf = (rows: readonly Entry[]) => (isPartlyPriced(rows) ? ' (partial)' : '');

/** Whether a record is missing that could hold a cost. An unknown time touches no amount. */
const lacksCostData = ({ coverage }: ObservationReport['deliveries'][number]) =>
  !Object.values(coverage.sources).every(Boolean) ||
  [coverage.gapEvents, coverage.sessionGapEvents]
    .flatMap((gaps) => Object.keys(gaps))
    .some((gap) => !gap.startsWith('time/'));

/** A merged delivery that passed all checks with an explicit `Criterion none: <reason>` (e.g. a plan). */
function isWithoutCriterion(proof: ReturnType<typeof proofOf>): boolean {
  return isExplicitWithoutCriterion(proof);
}

function spentWithout(lost: readonly Entry[], more: string) {
  const amount = price(lost.filter(({ cost }) => cost.valued > 0));
  if (!amount) return '';
  const said = `${amount}${more}${partialOf(lost)} went into ${lost.length} ${changes(lost.length)} that did not land verified.`;
  return said[0]!.toUpperCase() + said.slice(1);
}

function spentWithoutCriterion(
  withoutCriterion: readonly Entry[],
  planned: readonly Entry[],
  more: string,
): { readonly text: string; readonly priced: boolean } {
  const total = withoutCriterion.length;
  if (!total) return { text: '', priced: false };
  const amount = price(planned);
  if (!amount)
    return {
      text: `${total} ${changes(total)} without a criterion (cost unknown).`,
      priced: false,
    };
  const unpriced = total - planned.length;
  const said =
    unpriced > 0
      ? `${amount}${more}${partialOf(planned)} went into ${planned.length} of ${total} ${changes(total)} without a criterion (cost unknown for ${unpriced}).`
      : `${amount}${more}${partialOf(planned)} went into ${total} ${changes(total)} without a criterion.`;
  return { text: said[0]!.toUpperCase() + said.slice(1), priced: true };
}

function earlierLine(
  earlier: readonly Entry[],
  hasVerified: boolean,
  since: string | null | undefined,
) {
  const count = earlier.length;
  if (!count) return '';
  if (hasVerified)
    return `${count} earlier ${changes(count)} ${count === 1 ? 'is' : 'are'} not in this figure.`;
  const priced = earlier.filter((item) => item.cost.valued > 0);
  const amount = price(priced, priced.length);
  const figure = amount
    ? `${amount}${partialOf(priced)} over ${priced.length} ${changes(priced.length)}`
    : 'unknown';
  return `Cost per change with passed checks${since ? ' before 1.6' : ''}: ${figure}.`;
}

export function outcomeLine(
  report: ObservationReport,
  proofs: Evidence,
  context?: OutcomeLineContext,
): string {
  const groups = Map.groupBy(report.deliveries, (item) => proofOf(item, proofs)?.state);
  const verified = groups.get('verified') ?? [];
  const earlier = groups.get('earlier') ?? [];
  const open = groups.get('open') ?? [];
  const withoutCriterion = open.filter((item) => isWithoutCriterion(proofOf(item, proofs)));
  const openUnverified = open.filter((item) => !isWithoutCriterion(proofOf(item, proofs)));
  const planned = withoutCriterion.filter((item) => item.cost.valued > 0);
  const lost = [...openUnverified, ...(groups.get(undefined) ?? [])].filter(
    (item) => item.cost.valued > 0 || isPartlyPriced([item]),
  );
  const counted = verified.filter((item) => item.cost.valued > 0);
  const amount = price(counted, counted.length);
  const result =
    amount === null
      ? 'unknown. ' + unknownReason(report, verified, context)
      : costLine(verified, counted, proofs, amount);
  const pending =
    !verified.length && openUnverified.length
      ? `${openUnverified.length} ${changes(openUnverified.length)} passed ${openUnverified.length === 1 ? 'its' : 'their'} checks with the proof open.`
      : '';
  const plannedSentence = spentWithoutCriterion(
    withoutCriterion,
    planned,
    amount === null ? '' : ' more',
  );
  const lostLine = spentWithout(lost, amount === null && !plannedSentence.priced ? '' : ' more');
  return [
    'Cost per verified outcome: ' + result,
    pending,
    plannedSentence.text,
    lostLine,
    earlierLine(earlier, verified.length > 0, context?.proofsSince),
  ]
    .filter(Boolean)
    .join(' ');
}

/** One line naming responses of multi-project sessions that could not be assigned to this project. */
export function undecidableLine(report: Pick<ObservationReport, 'figures'>): string | null {
  const count = report.figures.undecidableSharedUsage ?? 0;
  if (count === 0) return null;
  return `Not counted: ${count} ${count === 1 ? 'response' : 'responses'} from sessions used in other projects could not be assigned to this project.`;
}

function costLine(
  verified: readonly Entry[],
  counted: readonly Entry[],
  proofs: Evidence,
  amount: string,
): string {
  const left = verified.length - counted.length;
  // Reviews, QA and other checks alone have a known cost where the writer's client gives no token
  // counts.
  const unwritten = counted.filter(
    ({ costByPart: { worker, architect } }) => !worker?.valued && !architect?.valued,
  ).length;
  const missing = [
    ...(left > 0 ? [`the cost of ${left} more verified ${changes(left)} is unknown`] : []),
    ...(unwritten > 0 ? [`the cost of writing ${unwritten} ${changes(unwritten)} is unknown`] : []),
    ...(isPartlyPriced(counted)
      ? ['part of the usage has no known price or no token counts']
      : verified.some(lacksCostData)
        ? ['part of the recorded data is missing']
        : []),
  ];
  const over = `${counted.length} ${changes(counted.length)}`;
  return (
    amount +
    ' over ' +
    over +
    mix(counted, proofs) +
    ' (' +
    ['estimate at API list prices', ...missing].join('; ') +
    ').'
  );
}
