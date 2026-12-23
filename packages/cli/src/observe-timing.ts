import { createHash } from 'node:crypto';
import type { ObservationStream, ObserverEventV2 } from '@temrax/schema/observer-event';
import type { JobInterval, ReviewTiming } from '@temrax/schema/router-job-record';
import { GATE_WORKFLOW } from '@temrax/vcs-github';
import type { WorkflowRun, readPullRunTimes } from '@temrax/ci-github-actions';

type Source = { stream: ObservationStream; observedAt: string; delivery: string };
const hash = (...parts: (string | number)[]) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex');
type Phase =
  | 'review'
  | 'review_wait'
  | 'qa'
  | 'qa_wait'
  | 'image'
  | 'image_wait'
  | 'gate'
  | 'group_ci'
  | 'gate_estimated'
  | 'group_ci_estimated';

function envelope(input: Source, adapter: string, formatVersion: string) {
  return {
    schemaVersion: 2,
    stream: input.stream,
    observedAt: input.observedAt,
    source: { adapter, adapterVersion: 1, formatVersion, clientVersion: null },
    context: { delivery: input.delivery },
  } as const;
}

export function timingGap(
  input: Source,
  adapter:
    | 'ci-disabled'
    | 'review-timing'
    | 'qa-timing'
    | 'image-timing'
    | 'group-timing'
    | 'group-gate-gap'
    | 'group-ci-gap',
  key: string,
  reason: 'missing_source' | 'missing_time' | 'invalid_record',
) {
  return JSON.stringify({
    ...envelope(
      input,
      adapter,
      adapter === 'review-timing' || adapter === 'qa-timing' || adapter === 'image-timing'
        ? '3'
        : '1',
    ),
    ...(adapter === 'group-gate-gap' || adapter === 'group-ci-gap'
      ? { context: { delivery: input.delivery, run: key } }
      : {}),
    kind: 'gap',
    occurredAt: null,
    eventId: hash(adapter, key, reason),
    payload: { dimension: 'time', reason, records: 1 },
  } satisfies ObserverEventV2);
}

function interval(input: Source, phase: Phase, run: string, times: JobInterval, attempts?: number) {
  const review = attempts !== undefined;
  const qa = phase === 'qa' || phase === 'qa_wait';
  const image = phase === 'image' || phase === 'image_wait';
  const adapter = review
    ? 'review-timing'
    : qa
      ? 'qa-timing'
      : image
        ? 'image-timing'
        : 'group-timing';
  const base = envelope(input, adapter, review || qa || image ? '3' : '1');
  const digest = hash(adapter, run, phase);
  const span = review ? attempts + '-' + digest.slice(0, 60) : digest;
  const activity =
    phase === 'review_wait' || phase === 'qa_wait' || phase === 'image_wait'
      ? ({ activity: 'wait', waitReason: 'slot' } as const)
      : ({ activity: 'work', waitReason: null } as const);
  return (['start', 'end'] as const).map((edge) =>
    JSON.stringify({
      ...base,
      kind: 'time_span',
      context: { ...base.context, run },
      eventId: hash(digest, edge),
      occurredAt: edge === 'start' ? times.startedAt : times.endedAt,
      payload: { edge, span, phase, ...activity },
    } satisfies ObserverEventV2),
  );
}

export function reviewTimes(input: Source, result: string, timing: ReviewTiming, attempts: number) {
  return [
    ...interval(input, 'review', result, timing, attempts),
    ...(timing.slot ? interval(input, 'review_wait', result, timing.slot, attempts) : []),
  ];
}

export function qaTimes(input: Source, result: string, timing: ReviewTiming) {
  return [
    ...interval(input, 'qa', result, timing),
    ...(timing.slot ? interval(input, 'qa_wait', result, timing.slot) : []),
  ];
}

export function imageTimes(input: Source, result: string, timing: ReviewTiming) {
  return [
    ...interval(input, 'image', result, timing),
    ...(timing.slot ? interval(input, 'image_wait', result, timing.slot) : []),
  ];
}

type RunTime = Awaited<ReturnType<typeof readPullRunTimes>>[number];
export function groupTimes(
  input: Source,
  group: { repository: string; commit: string; entered: string; merged: string },
  runs: readonly WorkflowRun[],
  times: readonly RunTime[],
) {
  const repository = group.repository.toLowerCase();
  const invalid = (key: string) =>
    timingGap(input, 'group-timing', hash(group.commit, key), 'invalid_record');
  if (runs.length !== times.length || new Set(runs.map((run) => run.id)).size !== runs.length)
    return [invalid('listing')];
  const lines: string[] = [];
  for (const time of times) {
    const run = runs.find((item) => item.id === time.id);
    if (
      !run ||
      run.head !== group.commit ||
      run.repository.toLowerCase() !== repository ||
      run.event !== 'merge_group'
    ) {
      lines.push(invalid(time.id));
      continue;
    }
    const id = hash(repository, group.commit, run.id, run.attempt);
    const gate = run.path === GATE_WORKFLOW;
    if (gate && !/\/actions\/required_workflows\/[1-9][0-9]{0,15}$/u.test(run.workflowUrl ?? '')) {
      lines.push(invalid(id));
      continue;
    }
    // Keep the same run and attempt digest on a gap and its later completion.
    const gap = gate ? 'group-gate-gap' : 'group-ci-gap';
    if (String(run.attempt) !== time.attempt || 'unbound' in time) {
      lines.push(timingGap(input, gap, id, 'invalid_record'));
      continue;
    }
    const end = time.completedAt ?? time.updatedAt;
    if (run.status !== 'completed' || run.conclusion === 'skipped' || !time.start || !end) {
      lines.push(timingGap(input, gap, id, 'missing_time'));
      continue;
    }
    if (time.start < group.entered || end < time.start || end > group.merged) {
      lines.push(timingGap(input, gap, id, 'invalid_record'));
      continue;
    }
    const phase = gate
      ? time.completedAt
        ? 'gate'
        : 'gate_estimated'
      : time.completedAt
        ? 'group_ci'
        : 'group_ci_estimated';
    lines.push(...interval(input, phase, id, { startedAt: time.start, endedAt: end }));
  }
  return lines;
}
