import type {
  TelemetryContext,
  TelemetryRecord,
  VersionedTelemetrySource,
} from '@temrax/core/observation';
import { eventLine, gapLine, type RecordFrame } from './event-line.ts';
import {
  isPlainObject,
  isUtcTimestamp,
  readJsonObject,
  schemaVersionOf,
  sha256,
  TelemetryRecordRefusal,
} from './record.ts';

const adapter = 'github-pull';
const adapterVersion = 1;
const maximumRecordBytes = 64 * 1024;
const invalid = () => new TelemetryRecordRefusal();
const exact = (value: Record<string, unknown>, names: string[]) =>
  names.length === Object.keys(value).length && names.every((name) => Object.hasOwn(value, name));
const second = (value: unknown): value is string => isUtcTimestamp(value) && value.length === 20;
const id = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[1-9][0-9]{0,15}$/u.test(value) &&
  Number.isSafeInteger(Number(value));

function interval(
  frame: RecordFrame,
  span: string,
  phase: 'opened_to_merge' | 'ready_to_merge' | 'ci' | 'ci_estimated' | 'queue',
  start: string,
  end: string,
) {
  if (end < start) throw invalid();
  // The two elapsed intervals are independent of the delivery's session work windows.
  const activity =
    phase === 'ci' || phase === 'queue'
      ? ({ activity: 'wait', waitReason: 'ci' } as const)
      : ({ activity: 'work', waitReason: null } as const);
  return (['start', 'end'] as const).map((edge) =>
    eventLine(
      frame,
      'time_span',
      `${span}-${edge}`,
      { span, edge, phase, ...activity },
      edge === 'start' ? start : end,
    ),
  );
}

const missingTime = (frame: RecordFrame, place: string) =>
  gapLine(frame, place, { dimension: 'time', reason: 'missing_time', records: 1 });

const common = ['schemaVersion', 'pull', 'commit', 'kind'];

function timeline(frame: RecordFrame, prefix: string, record: Record<string, unknown>) {
  const { commit, opened, ready, merged, queue } = record;
  const { delivery } = frame.telemetry.context;
  if (
    !exact(record, [...common, 'opened', 'ready', 'merged', 'queue']) ||
    delivery === undefined ||
    typeof commit !== 'string' ||
    !second(opened) ||
    !second(merged) ||
    !(ready === null || (second(ready) && ready >= opened)) ||
    !Array.isArray(queue) ||
    queue.length > 100
  )
    throw invalid();
  const lines = [
    eventLine(frame, 'merge', 'landing', { delivery, commit }, merged),
    ...interval(frame, `${prefix}-opened`, 'opened_to_merge', opened, merged),
    ...(ready === null
      ? [missingTime(frame, 'ready')]
      : interval(frame, `${prefix}-ready`, 'ready_to_merge', ready, merged)),
  ];
  let previous = opened;
  for (const [index, entry] of queue.entries()) {
    if (!isPlainObject(entry) || !exact(entry, ['entered', 'removed'])) throw invalid();
    const { entered, removed } = entry;
    if (
      !second(entered) ||
      entered < previous ||
      (removed === null && index !== queue.length - 1) ||
      (removed !== null && (!second(removed) || removed > merged))
    )
      throw invalid();
    const span = `${prefix}-queue-${index + 1}-${removed === null ? 'merge' : 'drop'}`;
    previous = removed ?? merged;
    lines.push(...interval(frame, span, 'queue', entered, previous));
  }
  return lines;
}

function workflow(frame: RecordFrame, record: Record<string, unknown>) {
  const { kind, runs } = record;
  if (!exact(record, [...common, 'runs']) || !Array.isArray(runs) || runs.length > 100)
    throw invalid();
  if (runs.length === 0) return [missingTime(frame, String(kind))];
  const seen = new Set<string>();
  return runs.flatMap((run) => {
    if (!isPlainObject(run)) throw invalid();
    const { id: runId, attempt, start, completedAt, updatedAt } = run;
    if (!id(runId) || !id(attempt) || seen.has(runId)) throw invalid();
    seen.add(runId);
    // Keep the type of run visible, with a pseudonym that fits the span identifier.
    const digest = sha256([frame.recordDigest, runId, attempt].join('\n'));
    const span = `${kind}-${digest.slice(0, 56)}`;
    if (kind === 'ci' && run.unbound === true && exact(run, ['id', 'attempt', 'unbound']))
      return [
        gapLine(frame, `${span}-unbound`, {
          dimension: 'source',
          reason: 'invalid_record',
          records: 1,
        }),
      ];
    if (
      !exact(run, ['id', 'attempt', 'start', 'completedAt', 'updatedAt']) ||
      (start !== null && !second(start)) ||
      (completedAt !== null && !second(completedAt)) ||
      (updatedAt !== null && !second(updatedAt))
    )
      throw invalid();
    if (start === null) return [missingTime(frame, span)];
    if (completedAt !== null) return interval(frame, span, 'ci', start, completedAt);
    // A later reading with an explicit completion must pair independently of the estimate.
    return updatedAt === null
      ? [missingTime(frame, span)]
      : interval(frame, `e-${span}`, 'ci_estimated', start, updatedAt);
  });
}

function decode(record: TelemetryRecord, formatVersion: string, telemetry: TelemetryContext) {
  const json = readJsonObject(record, maximumRecordBytes);
  const { pull, commit, kind, reason, part } = json.document;
  if (
    formatVersion !== '1' ||
    schemaVersionOf(json) !== formatVersion ||
    !id(pull) ||
    Number(pull) > 2_147_483_647 ||
    typeof commit !== 'string' ||
    !/^[0-9a-f]{40}$/u.test(commit)
  )
    throw invalid();
  // A list can grow or change order. Each event is identified by its fact at this landing.
  const frame = {
    adapter,
    adapterVersion,
    formatVersion,
    telemetry,
    recordDigest: sha256(`${pull}\n${commit}`),
  };
  const prefix = `pr-${pull}`;
  switch (kind) {
    case 'timeline':
      return timeline(frame, prefix, json.document);
    case 'ci':
    case 'group':
      return workflow(frame, json.document);
    case 'gap':
      if (
        !exact(json.document, [...common, 'reason', 'part']) ||
        !(
          (reason === 'missing_source' && part === 'source') ||
          (reason === 'invalid_record' &&
            (part === 'timeline' || part === 'ci' || part === 'group'))
        )
      )
        throw invalid();
      return [gapLine(frame, `${part}-${reason}`, { dimension: 'source', reason, records: 1 })];
    default:
      throw invalid();
  }
}

/** The allow-listed in-memory projection of one GitHub read. No external response is stored. */
export const githubPullSource: VersionedTelemetrySource = Object.freeze({
  adapter,
  adapterVersion,
  reading: 'versioned',
  formatVersions: Object.freeze(['1']),
  observeVersion: (record: TelemetryRecord) =>
    schemaVersionOf(readJsonObject(record, maximumRecordBytes)),
  decode,
});
