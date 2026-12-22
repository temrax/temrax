import type {
  OutsideReading,
  StructureTelemetrySource,
  TelemetryRecord,
} from '@temrax/core/observation';
import { eventLine, gapLine, pseudonym, type RecordFrame } from './event-line.ts';
import {
  isCountToken,
  isUtcTimestamp,
  readJsonLines,
  TelemetryRecordRefusal,
  type JsonRecord,
} from './record.ts';
import { isInside, OTHER } from './structure.ts';

const adapter = 'antigravity-transcript';
const adapterVersion = 1;
const bounds = { maximumBytes: 64 * 1024 * 1024, maximumLineBytes: 8 * 1024 * 1024 };
const inputKeys = new Set([
  'step_index',
  'source',
  'type',
  'status',
  'created_at',
  'content',
  'truncated_fields',
  'media',
]);

function isInput(json: JsonRecord): boolean {
  const step = json.document;
  return (
    step.type === 'USER_INPUT' &&
    step.source === 'USER_EXPLICIT' &&
    step.status === 'DONE' &&
    isInside(step, inputKeys) &&
    (step.content === undefined || typeof step.content === 'string') &&
    (step.media === undefined || Array.isArray(step.media)) &&
    (step.truncated_fields === undefined || Array.isArray(step.truncated_fields)) &&
    isCountToken(json.numberToken(step, 'step_index'))
  );
}

const invalid = (frame: RecordFrame, place: string) =>
  gapLine(frame, place, { dimension: 'source', reason: 'invalid_record', records: 1 });

// Keep all significant digits so equivalent UTC spellings agree even below a millisecond.
function instant(at: string): string {
  const [second, digits = ''] = at.slice(0, -1).split('.');
  const fraction = digits.replace(/0+$/u, '');
  return fraction ? `${second}.${fraction}Z` : `${second}Z`;
}

function inputLine(frame: RecordFrame, step: string, at: string | null): string {
  const place = `input\n${step}`;
  if (at === null) return invalid(frame, place);
  return eventLine(
    frame,
    'time_span',
    place,
    {
      span: pseudonym('antigravity-input', frame.recordDigest, step),
      phase: 'input',
      edge: 'start',
      activity: 'work',
      waitReason: null,
    },
    at,
  );
}

function decodeTranscript(record: TelemetryRecord, frame: RecordFrame, outside: OutsideReading) {
  let transcript;
  try {
    transcript = readJsonLines(record, bounds);
  } catch (error) {
    if (!(error instanceof TelemetryRecordRefusal)) throw error;
    return [invalid(frame, 'record')];
  }
  const lines: string[] = [];
  // Copies share a step even after the file grows. Conflicting clocks prove no single instant.
  const inputs = new Map<string, string | null>();
  for (const { json, index } of transcript.lines) {
    const step = json?.document;
    if (typeof step?.type === 'string' && step.type !== 'USER_INPUT') continue;
    if (json === null || !isInput(json)) {
      // Even an unknown member name can contain text supplied by a user.
      outside([OTHER]);
      lines.push(invalid(frame, `line\n${index}`));
      continue;
    }
    outside([]);
    const place = String(json.document.step_index);
    const at = json.document.created_at;
    if (!isUtcTimestamp(at)) {
      lines.push(
        gapLine(frame, `time\n${index}`, {
          dimension: 'time',
          reason: at == null ? 'missing_time' : 'invalid_record',
          records: 1,
        }),
      );
      continue;
    }
    const time = instant(at);
    const previous = inputs.get(place);
    inputs.set(place, previous === undefined || previous === time ? time : null);
  }
  if (transcript.incompleteTail) lines.push(invalid(frame, 'tail'));
  for (const [step, at] of inputs) lines.push(inputLine(frame, step, at));
  return lines;
}

export const antigravityConversationPseudonym = (id: string) =>
  pseudonym('antigravity-conversation', id);

/** The host binds one conversation. Its transcript supplies neither a project nor an end. */
export function antigravityTranscriptSourceFor(conversation: string): StructureTelemetrySource {
  const session = antigravityConversationPseudonym(conversation);
  return Object.freeze<StructureTelemetrySource>({
    adapter,
    adapterVersion,
    reading: 'structure',
    decode(record, telemetry, outside) {
      const frame: RecordFrame = {
        schemaVersion: 2,
        adapter,
        adapterVersion,
        formatVersion: 'structure-1',
        clientVersion: null,
        recordDigest: session,
        telemetry,
        client: 'antigravity',
        session,
      };
      // A caller-supplied work unit would turn an unmatched start into an attribution window.
      if (!conversation || Object.keys(telemetry.context).length > 0)
        return [invalid(frame, 'binding')];
      return decodeTranscript(record, frame, outside);
    },
  });
}
