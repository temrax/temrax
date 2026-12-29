// REQ-OBS-015. Select the deliveries once per side, then measure each column independently.
import { formatUsd } from '@temrax/pricing';
import type { Analysis } from './analysis.ts';
import { instant } from './event-content.ts';
import type { Boundary } from './process-events.ts';
import { TARGET_SECONDS } from './process-view.ts';
import type { DeliveryView } from './report.ts';

const WINDOW = 5;
const MINIMUM = 3;

interface Sample {
  readonly view: DeliveryView;
  readonly upperNano: bigint | null;
}

function order<T extends string | number | bigint>(a: T, b: T) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function median<T extends number | bigint, R>(
  samples: readonly Sample[],
  read: (sample: Sample) => T | null,
  midpoint: (a: T, b: T) => R,
) {
  const values = samples.map(read).filter((v): v is T => v !== null);
  const excluded = samples.length - values.length;
  if (values.length < MINIMUM) return { median: null, excluded };
  values.sort(order);
  const middle = Math.floor(values.length / 2);
  const left = values.length % 2 === 0 ? middle - 1 : middle;
  return { median: midpoint(values[left]!, values[middle]!), excluded };
}

// Four known amounts can put the midpoint halfway between two nano-USD values.
function middleUsd(a: bigint, b: bigint) {
  return formatUsd((a + b) / 2n) + ((a + b) % 2n === 0n ? '' : '5');
}

function side(rows: readonly Sample[]) {
  const measure = (read: (view: DeliveryView) => number | null) =>
    median(
      rows,
      (row) => read(row.view),
      (a, b) => (a + b) / 2,
    );
  return {
    deliveries: rows.map((row) => row.view.delivery),
    count: rows.length,
    tooFew: rows.length < MINIMUM,
    costUpperUsd: median(rows, (row) => row.upperNano, middleUsd),
    workingSeconds: measure(
      ({ process }) => (process.comparisonTimes ?? process).startWithoutOwnerSeconds,
    ),
    readySeconds: measure((row) => row.process.readyWithoutOwnerSeconds),
    reviewRounds: measure((row) => row.process.reviewRounds),
    reviewSharePpm: measure((row) => row.time.timeShares.review),
  };
}

function comparison(boundary: Boundary, before: Sample[], after: Sample[], overlapped: boolean) {
  const following = side(after);
  const ready = following.readySeconds.median;
  return {
    boundary,
    before: side(before),
    after: following,
    overlapped,
    aboveTarget: ready === null ? null : ready > TARGET_SECONDS,
  };
}

function samplesOf(
  analysis: Analysis,
  deliveries: readonly DeliveryView[],
  positions: ReadonlyMap<string, number>,
) {
  let classUnknown = 0;
  let large = 0;
  const ordered: (Sample & { position: number })[] = [];
  const timed: (Sample & { at: string; tie: number })[] = [];
  for (const [index, view] of deliveries.entries()) {
    const { processFacts, cost } = analysis.deliveries[index]!;
    const { atMerge, comparisonAt, mergedAt } = processFacts;
    if (!atMerge && !mergedAt && !comparisonAt) continue;
    if (!view.process.sizeClass) classUnknown++;
    else if (view.process.sizeClass === 'L') large++;
    else {
      const sample = { view, upperNano: view.cost.state === 'known' ? cost.maxNano : null };
      const position = atMerge ? positions.get(atMerge.commit) : undefined;
      if (position !== undefined) ordered.push({ ...sample, position });
      if (comparisonAt !== null)
        timed.push({
          ...sample,
          at: instant(comparisonAt),
          tie: position ?? positions.size + index,
        });
    }
  }
  ordered.sort((a, b) => a.position - b.position);
  timed.sort((a, b) => order(a.at, b.at) || a.tie - b.tie);
  return { ordered, timed, classUnknown, large };
}

export type ProcessComparisons = ReturnType<typeof compareProcesses>;

export function compareProcesses(
  analysis: Analysis,
  deliveries: readonly DeliveryView[],
  boundaries: readonly Boundary[],
) {
  const positions = new Map(analysis.mainLine.map((commit, index) => [commit, index]));
  const { ordered, timed, classUnknown, large } = samplesOf(analysis, deliveries, positions);
  const changes = boundaries
    .flatMap((boundary) => {
      if (boundary.kind !== 'change') return [];
      const position = positions.get(boundary.commit);
      return position === undefined ? [] : [{ boundary, position }];
    })
    .sort((a, b) => a.position - b.position);
  const windows = changes.map(({ boundary, position }) => {
    const before = ordered.filter((s) => s.position < position).slice(-WINDOW);
    const after = ordered.filter((s) => s.position > position).slice(0, WINDOW);
    const first = before[0]?.position ?? position;
    const last = after.at(-1)?.position ?? position;
    const overlapped = changes.some(
      (other) =>
        other.position !== position &&
        other.position >= first &&
        other.position <= last &&
        other.boundary.groups.some((name) => boundary.groups.includes(name)),
    );
    return comparison(boundary, before, after, overlapped);
  });
  const marks = boundaries
    .filter((b) => b.kind === 'mark')
    .sort((a, b) => order(instant(a.at), instant(b.at)) || order(a.name, b.name));
  for (const mark of marks) {
    const at = instant(mark.at);
    const before = timed.filter((s) => s.at < at).slice(-WINDOW);
    const after = timed.filter((s) => s.at > at).slice(0, WINDOW);
    windows.push(comparison(mark, before, after, false));
  }
  return {
    classUnknown,
    large,
    unplacedChanges: boundaries.length - windows.length,
    windows,
  };
}
