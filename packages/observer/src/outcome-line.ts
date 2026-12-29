// The one sentence a person reads after `temrax observe` (REQ-OBS-004): the cost of a verified
// outcome, or why it is unknown. Every figure comes from the report, and a gap is never zero.
import {
  cents,
  exact,
  type FigureView,
  type ObservationReport,
  type OutcomeLevels,
} from './report.ts';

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

/** What was green for the counted changes, when a stored merge decision shows it for each. */
function proof(counted: readonly string[], levels: OutcomeLevels): string {
  const reviewed = counted.filter((name) => levels.get(name) === 'tests + review').length;
  const tested = counted.filter((name) => levels.get(name) === 'tests').length;
  if (reviewed + tested !== counted.length) return '';
  if (reviewed === 0) return ' verified by tests';
  return tested === 0
    ? ' verified by tests and review'
    : ` (${tested} verified by tests, ${reviewed} by tests and review)`;
}

export interface OutcomeLineContext {
  /** A non-GitHub project has verified commit(s) already on the main line without a 1.3 or later merge decision. */
  readonly unrecordedDirectDeliveries?: boolean;
}

function unknownReason(
  { deliveries, figures }: ObservationReport,
  context?: OutcomeLineContext,
): string {
  if (deliveries.every((item) => item.reasons.includes('merge_unknown')))
    return context?.unrecordedDirectDeliveries
      ? 'Deliveries made with Temrax 1.2 outside GitHub cannot be counted. Your first delivery with this version will be counted.'
      : 'No merged change was found on the main line of this project. After a delivery, run `git fetch` first.';
  const verified = deliveries.filter((item) => item.state === 'checked');
  if (verified.length === 0)
    return 'This computer holds no proof that everything the project requires was green for a merged change. `temrax deliver` stores that proof.';
  const them = `the verified ${changes(verified.length)}`;
  if (verified.some((item) => Object.keys(item.cost.gaps).length > 0))
    return `The usage recorded for ${them} has no known price or no token counts.`;
  return figures.unattributed.valued > 0
    ? `Sessions of this project were found, but none can be tied to ${them}.`
    : `No session of Claude Code, Codex or Antigravity on this computer belongs to ${them}.`;
}

/** Whether a record is missing that could hold a cost. An unknown time touches no amount. */
const lacksCostData = ({ coverage }: ObservationReport['deliveries'][number]) =>
  !Object.values(coverage.sources).every(Boolean) ||
  [coverage.gapEvents, coverage.sessionGapEvents]
    .flatMap((gaps) => Object.keys(gaps))
    .some((gap) => !gap.startsWith('time/'));

/**
 * What went into changes that did not land verified. The cost of a verified one does not hold it. The page
 * adds the work of no change to it, so it has other words there.
 */
function spentWithout({ deliveries }: ObservationReport, more: string): string {
  const lost = deliveries.filter((item) => item.state !== 'checked' && item.cost.valued > 0);
  if (lost.length === 0) return '';
  const sum = (ends: readonly (string | null)[]) =>
    ends.includes(null) ? null : ends.reduce((all, end) => all + Number(end), 0).toFixed(9);
  const amount = amountOf({
    perDelivery: {
      minUsd: sum(lost.map(({ cost }) => cost.minUsd ?? '0')),
      maxUsd: sum(lost.map(({ cost }) => cost.maxUsd)),
    },
    total: { method: lost.some(({ cost }) => cost.method === 'lower') ? 'lower' : 'interval' },
  });
  if (amount === null) return '';
  const said = `${amount}${more} went into ${lost.length} ${changes(lost.length)} that did not land verified.`;
  return said[0]!.toUpperCase() + said.slice(1);
}

export function outcomeLine(
  report: ObservationReport,
  levels: OutcomeLevels,
  context?: OutcomeLineContext,
): string {
  const { costPerCheckedDelivery: figure } = report.figures;
  const amount = figure.state === 'unknown' ? null : amountOf(figure);
  const line = costLine(report, levels, amount, context);
  const spent = spentWithout(report, amount === null ? '' : ' more');
  return spent === '' ? line : `${line.replace(/\.$/u, '')}. ${spent}`;
}

/** One line naming responses of multi-project sessions that could not be assigned to this project. */
export function undecidableLine(report: Pick<ObservationReport, 'figures'>): string | null {
  const count = report.figures.undecidableSharedUsage ?? 0;
  if (count === 0) return null;
  return `Not counted: ${count} ${count === 1 ? 'response' : 'responses'} from sessions used in other projects could not be assigned to this project.`;
}

function costLine(
  report: ObservationReport,
  levels: OutcomeLevels,
  amount: string | null,
  context?: OutcomeLineContext,
): string {
  const figure = report.figures.costPerCheckedDelivery;
  if (amount === null)
    return `Cost per verified outcome: unknown. ${unknownReason(report, context)}`;
  const verified = report.deliveries.filter((item) => item.state === 'checked');
  const counted = verified.filter((item) => item.cost.valued > 0);
  const left = verified.length - counted.length;
  // Reviews, QA and other checks alone have a known cost where the writer's client gives no token
  // counts.
  const unwritten = counted.filter(
    ({ costByPart: { worker, architect } }) => !worker?.valued && !architect?.valued,
  ).length;
  const missing = [
    ...(left > 0 ? [`the cost of ${left} more verified ${changes(left)} is unknown`] : []),
    ...(unwritten > 0 ? [`the cost of writing ${unwritten} ${changes(unwritten)} is unknown`] : []),
    ...(Object.keys(figure.total.gaps).length > 0
      ? ['part of the usage has no known price or no token counts']
      : verified.some(lacksCostData)
        ? ['part of the recorded data is missing']
        : []),
  ];
  const over = `${counted.length} ${changes(counted.length)}`;
  const names = counted.map((item) => item.delivery);
  return `Cost per verified outcome: ${amount} over ${over}${proof(names, levels)} (${['estimate at API list prices', ...missing].join('; ')})`;
}
