import type { TelemetryContext, TelemetryRecord, TelemetrySource } from '@temrax/core/observation';
import type { UsagePayload } from '@temrax/schema/observer-event';
import { eventLine, gapLine, pseudonym, type RecordFrame } from './event-line.ts';
import {
  isCountToken,
  isPlainObject,
  isUtcTimestamp,
  readJsonLines,
  textOf,
  TelemetryRecordRefusal,
  type JsonLine,
  type JsonRecord,
} from './record.ts';

const adapter = 'claude-transcript';
const adapterVersion = 1;
// The client writes no format version into a transcript; each line carries the version of the
// client that wrote it. These are the versions whose transcripts this adapter version decodes, and
// the member names below are those their assistant lines carry.
const clientVersions = Object.freeze(['2.1.322', '2.1.330', '2.1.332', '2.1.334']);
const bounds = { maximumBytes: 64 * 1024 * 1024, maximumLineBytes: 8 * 1024 * 1024 };

const lineKeys = new Set([
  'parentUuid',
  'isSidechain',
  'message',
  'thinkingDurationMs',
  'thinkingDisplay',
  'apiBlockIndex',
  'requestId',
  'requestRef',
  'requestedModel',
  'promptCacheRequested',
  'type',
  'uuid',
  'timestamp',
  'advisorModel',
  'effort',
  'perTurnEffort',
  'userType',
  'entrypoint',
  'cwd',
  'sessionId',
  'version',
  'gitBranch',
  'toolInputStreamMs',
  'wireToolInputs',
  'serverClassifierRequest',
  'attributionSkill',
  'madeBy',
  'dataFlowOn',
  'wireIngestContext',
  'attributionMcpServer',
  'attributionMcpTool',
  'agentId',
  'attributionAgent',
  'staysIfReplyIsCut',
  'slug',
]);
const messageKeys = new Set([
  'model',
  'id',
  'type',
  'role',
  'content',
  'container',
  'stop_reason',
  'stop_sequence',
  'stop_details',
  'usage',
  'input_transformations',
  'diagnostics',
  'context_management',
]);
const counterKeys = [
  'input_tokens',
  'cache_creation_input_tokens',
  'cache_read_input_tokens',
  'output_tokens',
] as const;
const usageKeys = new Set([
  ...counterKeys,
  'output_tokens_details',
  'server_tool_use',
  'service_tier',
  'cache_creation',
  'inference_geo',
  'iterations',
  'speed',
  'fallback_credit',
]);
const cacheCreationKeys = ['ephemeral_1h_input_tokens', 'ephemeral_5m_input_tokens'];
const iterationKeys = new Set([...counterKeys, 'cache_creation', 'type', 'model']);

// Pseudonym namespace shared with the hook projection, so both name a session alike.
export const claudeSessionPseudonym = (sessionId: string) => pseudonym('claude-session', sessionId);

const versionOf = (line: JsonLine) => (line.json ? textOf(line.json.document, 'version') : null);

function observeVersion(record: TelemetryRecord): string | null {
  const { lines } = readJsonLines(record, bounds);
  return lines.map(versionOf).findLast((version) => version !== null) ?? null;
}

const hasOnlyKeys = (holder: Record<string, unknown>, allowed: ReadonlySet<string>) =>
  Object.keys(holder).every((key) => allowed.has(key));

// A count judged by its exact JSON token, or `null`.
function countOf(json: JsonRecord, holder: unknown, key: string): number | null {
  if (!isPlainObject(holder) || typeof holder[key] !== 'number') return null;
  return isCountToken(json.numberToken(holder, key)) ? holder[key] : null;
}

// A closed object of counts only, every one exact.
const isCountObject = (json: JsonRecord, holder: unknown, keys: readonly string[]) =>
  isPlainObject(holder) &&
  hasOnlyKeys(holder, new Set(keys)) &&
  keys.every((key) => countOf(json, holder, key) !== null);

type Counters = Readonly<Record<(typeof counterKeys)[number], number>>;
const countersOf = (json: JsonRecord, holder: unknown): Counters | null => {
  const values = counterKeys.map((key) => countOf(json, holder, key));
  return values.every((value) => value !== null)
    ? (Object.fromEntries(counterKeys.map((key, index) => [key, values[index]])) as Counters)
    : null;
};

// Iterations without a model of their own must add up to the message's counters; an iteration
// naming another model is advisor usage those counters do not prove.
function hasProvenIterations(
  json: JsonRecord,
  usage: Record<string, unknown>,
  model: string,
  counters: Counters,
) {
  if (!Object.hasOwn(usage, 'iterations')) return true;
  const iterations = usage.iterations;
  if (!Array.isArray(iterations)) return false;
  const sums: Record<string, number> = Object.fromEntries(counterKeys.map((key) => [key, 0]));
  for (const iteration of iterations) {
    if (!isPlainObject(iteration) || !hasOnlyKeys(iteration, iterationKeys)) return false;
    if (Object.hasOwn(iteration, 'model') && iteration.model !== model) return false;
    if (typeof iteration.type !== 'string') return false;
    if (!isCountObject(json, iteration.cache_creation, cacheCreationKeys)) return false;
    const own = countersOf(json, iteration);
    if (own === null) return false;
    for (const key of counterKeys) sums[key] = (sums[key] ?? 0) + own[key];
  }
  return counterKeys.every((key) => sums[key] === counters[key]);
}

const isScalarText = (value: unknown) => typeof value === 'string';

// The usage of one assistant message in the neutral token form, or why it is a gap.
function tokensOf(
  json: JsonRecord,
  usage: Record<string, unknown>,
  model: string,
): UsagePayload['tokens'] | 'invalid_record' {
  const counters = countersOf(json, usage);
  if (
    counters === null ||
    !hasOnlyKeys(usage, usageKeys) ||
    !isCountObject(json, usage.cache_creation, cacheCreationKeys) ||
    !['service_tier', 'inference_geo', 'speed'].every((key) => isScalarText(usage[key])) ||
    (Object.hasOwn(usage, 'fallback_credit') && usage.fallback_credit !== null) ||
    (Object.hasOwn(usage, 'output_tokens_details') &&
      !isCountObject(json, usage.output_tokens_details, ['thinking_tokens'])) ||
    (Object.hasOwn(usage, 'server_tool_use') &&
      !isCountObject(json, usage.server_tool_use, ['web_search_requests', 'web_fetch_requests'])) ||
    !hasProvenIterations(json, usage, model, counters)
  )
    return 'invalid_record';
  const output = counters.output_tokens;
  const thinking = countOf(json, usage.output_tokens_details, 'thinking_tokens');
  return {
    // The neutral form of @temrax/pricing: every prompt token, cache reads and writes included.
    input:
      counters.input_tokens +
      counters.cache_creation_input_tokens +
      counters.cache_read_input_tokens,
    cachedInput: counters.cache_read_input_tokens,
    cacheWrite: counters.cache_creation_input_tokens,
    output,
    reasoning: thinking !== null && thinking <= output ? thinking : null,
  };
}

// The exact text of a value with every number in its source token, so that two copies of a
// message compare as written, not as rounded.
function exactText(json: JsonRecord, value: unknown): string {
  if (Array.isArray(value))
    return `[${value.map((item, index) => (typeof item === 'number' ? (json.numberToken(value, String(index)) ?? String(item)) : exactText(json, item))).join(',')}]`;
  if (isPlainObject(value))
    return `{${Object.keys(value)
      .map((key) => {
        const item = value[key];
        const text =
          typeof item === 'number'
            ? (json.numberToken(value, key) ?? String(item))
            : exactText(json, item);
        return `${JSON.stringify(key)}:${text}`;
      })
      .join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

// An assistant line keeps the message id it names even when it is refused, so that a refused copy
// still refuses its message: copies of one message are judged together, never one chosen. A copy
// is readable only when every member read from it is valid, its time included.
type Reading =
  | { readonly kind: 'skip' }
  | { readonly kind: 'invalid' | 'unknown_version'; readonly id: string | null }
  | {
      readonly kind: 'message';
      readonly id: string;
      readonly occurredAt: string;
      readonly identity: string;
      readonly tokens: UsagePayload['tokens'] | 'invalid_record' | 'missing_usage';
      readonly model: string;
    };

function readLine(line: JsonLine): Reading {
  if (line.json === null) return { kind: 'invalid', id: null };
  const { document } = line.json;
  if (document.type !== 'assistant') return { kind: 'skip' };
  const message = document.message;
  const id = isPlainObject(message) ? textOf(message, 'id') : null;
  const version = textOf(document, 'version');
  if (version === null || !clientVersions.includes(version)) return { kind: 'unknown_version', id };
  const model = isPlainObject(message) ? textOf(message, 'model') : null;
  if (
    !hasOnlyKeys(document, lineKeys) ||
    !isPlainObject(message) ||
    !hasOnlyKeys(message, messageKeys) ||
    id === null ||
    model === null ||
    textOf(document, 'sessionId') === null ||
    !isUtcTimestamp(document.timestamp)
  )
    return { kind: 'invalid', id };
  const usage = message.usage;
  return {
    kind: 'message',
    id,
    occurredAt: document.timestamp as string,
    identity: exactText(line.json, [model, usage ?? null]),
    tokens: !Object.hasOwn(message, 'usage')
      ? 'missing_usage'
      : isPlainObject(usage)
        ? tokensOf(line.json, usage, model)
        : 'invalid_record',
    model,
  };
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
  const readings = lines.map(readLine);
  const assistant = readings.filter((reading) => reading.kind !== 'skip');
  if (session === null && assistant.some((reading) => reading.kind === 'message'))
    throw new TelemetryRecordRefusal();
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
    dimension: 'source' | 'usage',
    reason: 'invalid_record' | 'unknown_format_version',
    n: number,
  ) => {
    if (n > 0) out.push(gapLine(frame, place, { dimension, reason, records: n }));
  };
  // Lines that name no message id stand alone; the others are judged with their message.
  const unnamed = assistant.filter((reading) => reading.id === null);
  counted(
    'lines-invalid',
    'source',
    'invalid_record',
    unnamed.filter((reading) => reading.kind === 'invalid').length,
  );
  counted('tail', 'source', 'invalid_record', incompleteTail ? 1 : 0);
  counted(
    'lines-unknown-version',
    'source',
    'unknown_format_version',
    unnamed.filter((reading) => reading.kind === 'unknown_version').length,
  );
  // Each message is written once per content block with the same usage: one usage per message id
  // when every copy is a readable copy of the same exact text; a message of an unlisted version is
  // an unknown-version gap; any other mix (a refused copy, a differing copy) is a gap, never one of
  // its copies.
  const byId = Map.groupBy(
    assistant.filter((reading) => reading.id !== null),
    (reading) => reading.id!,
  );
  let unknownVersion = 0;
  let refused = 0;
  for (const [id, copies] of byId) {
    const [first] = copies;
    if (copies.every((copy) => copy.kind === 'unknown_version')) {
      unknownVersion++;
      continue;
    }
    if (
      first!.kind !== 'message' ||
      copies.some((copy) => copy.kind !== 'message' || copy.identity !== first!.identity)
    ) {
      refused++;
      continue;
    }
    const place = `message
${id}`;
    const tokens = first!.tokens;
    out.push(
      typeof tokens === 'string'
        ? gapLine(frame, place, { dimension: 'usage', reason: tokens, records: 1 })
        : eventLine(
            frame,
            'usage',
            place,
            { provider: 'anthropic', model: first!.model, billing: null, tokens },
            first!.occurredAt,
          ),
    );
  }
  counted('messages-unknown-version', 'source', 'unknown_format_version', unknownVersion);
  counted('messages-refused', 'usage', 'invalid_record', refused);
  return out;
}

/**
 * A Claude Code session transcript (one JSON line per entry) as usage per model call. Read closed:
 * an assistant line, its message and its usage may carry only the members these client versions
 * write. Only the client version, the session id (as a SHA-256 pseudonym), and per assistant
 * message its id, time, model and usage counters are read; prompts, answers, tool calls and paths
 * are not.
 */
export const claudeTranscriptSource: TelemetrySource = Object.freeze({
  adapter,
  adapterVersion,
  formatVersions: clientVersions,
  observeVersion,
  decode: decodeTranscript,
});
