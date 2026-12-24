import type { TelemetryRecord, VersionedTelemetrySource } from '@temrax/core/observation';
import { parseWorkResult, WorkResultRefusal } from '@temrax/schema/work-result';
import { eventLine, gapLine, pseudonym, type RecordFrame } from './event-line.ts';
import { isUtcTimestamp, recordText, TelemetryRecordRefusal } from './record.ts';
import { attemptLines, routerResultSource } from './router-result.ts';
import { antigravityConversationPseudonym, workJobPseudonym } from './session-mark.ts';

const adapter = 'router-work-result';
const adapterVersion = 1;
const maximumResultBytes = 1024 * 1024;

/** Only the entry layer can resolve this head to a delivery and read this job's clock. */
export function workResultBinding(record: TelemetryRecord) {
  const { binding, job, conversation, attempts } = readWork(record);
  return {
    head: binding.head,
    delivery: binding.delivery,
    job,
    run: workJobPseudonym(job),
    // The result counts this conversation already. Its own file names it differently.
    conversation:
      conversation !== null && attempts[0].channel !== 'codex-cli'
        ? antigravityConversationPseudonym(conversation)
        : null,
  };
}

function readWork(record: TelemetryRecord) {
  try {
    return parseWorkResult(recordText(record, maximumResultBytes));
  } catch (error) {
    if (error instanceof WorkResultRefusal) throw new TelemetryRecordRefusal();
    throw error;
  }
}

/** Modification times of the work job's two fixed markers, in milliseconds since the epoch. */
export interface WorkTimes {
  readonly job: string;
  readonly started: number;
  readonly ended: number;
}

function markerTime(value: number): string | null {
  if (!Number.isFinite(value)) return null;
  const time = new Date(value).toJSON();
  return isUtcTimestamp(time) ? time : null;
}

function turnLines(frame: RecordFrame, job: string, times: WorkTimes | null): string[] {
  const start = times && markerTime(times.started);
  const end = times && markerTime(times.ended);
  if (!times || times.job !== job || !start || !end || times.ended < times.started)
    return [gapLine(frame, 'turn', { dimension: 'time', reason: 'missing_time', records: 1 })];
  const span = frame.recordDigest;
  return (['start', 'end'] as const).map((edge) =>
    eventLine(
      frame,
      'time_span',
      edge,
      { span, edge, phase: 'turn', activity: 'work', waitReason: null },
      edge === 'start' ? start : end,
    ),
  );
}

/** One job is one attempt, including a stopped turn. A continuation has a new job. */
export function workResultSourceFor(times: WorkTimes | null): VersionedTelemetrySource {
  return {
    adapter,
    adapterVersion,
    reading: 'versioned',
    formatVersions: ['2'],
    observeVersion: routerResultSource.observeVersion,
    decode(record, formatVersion, telemetry) {
      if (formatVersion !== '2') throw new TelemetryRecordRefusal();
      const {
        attempts: [attempt],
        job,
        conversation,
        binding,
      } = readWork(record);
      const run = workJobPseudonym(job);
      const frame: RecordFrame = {
        schemaVersion: 2,
        adapter,
        adapterVersion,
        formatVersion,
        recordDigest: run,
        telemetry,
        client: 'router',
      };
      const { context } = telemetry;
      if (context.delivery !== binding.delivery || !context.role || context.run !== run)
        return [
          gapLine(frame, 'binding', {
            dimension: 'attribution',
            reason: 'missing_source',
            records: 1,
          }),
        ];

      const codex = attempt.channel === 'codex-cli';
      const turn =
        conversation === null
          ? frame
          : {
              ...frame,
              session: pseudonym(codex ? 'codex-thread' : 'agy-conversation', conversation),
            };
      return [
        ...attemptLines(turn, attempt, 0, codex ? 'openai' : 'google', 'subscription'),
        ...turnLines(turn, job, times),
      ];
    },
  };
}
