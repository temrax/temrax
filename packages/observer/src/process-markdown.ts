import type { ProcessView } from './process-view.ts';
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

export function processMarkdown(delivery: string, view: ProcessView): string[] {
  const { roles, size, amendments, gaps } = view;
  const runs = roles?.map(
    (run) =>
      `${id(run.role)} · client ${id(run.client)} · model ${id(run.model)} · effort ${id(run.effort)}`,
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
    `- Start to merge ${seconds(view.startToMergeSeconds)} · excluding owner wait ${seconds(view.startWithoutOwnerSeconds)}`,
    `- Ready to merge ${seconds(view.readyToMergeSeconds)} · excluding owner wait ${seconds(view.readyWithoutOwnerSeconds)} · ${target(view)}`,
    `- Measured CI ${seconds(view.ciSeconds)}${gaps.ciSeconds ? ` · ${id(gaps.ciSeconds)}` : ''}`,
    `- Phases · ${breakdown(view.secondsByPhase, ' s')}`,
    `- Waiting · ${breakdown(view.waitSecondsByReason, ' s')}`,
    `- Review rounds ${count(view.reviewRounds)} · findings ${breakdown(view.findings)}`,
    `- Interventions · ${breakdown(view.interventionsByClass)}`,
    `- Amendments and late questions · ${changes ?? id(null)}`,
    `- Size · ${size ? `${size.files} files · additions ${count(size.additions)} · deletions ${count(size.deletions)}` : id(null)}`,
    ...(runs ?? [id(null)]).map((run) => `- Role ${run}`),
    `- Process at start · ${state(view.atStart)}`,
    `- Process at merge · ${state(view.atMerge)}`,
    `- Gaps · ${gapList.join(', ') || 'none'}`,
  ];
}
