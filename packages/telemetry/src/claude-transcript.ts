import type { TelemetryContext, TelemetryRecord, TelemetrySource } from '@temrax/core/observation';
import { eventLine, gapLine, pseudonym, type RecordFrame } from './event-line.ts';
import {
  isCountToken,
  isPlainObject,
  readJsonLines,
  textOf,
  TelemetryRecordRefusal,
  type JsonLine,
  type JsonRecord,
} from './record.ts';

const adapter = 'claude-transcript';
const adapterVersion = 1;
// The client writes no format version into a transcript; each line carries the version of the
// client that wrote it. These are the versions whose transcripts this adapter version decodes.
const clientVersions = Object.freeze(['2.1.322', '2.1.330', '2.1.332', '2.1.334']);
const bounds = { maximumBytes: 64 * 1024 * 1024, maximumLineBytes: 8 * 1024 * 1024 };

// Pseudonym namespace shared with the hook projection, so both name a session alike.
export const claudeSessionPseudonym = (sessionId: string) => pseudonym('claude-session', sessionId);

const versionOf = (line: JsonLine) => (line.json ? textOf(line.json.document, 'version') : null);

function observeVersion(record: TelemetryRecord): string | null {
  const { lines } = readJsonLines(record, bounds);
  return lines.map(versionOf).findLast((version) => version !== null) ?? null;
}

interface MessageUsage {
  readonly occurredAt: string | null;
  readonly model: string | null;
  readonly usage: Record<string, unknown> | null;
  readonly json: JsonRecord;
  readonly identity: string;
}

function messageOf(line: JsonLine): (MessageUsage & { readonly id: string }) | null {
  const document = line.json?.document;
  if (!line.json || !document || document.type !== 'assistant' || !isPlainObject(document.message))
    return null;
  const message = document.message;
  const id = textOf(message, 'id');
  if (id === null) return null;
  const usage = isPlainObject(message.usage) ? message.usage : null;
  return {
    id,
    occurredAt: textOf(document, 'timestamp'),
    model: textOf(message, 'model'),
    usage,
    json: line.json,
    identity: JSON.stringify([textOf(message, 'model'), usage]),
  };
}

// The four counters every usage reports, judged by their exact JSON token.
const counterKeys = [
  'input_tokens',
  'cache_creation_input_tokens',
  'cache_read_input_tokens',
  'output_tokens',
] as const;

function countOf(json: JsonRecord, holder: unknown, key: string): number | null {
  if (!isPlainObject(holder) || typeof holder[key] !== 'number') return null;
  return isCountToken(json.numberToken(holder, key)) ? holder[key] : null;
}

// An iteration that names a model other than the message's is advisor usage, which a message's
// own counters do not prove; such a message is a gap rather than a guess.
const hasOtherModel = (usage: Record<string, unknown>, model: string) =>
  Array.isArray(usage.iterations) &&
  usage.iterations.some(
    (iteration) =>
      isPlainObject(iteration) && typeof iteration.model === 'string' && iteration.model !== model,
  );

function usageLine(frame: RecordFrame, message: MessageUsage & { readonly id: string }) {
  const place = `message\n${message.id}`;
  if (message.usage === null)
    return gapLine(frame, place, { dimension: 'usage', reason: 'missing_usage', records: 1 });
  const [input, cacheWrite, cachedInput, output] = counterKeys.map((key) =>
    countOf(message.json, message.usage, key),
  );
  if (
    input == null ||
    cacheWrite == null ||
    cachedInput == null ||
    output == null ||
    message.model === null ||
    hasOtherModel(message.usage, message.model)
  )
    return gapLine(frame, place, { dimension: 'usage', reason: 'invalid_record', records: 1 });
  const thinking = countOf(message.json, message.usage.output_tokens_details, 'thinking_tokens');
  return eventLine(
    frame,
    'usage',
    place,
    {
      provider: 'anthropic',
      model: message.model,
      billing: null,
      tokens: {
        // The neutral form of @temrax/pricing: every prompt token, cache reads and writes included.
        input: input + cacheWrite + cachedInput,
        cachedInput,
        cacheWrite,
        output,
        reasoning: thinking !== null && thinking <= output ? thinking : null,
      },
    },
    message.occurredAt,
  );
}

function sessionOf(lines: readonly JsonLine[]): string | null {
  const sessions = new Set(
    lines.flatMap((line) => {
      const session = line.json ? textOf(line.json.document, 'sessionId') : null;
      return session === null ? [] : [session];
    }),
  );
  if (sessions.size > 1) throw new TelemetryRecordRefusal();
  return sessions.values().next().value ?? null;
}

function decodeTranscript(
  record: TelemetryRecord,
  formatVersion: string,
  telemetry: TelemetryContext,
): string[] {
  if (!clientVersions.includes(formatVersion)) throw new TelemetryRecordRefusal();
  const { lines, incompleteTail } = readJsonLines(record, bounds);
  const session = sessionOf(lines);
  const messages = lines.flatMap((line) => {
    const message = messageOf(line);
    return message ? [{ line, message }] : [];
  });
  if (session === null && messages.length > 0) throw new TelemetryRecordRefusal();
  const identity = claudeSessionPseudonym(session ?? '');
  const frame: RecordFrame = {
    adapter,
    adapterVersion,
    formatVersion,
    recordDigest: identity,
    telemetry,
    client: 'claude-code',
    ...(session === null ? {} : { session: identity }),
  };
  const out: string[] = [];
  const counted = (
    place: string,
    reason: 'invalid_record' | 'unknown_format_version',
    n: number,
  ) => {
    if (n > 0) out.push(gapLine(frame, place, { dimension: 'source', reason, records: n }));
  };
  counted('lines-invalid', 'invalid_record', lines.filter((line) => line.json === null).length);
  counted('tail', 'invalid_record', incompleteTail ? 1 : 0);
  const unlisted = (line: JsonLine) => {
    const version = versionOf(line);
    return version !== null && !clientVersions.includes(version);
  };
  counted('lines-unknown-version', 'unknown_format_version', lines.filter(unlisted).length);
  // Each message is written once per content block with the same usage: one usage per message id.
  const first = new Map<string, MessageUsage>();
  const conflicting = new Set<string>();
  for (const { line, message } of messages) {
    if (unlisted(line)) continue;
    const seen = first.get(message.id);
    if (!seen) first.set(message.id, message);
    else if (seen.identity !== message.identity) conflicting.add(message.id);
  }
  for (const [id, message] of first)
    if (!conflicting.has(id)) out.push(usageLine(frame, { ...message, id }));
  if (conflicting.size > 0)
    out.push(
      gapLine(frame, 'messages-conflicting', {
        dimension: 'usage',
        reason: 'invalid_record',
        records: conflicting.size,
      }),
    );
  return out;
}

/**
 * A Claude Code session transcript (one JSON line per entry) as usage per model call. Only the
 * client version, the session id (as a SHA-256 pseudonym), and per assistant message its id,
 * time, model and usage counters are read; prompts, answers, tool calls and paths are not.
 */
export const claudeTranscriptSource: TelemetrySource = Object.freeze({
  adapter,
  adapterVersion,
  formatVersions: clientVersions,
  observeVersion,
  decode: decodeTranscript,
});
