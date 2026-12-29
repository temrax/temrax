import { timingPhases, type PhaseTimes, type TimingReport } from '@temrax/schema/observer-event';
import type { ProcessView } from './process-view.ts';
import type { ProcessComparisons } from './process-comparisons.ts';
import type { ProcessState } from './process-state.ts';

const id = (value: string | null) => `\`${value ?? 'unknown'}\``;
const count = (value: number | null) => value ?? id(null);
const seconds = (value: number | null) => (value === null ? id(null) : `${value} s`);

function breakdown(values: Readonly<Record<string, number>> | null, unit = '') {
  if (!values) return id(null);
  return Object.entries(values)
    .map(([name, n]) => `${id(name)} ${n}${unit}`)
    .join(', ');
}

function state(view: ProcessState | null) {
  if (!view) return id(null);
  return [
    id(view.commit),
    ...Object.entries(view.groups).map(([name, digest]) => `${id(name)} ${id(digest)}`),
  ].join(' · ');
}

function target(view: ProcessView) {
  if (view.aboveTarget === null) return id(null);
  const comparison = view.aboveTarget ? '**above target**' : 'within target';
  return `${comparison} (${seconds(view.targetSeconds)}, ${id(view.targetBasis)})`;
}

const roleLabel = (role: string | null) => (role === 'image-checker' ? 'image checker' : role);

export function processMarkdown(delivery: string, view: ProcessView): string[] {
  const { roles, size, amendments, gaps } = view;
  const runs = roles?.map(
    (run) =>
      `${id(roleLabel(run.role))} · client ${id(run.client)} · model ${id(run.model)} · effort ${id(run.effort)}`,
  );
  const changes =
    amendments &&
    Object.entries(amendments)
      .map(([subject, classes]) => `${id(subject)} ${breakdown(classes)}`)
      .join(' · ');
  const gapList = Object.entries(gaps).map(([field, reason]) => `${id(field)} ${id(reason)}`);
  return [
    '',
    `### ${id(delivery)}`,
    '',
    ...(view.landedAt ? [`- Landed ${view.landedAt}`] : []),
    ...(view.landingNote ? [`- ${view.landingNote}`] : []),
    `- Start to merge ${seconds(view.startToMergeSeconds)} · excluding owner wait ${seconds(view.startWithoutOwnerSeconds)}`,
    `- Ready to merge ${seconds(view.readyToMergeSeconds)} · excluding owner wait ${seconds(view.readyWithoutOwnerSeconds)} · ${target(view)}`,
    `- Measured CI ${seconds(view.ciSeconds)}${gaps.ciSeconds ? ` · ${id(gaps.ciSeconds)}` : ''}`,
    `- Phases · ${breakdown(view.secondsByPhase, ' s')}`,
    `- Waiting · ${breakdown(view.waitSecondsByReason, ' s')}`,
    `- Review rounds ${count(view.reviewRounds)} · findings ${breakdown(view.findings)}`,
    `- Interventions · ${breakdown(view.interventionsByClass)}`,
    `- Amendments and late questions · ${changes ?? id(null)}`,
    `- Size · ${size ? `${size.files} files · additions ${count(size.additions)} · deletions ${count(size.deletions)}` : id(null)} · class ${id(view.sizeClass)}`,
    ...(runs ?? [id(null)]).map((run) => `- Role ${run}`),
    `- Process at start · ${state(view.atStart)}`,
    `- Process at merge · ${state(view.atMerge)}`,
    `- Gaps · ${gapList.join(', ') || 'none'}`,
  ];
}

function figure(value: { median: number | string | null; excluded: number }) {
  return `${value.median ?? id('too few')} (${value.excluded} excluded)`;
}

export function comparisonMarkdown(comparisons: ProcessComparisons): string[] {
  const { classUnknown, large, unplacedChanges, windows } = comparisons;
  const lines = [
    '',
    '## `processComparisons`',
    '',
    `Excluded deliveries · class unknown ${classUnknown} · class L ${large} · unplaced changes ${unplacedChanges}`,
  ];
  if (!windows.length) return [...lines, '', 'No comparisons available.'];
  lines.push('', 'Medians for S and M deliveries. Working and ready times exclude owner waiting.');
  for (const { boundary, before, after, overlapped, aboveTarget } of windows) {
    const label =
      boundary.kind === 'mark'
        ? `Mark ${id(boundary.name)}`
        : `Change ${id(boundary.commit)} · ${boundary.groups.map(id).join(', ')}`;
    lines.push(
      '',
      `### ${label} · ${boundary.at}${overlapped ? ' · **overlapped**' : ''}`,
      '',
      '| Side | Count | Deliveries | Upper cost (USD) | Working (s) | Ready to merge (s) | Review rounds | Review time (ppm) |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |',
    );
    for (const [name, side] of [
      ['Before', before],
      ['After', after],
    ] as const) {
      const count = `${side.count}${side.tooFew ? ' (too few)' : ''}`;
      const values = [
        side.costUpperUsd,
        side.workingSeconds,
        side.readySeconds,
        side.reviewRounds,
        side.reviewSharePpm,
      ];
      lines.push(
        `| ${name} | ${count} | ${side.deliveries.map(id).join(', ') || 'none'} | ${values.map(figure).join(' | ')} |`,
      );
    }
    if (aboveTarget)
      lines.push('', 'Hint · The median from ready to merge after this point exceeds 30 minutes.');
  }
  return lines;
}

export function timingMarkdown(report: TimingReport) {
  const row = (label: string, values: PhaseTimes) =>
    [
      label,
      ...timingPhases.map((name) => {
        const v = values[name];
        return (
          (v.seconds === null ? 'unknown' : v.seconds + ' s') +
          ' (' +
          v.covered +
          '/' +
          (v.expected ?? '?') +
          (v.gap ? ', ' + v.gap : '') +
          ')'
        );
      }),
    ].join(' | ');
  return [
    '',
    '## Review and queue time',
    '',
    'Delivery | Review | Slot wait | Queue | Queue gate | Group CI',
    '--- | --- | --- | --- | --- | ---',
    ...report.deliveries.map((d) => row(d.delivery, d.phases)),
    row('Total', report.totals),
    '',
    'Coverage counts measured intervals over expected intervals. Queue stays include their workflows. Earlier starter wait is unknown.',
    '',
    ...report.deliveries.flatMap((item) =>
      item.intervals.map(
        (i) =>
          '- ' +
          item.delivery +
          ' · ' +
          i.phase +
          (i.round === null ? '' : ' round ' + i.round + ' (' + i.attempts + ' attempts)') +
          (i.outcome ? ' ' + i.outcome : '') +
          ' · ' +
          (Date.parse(i.end) - Date.parse(i.start)) / 1000 +
          ' s' +
          (i.estimated ? ' (estimated)' : ''),
      ),
    ),
  ];
}
