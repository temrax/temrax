import type {
  OutsideReading,
  StructureTelemetrySource,
  TelemetryContext,
  TelemetryRecord,
} from '@temrax/core/observation';
import type { UsagePayload } from '@temrax/schema/observer-event';
import { eventLine, gapLine, pseudonym, usageEffort, type RecordFrame } from './event-line.ts';
import {
  isCountToken,
  isPlainObject,
  isUtcTimestamp,
  readJsonLines,
  textOf,
  type JsonLine,
  type JsonRecord,
} from './record.ts';
import { clientVersionOf, isInside, outsideMembers, versionFreeIdentity } from './structure.ts';

const adapter = 'claude-transcript';
const adapterVersion = 2;
// The client writes no format version into a transcript; each line carries the version of the
// client that wrote it, which is an attribute of the events read from that line and never decides
// what is read. The member names below are the closed reading of an assistant line.
const bounds = { maximumBytes: 64 * 1024 * 1024, maximumLineBytes: 8 * 1024 * 1024 };

// Members added after a check on recorded lines: names, flags, a list of tool names and statuses
// per tool use. They are read only while they hold no number at any depth, so none can carry a
// count; one that does puts its line outside the reading.
const lineCountFree = new Set([
  'toolLimits',
  'attributionPlugin',
  'closesQuietTurn',
  'isApiErrorMessage',
  'entrypointInherited',
]);
const messageCountFree = new Set(['safeguard_results']);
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
  ...lineCountFree,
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
  ...messageCountFree,
]);
// The closed reading of a line that starts a turn. Its time is read, and whether somebody typed it.
const promptKeys = new Set([
  ...['type', 'uuid', 'parentUuid', 'promptId', 'timestamp', 'sessionId', 'version', 'message'],
  ...['cwd', 'gitBranch', 'userType', 'entrypoint', 'entrypointInherited', 'permissionMode'],
  ...['isSidechain', 'isMeta', 'isCompactSummary', 'isVisibleInTranscriptOnly', 'isVirtual'],
  ...['origin', 'promptSource', 'turnOrigin', 'turnPromptId', 'turnPosition', 'turnCompanion'],
  ...['turnAttributionKey', 'summarizedTurnPromptUuids', 'mergedSendUuids', 'sentAtMs'],
  ...['clientPlatform', 'rowSource', 'hostSaysNotTyped', 'dataFlowOn', 'senderMarks', 'slug'],
  ...['queueSkipSlashCommands', 'queueSkipAttachments', 'queueTranscriptOnly', 'imagePasteIds'],
  ...['sourceToolUseID', 'mayBeFromLink', 'textAuthors', 'ownNoteText', 'ownNote', 'noCommandRan'],
  ...['invokedSkill', 'reportPointer', 'resultEndsInWaitingNote', 'usageLimitNote'],
  ...['refusedMessageId', 'wakeupSource', 'agentId'],
]);
const promptMessageKeys = new Set(['role', 'content']);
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
  | { readonly kind: 'invalid'; readonly id: string | null }
  | {
      readonly kind: 'message';
      readonly id: string;
      readonly occurredAt: string;
      readonly identity: string;
      readonly tokens: UsagePayload['tokens'] | 'invalid_record' | 'missing_usage';
      readonly model: string;
      /** The client version of the line, an attribute only. */
      readonly version: string | null;
      readonly effort: string | null;
      readonly cacheWriteTiers: { fiveMinutes: number; oneHour: number } | null;
    };

// The members of an assistant line the closed reading does not name, at every level it reads.
function outsideOf(document: Record<string, unknown>): string[] {
  const names = outsideMembers(document, lineKeys, '', lineCountFree);
  const message = document.message;
  if (!isPlainObject(message)) return names;
  names.push(...outsideMembers(message, messageKeys, 'message.', messageCountFree));
  const usage = message.usage;
  if (!isPlainObject(usage)) return names;
  names.push(...outsideMembers(usage, usageKeys, 'message.usage.'));
  const nested: [string, readonly string[]][] = [
    ['cache_creation', cacheCreationKeys],
    ['output_tokens_details', ['thinking_tokens']],
    ['server_tool_use', ['web_search_requests', 'web_fetch_requests']],
  ];
  for (const [key, allowed] of nested)
    if (isPlainObject(usage[key]))
      names.push(...outsideMembers(usage[key], new Set(allowed), `message.usage.${key}.`));
  if (Array.isArray(usage.iterations))
    for (const iteration of usage.iterations)
      if (isPlainObject(iteration)) {
        names.push(...outsideMembers(iteration, iterationKeys, 'message.usage.iterations.'));
        if (isPlainObject(iteration.cache_creation))
          names.push(
            ...outsideMembers(
              iteration.cache_creation,
              new Set(cacheCreationKeys),
              'message.usage.iterations.cache_creation.',
            ),
          );
      }
  return names;
}

function readLine(line: JsonLine): Reading {
  if (line.json === null) return { kind: 'invalid', id: null };
  const { document } = line.json;
  if (document.type !== 'assistant') return { kind: 'skip' };
  const message = document.message;
  const id = isPlainObject(message) ? textOf(message, 'id') : null;
  const model = isPlainObject(message) ? textOf(message, 'model') : null;
  if (
    !isInside(document, lineKeys, lineCountFree) ||
    !isPlainObject(message) ||
    !isInside(message, messageKeys, messageCountFree) ||
    id === null ||
    model === null ||
    textOf(document, 'sessionId') === null ||
    !isUtcTimestamp(document.timestamp)
  )
    return { kind: 'invalid', id };
  const usage = message.usage;
  const tokens = !Object.hasOwn(message, 'usage')
    ? 'missing_usage'
    : isPlainObject(usage)
      ? tokensOf(line.json, usage, model)
      : 'invalid_record';
  const cache = isPlainObject(usage) ? usage.cache_creation : null;
  const fiveMinutes = countOf(line.json, cache, 'ephemeral_5m_input_tokens');
  const oneHour = countOf(line.json, cache, 'ephemeral_1h_input_tokens');
  return {
    effort: usageEffort(textOf(document, 'effort')),
    cacheWriteTiers:
      typeof tokens !== 'string' &&
      fiveMinutes !== null &&
      oneHour !== null &&
      fiveMinutes + oneHour === tokens.cacheWrite
        ? { fiveMinutes, oneHour }
        : null,
    kind: 'message',
    id,
    occurredAt: document.timestamp as string,
    identity: exactText(line.json, [model, usage ?? null]),
    tokens,
    model,
    version: clientVersionOf(document, 'version'),
  };
}

/** A line that starts or ends a turn, with the client version that wrote it (an attribute only). */
type TurnLine =
  | {
      readonly kind: 'prompt';
      readonly at: string;
      readonly version: string | null;
      readonly id: string;
      readonly typed: boolean;
    }
  | { readonly kind: 'answered'; readonly at: string; readonly version: string | null }
  | { readonly kind: 'outside'; readonly members: readonly string[] };
type TurnEnd = Extract<TurnLine, { kind: 'answered' }>;

// What a line of the main conversation says about its turns. A tool result, a summary of earlier
// turns and a subagent's lines say nothing. The text of a prompt is never looked at.
function readTurnLine({ json }: JsonLine): TurnLine | null {
  const document = json?.document;
  const message = document?.message;
  if (!document || !isPlainObject(message) || document.isSidechain === true) return null;
  const at = document.timestamp;
  const version = clientVersionOf(document, 'version');
  if (document.type === 'assistant') {
    const ends = message.stop_reason === 'end_turn' || message.stop_reason === 'stop_sequence';
    return ends && isUtcTimestamp(at) ? { kind: 'answered', at, version } : null;
  }
  const { content } = message;
  const asks =
    typeof content === 'string' ||
    (Array.isArray(content) &&
      content.some((part) => isPlainObject(part) && part.type !== 'tool_result'));
  if (document.type !== 'user' || !asks || document.isCompactSummary === true) return null;
  const id = textOf(document, 'uuid') ?? textOf(document, 'timestamp');
  const members = [
    ...outsideMembers(document, promptKeys),
    ...outsideMembers(message, promptMessageKeys, 'message.'),
  ];
  if (id === null || !isUtcTimestamp(at) || members.length > 0) return { kind: 'outside', members };
  // The client says so when it started the turn itself, for a finished task or another session.
  const typed = document.isMeta !== true && document.promptSource !== 'system';
  return { kind: 'prompt', at, version, id, typed };
}

/**
 * The turns of the main conversation, from the prompt to the first answer that ends one, and the
 * waits from there to the next prompt somebody typed. A prompt sent into a running turn belongs to
 * it. A turn that was broken off has no end.
 */
function turnLines(turns: readonly TurnLine[], frame: RecordFrame): string[] {
  const out: string[] = [];
  let outside = 0;
  const edge = (
    id: string,
    side: 'start' | 'end',
    { at, version }: Pick<TurnEnd, 'at' | 'version'>,
    wait: boolean,
  ) =>
    out.push(
      eventLine(
        { ...frame, clientVersion: version },
        'time_span',
        `${wait ? 'wait' : 'turn'}-${side}\n${id}`,
        {
          span: pseudonym(wait ? 'claude-file-wait' : 'claude-file-turn', frame.session!, id),
          edge: side,
          phase: 'turn',
          ...(wait
            ? { activity: 'wait', waitReason: 'owner' }
            : { activity: 'work', waitReason: null }),
        },
        at,
      ),
    );
  let open: string | null = null;
  let answered: TurnEnd | null = null;
  for (const line of turns) {
    if (line.kind === 'outside') {
      outside++;
      // Whatever this prompt began or ended is not known.
      open = answered = null;
    } else if (line.kind === 'prompt') {
      if (open !== null) continue;
      if (answered !== null && line.typed) {
        edge(line.id, 'start', answered, true);
        edge(line.id, 'end', line, true);
      }
      edge(line.id, 'start', line, false);
      open = line.id;
      answered = null;
    } else if (open !== null) {
      edge(open, 'end', line, false);
      open = null;
      answered = line;
    }
  }
  if (outside > 0)
    out.push(
      gapLine(frame, 'prompts-outside', {
        dimension: 'time',
        reason: 'invalid_record',
        records: outside,
      }),
    );
  return out;
}

// The session the transcript belongs to; `undefined` when it names two.
function sessionOf(lines: readonly JsonLine[]): string | null | undefined {
  const sessions = new Set(
    lines.flatMap((line) => {
      const session = line.json ? textOf(line.json.document, 'sessionId') : null;
      return session === null ? [] : [session];
    }),
  );
  if (sessions.size > 1) return undefined;
  return sessions.values().next().value ?? null;
}

// A transcript that cannot be read as one session is one gap of the record, whose identity no
// client version decides.
function recordGap(lines: readonly JsonLine[], telemetry: TelemetryContext): string[] {
  const recordDigest = versionFreeIdentity(
    lines.map((line) => line.json?.document ?? null),
    ({ version, ...rest }) => rest,
  );
  const frame: RecordFrame = {
    schemaVersion: 2,
    adapter,
    adapterVersion,
    formatVersion: null,
    recordDigest,
    telemetry,
  };
  return [gapLine(frame, 'record', { dimension: 'source', reason: 'invalid_record', records: 1 })];
}

function decodeTranscript(
  record: TelemetryRecord,
  telemetry: TelemetryContext,
  outside: OutsideReading,
): string[] {
  const { lines, incompleteTail } = readJsonLines(record, bounds);
  const session = sessionOf(lines);
  // The reading judges every assistant line; one that carries a member it does not name is outside.
  for (const line of lines) {
    const document = line.json?.document;
    if (document?.type === 'assistant') outside(outsideOf(document));
  }
  const turns = lines.flatMap((line) => readTurnLine(line) ?? []);
  for (const turn of turns) if (turn.kind === 'outside') outside(turn.members);
  const readings = lines.map(readLine);
  const assistant = readings.filter((reading) => reading.kind !== 'skip');
  if (
    session === undefined ||
    (session === null && assistant.some((reading) => reading.kind === 'message'))
  )
    return recordGap(lines, telemetry);
  const identity = claudeSessionPseudonym(session ?? '');
  // Gaps that stand for several lines name no client version; an event read from one message
  // carries the version of the line that wrote it.
  const frame: RecordFrame = {
    schemaVersion: 2,
    adapter,
    adapterVersion,
    formatVersion: 'structure-1',
    recordDigest: identity,
    telemetry,
    client: 'claude-code',
    ...(session === null ? {} : { session: identity }),
  };
  const out: string[] = [];
  const counted = (
    place: string,
    dimension: 'source' | 'usage',
    reason: 'invalid_record',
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
  // Each message is written once per content block with the same usage: one usage per message id
  // when every copy is a readable copy of the same exact text, whatever client version wrote each
  // copy; any other mix (a refused copy, a differing copy) is a gap, never one of its copies.
  const byId = Map.groupBy(
    assistant.filter((reading) => reading.id !== null),
    (reading) => reading.id!,
  );
  let refused = 0;
  for (const [id, copies] of byId) {
    const [first] = copies;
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
    const written = { ...frame, clientVersion: first!.version };
    out.push(
      typeof tokens === 'string'
        ? gapLine(written, place, { dimension: 'usage', reason: tokens, records: 1 })
        : eventLine(
            written,
            'usage',
            place,
            {
              provider: 'anthropic',
              model: first!.model,
              billing: null,
              tokens,
              effort: first!.effort,
              contextWindow: null,
              contextTokens: tokens.input,
              cacheWriteTiers: first!.cacheWriteTiers,
            },
            first!.occurredAt,
          ),
    );
  }
  counted('messages-refused', 'usage', 'invalid_record', refused);
  if (session !== null) out.push(...turnLines(turns, frame));
  return out;
}

/**
 * A Claude Code session transcript (one JSON line per entry) as usage per model call. Read by
 * structure, whatever client version wrote it (REQ-OBS-018): an assistant line, its message and
 * its usage may carry only the members the reading names, and a line with another member is
 * outside the reading and a gap. Only the client version of each line (an attribute), the session
 * id (as a SHA-256 pseudonym), per assistant message its id, time, model and usage counters, and
 * the times at which turns start and end are read; prompts, answers, tool calls and paths are not.
 */
export const claudeTranscriptSource: StructureTelemetrySource = Object.freeze({
  adapter,
  adapterVersion,
  reading: 'structure',
  decode: decodeTranscript,
});
