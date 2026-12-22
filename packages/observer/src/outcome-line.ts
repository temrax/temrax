// The one sentence a person reads after `temrax observe` (REQ-OBS-004): the cost of a verified
// outcome, or why it is unknown. Every figure comes from the report, and a gap is never zero.
import type { HistoryWindow } from './deliveries.ts';
import { cents, type FigureView, type ObservationReport, type OutcomeLevels } from './report.ts';

const changes = (count: number) => (count === 1 ? 'change' : 'changes');

function amountOf({ perDelivery, total }: FigureView): string | null {
  const min = perDelivery?.minUsd ?? null;
  const max = perDelivery?.maxUsd ?? null;
  const atLeast = min !== null && Number(min) > 0 ? cents(min, false) : null;
  if (total.method === 'lower' || max === null)
    return atLeast === null ? null : `at least ${atLeast} USD`;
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

function unknownReason(
  { deliveries, figures }: ObservationReport,
  historyWindow: HistoryWindow | null,
): string {
  if (deliveries.length === 0)
    return historyWindow?.truncated
      ? `No merged change was found on the main line since ${historyWindow.since.slice(0, 10)} (older history excluded; run with --all-history for full history).`
      : 'No merged change was found on the main line of this project. After a delivery, run `git fetch` first.';
  const suffix = historyWindow?.truncated
    ? ` (main-line history since ${historyWindow.since.slice(0, 10)}; earlier changes excluded — run with --all-history for full history)`
    : '';
  const verified = deliveries.filter((item) => item.state === 'checked');
  if (verified.length === 0)
    return `This computer holds no proof that everything the project requires was green for a merged change. \`temrax deliver\` stores that proof.${suffix}`;
  const them = `the verified ${changes(verified.length)}`;
  if (verified.some((item) => Object.keys(item.cost.gaps).length > 0))
    return `The usage recorded for ${them} has no known price or no token counts.${suffix}`;
  return figures.unattributed.valued > 0
    ? `Sessions of this project were found, but none can be tied to ${them}.${suffix}`
    : `No session of Claude Code, Codex or Antigravity on this computer belongs to ${them}.${suffix}`;
}

export function outcomeLine(
  report: ObservationReport,
  levels: OutcomeLevels,
  historyWindow: HistoryWindow | null = null,
): string {
  const figure = report.figures.costPerCheckedDelivery;
  const amount = figure.state === 'unknown' ? null : amountOf(figure);
  if (amount === null)
    return `Cost per verified outcome: unknown. ${unknownReason(report, historyWindow)}`;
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
      : figure.coverage.incomplete > 0
        ? ['part of the recorded data is missing']
        : []),
    ...(historyWindow?.truncated
      ? [
          `main-line history since ${historyWindow.since.slice(0, 10)}; earlier changes excluded — run with --all-history for full history`,
        ]
      : []),
  ];
  const over = `${counted.length} ${changes(counted.length)}`;
  const names = counted.map((item) => item.delivery);
  return `Cost per verified outcome: ${amount} over ${over}${proof(names, levels)} (${['estimate at API list prices', ...missing].join('; ')})`;
}
