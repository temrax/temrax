import type {
  OutsideReading,
  StructureTelemetrySource,
  TelemetryContext,
  TelemetryRecord,
} from '@temrax/core/observation';
import type { UsagePayload } from '@temrax/schema/observer-event';
import { eventLine, gapLine, pseudonym, type RecordFrame } from './event-line.ts';
import {
  isCountToken,
  isPlainObject,
  readJsonLines,
  textOf,
  type JsonLine,
  type JsonRecord,
} from './record.ts';
import {
  clientVersionOf,
  isInside,
  OTHER,
  outsideMembers,
  versionFreeIdentity,
} from './structure.ts';

const adapter = 'codex-rollout';
const adapterVersion = 2;
// A rollout names the client version that wrote it in its first line; that version is an attribute
// of every event read from the rollout and never decides what is read. The member names below are
// the closed reading of the lines this adapter reads.
const bounds = { maximumBytes: 64 * 1024 * 1024, maximumLineBytes: 8 * 1024 * 1024 };

const keys = (...names: string[]): ReadonlySet<string> => new Set(names);
// The lines this adapter reads carry these members; other lines (messages, tool calls, which may
// also carry `metadata`) are not read.
const lineKeys = keys('timestamp', 'type', 'payload', 'ordinal');
// Members added after a check on recorded lines: names, a path, a thread id and a profile id. They
// are read only while they hold no number at any depth, so none can carry a count; one that does
// puts its line outside the reading.
const sessionMetaCountFree = keys('agent_nickname', 'agent_path', 'forked_from_id');
const turnContextCountFree = keys('active_permission_profile');
const sessionMetaKeys = keys(
  'account_scoped',
  'creator_user_id',
  'creator_account_id',
  'session_id',
  'id',
  'parent_thread_id',
  'timestamp',
  'cwd',
  'runtime_workspace_roots',
  'originator',
  'cli_version',
  'source',
  'thread_source',
  'model_provider',
  'base_instructions',
  'memory_mode',
  'history_mode',
  'multi_agent_version',
  'context_window',
  'git',
  'subagent_history_start_ordinal',
  ...sessionMetaCountFree,
);
const turnContextKeys = keys(
  'turn_id',
  'root_turn_id',
  'disabled_plugin_ids',
  'cwd',
  'approval_policy',
  'approvals_reviewer',
  'permission_profile',
  'model',
  'comp_hash',
  'collaboration_mode',
  'multi_agent_version',
  'realtime_active',
  'cyber_access_program',
  'effort',
  'summary',
  'sandbox_policy',
  'file_system_sandbox_policy',
  ...turnContextCountFree,
);
const turnEdgeKeys = {
  task_started: keys(
    'type',
    'turn_attribution',
    'turn_id',
    'root_turn_id',
    'started_at',
    'model_context_window',
    'collaboration_mode_kind',
  ),
  task_complete: keys(
    'type',
    'root_turn_id',
    'turn_id',
    'last_agent_message',
    'started_at',
    'completed_at',
    'duration_ms',
    'time_to_first_token_ms',
    'error',
  ),
  // Measured on recorded lines: the turn's times, as task_complete writes them; no token count.
  turn_aborted: keys(
    'type',
    'root_turn_id',
    'turn_id',
    'reason',
    'started_at',
    'completed_at',
    'duration_ms',
  ),
} as const;
const turnEdges = { task_started: 'start', task_complete: 'end', turn_aborted: 'end' } as const;
// Line types that never carry a token count; they are not read.
const countFree = keys('response_item', 'world_state', 'compacted');
// A line type measured on recorded lines: a line ordinal and one flag. It keeps the chain of totals
// only in that shape, with no number in its payload.
const interAgent = 'inter_agent_communication_metadata';
const interAgentKeys = keys('trigger_turn');
// Event types that carry no usage total, measured on recorded lines; they are not read. A completed
// item names the token count of its own content, which is no usage and not cumulative.
const noUsageEvents = keys('item_completed', 'thread_settings_applied');
const tokenCountKeys = keys('type', 'info', 'rate_limits');
const infoKeys = keys(
  'total_token_usage',
  'last_token_usage',
  'last_usage_includes_reasoning',
  'model_context_window',
);

type Tokens = UsagePayload['tokens'];
const tokenKeys = {
  input: 'input_tokens',
  cachedInput: 'cached_input_tokens',
  cacheWrite: 'cache_write_input_tokens',
  output: 'output_tokens',
  reasoning: 'reasoning_output_tokens',
} as const;
const counterKeys = keys(...Object.values(tokenKeys), 'total_tokens');

const hasOnlyKeys = (holder: Record<string, unknown>, allowed: ReadonlySet<string>) =>
  Object.keys(holder).every((key) => allowed.has(key));
const isExactCount = (json: JsonRecord, holder: Record<string, unknown>, key: string) =>
  typeof holder[key] === 'number' && isCountToken(json.numberToken(holder, key));

function metaOf(lines: readonly JsonLine[]): Record<string, unknown> | null {
  const first = lines[0]?.json?.document;
  return first && first.type === 'session_meta' && isPlainObject(first.payload)
    ? first.payload
    : null;
}

// One cumulative counter set, closed and complete, each count judged by its exact JSON token.
// Input includes cached input and output includes reasoning: the neutral form of @temrax/pricing.
function countersOf(json: JsonRecord, holder: unknown): Tokens | null {
  if (
    !isPlainObject(holder) ||
    !hasOnlyKeys(holder, counterKeys) ||
    ![...counterKeys].every((key) => isExactCount(json, holder, key))
  )
    return null;
  const tokens = Object.fromEntries(
    Object.entries(tokenKeys).map(([name, key]) => [name, holder[key]]),
  ) as unknown as Tokens;
  return fitsTotals(tokens) ? tokens : null;
}

// The parts lie within their totals: cached input and cache writes within the input, reasoning
// within the output. A counter set, last response or difference that breaks this is not read.
const fitsTotals = (tokens: Tokens): boolean => {
  const { input, cachedInput, cacheWrite, output, reasoning } = tokens as Record<
    keyof Tokens,
    number
  >;
  return cachedInput + cacheWrite <= input && reasoning <= output;
};

const sameCounters = (a: Tokens, b: Tokens) =>
  Object.keys(tokenKeys).every((name) => a[name as keyof Tokens] === b[name as keyof Tokens]);

// What a cumulative total added since the previous one; `null` for a decrease or a difference
// whose parts do not fit its totals.
function difference(total: Tokens, previous: Tokens): Tokens | null {
  const delta: Record<string, number | null> = {};
  for (const name of Object.keys(tokenKeys) as (keyof Tokens)[]) {
    const now = total[name]!;
    const before = previous[name]!;
    if (now < before) return null;
    delta[name] = now - before;
  }
  return fitsTotals(delta as Tokens) ? (delta as Tokens) : null;
}

const isZero = (tokens: Tokens) => Object.values(tokens).every((count) => count === 0);

interface Reading {
  readonly frame: RecordFrame;
  readonly thread: string;
  readonly out: string[];
  model: string | null;
  effort: string | null;
  // The chain of accepted totals: usage is only ever the difference between two accepted totals
  // in a row. `null` before the first total and after any token count that was not accepted (an
  // unreadable, unknown-member or decreasing one); the next accepted total then only starts a new
  // chain, as a gap, so no response's tokens move to a later time or are counted twice.
  previous: Tokens | null;
  started: boolean;
}

function breakChain(reading: Reading, place: string) {
  reading.previous = null;
  reading.started = true;
  reading.out.push(
    gapLine(reading.frame, place, { dimension: 'usage', reason: 'invalid_record', records: 1 }),
  );
}

// The accepted total and last response of a token count, `null` before the first response, or
// `'refused'` when the count is not readable as this version writes it.
function totalsOf(json: JsonRecord, payload: Record<string, unknown>, closed: boolean) {
  if (!closed || !hasOnlyKeys(payload, tokenCountKeys)) return 'refused';
  const info = payload.info;
  if (info === null) return null; // reported before the first response
  if (!isPlainObject(info) || !hasOnlyKeys(info, infoKeys)) return 'refused';
  const total = countersOf(json, info.total_token_usage);
  const last = countersOf(json, info.last_token_usage);
  if (total === null || last === null || info.last_usage_includes_reasoning !== true)
    return 'refused';
  const window = info.model_context_window;
  if (window != null && (!isExactCount(json, info, 'model_context_window') || window === 0))
    return 'refused';
  return {
    total,
    last,
    contextWindow: typeof window === 'number' ? window : null,
    contextTokens: last.input,
  };
}

function readTokenCount(
  reading: Reading,
  line: JsonLine,
  payload: Record<string, unknown>,
  closed: boolean,
) {
  const json = line.json!;
  const place = `usage\n${line.index}`;
  const totals = totalsOf(json, payload, closed);
  if (totals === null) return;
  if (totals === 'refused') return breakChain(reading, place);
  const { total, last } = totals;
  const previous = reading.previous;
  if (previous === null) {
    reading.previous = total;
    // A first total starts from zero only when it equals its last response; otherwise (a resumed or
    // forked thread, or a chain started again after a refused count) it holds counts this file
    // does not prove.
    if (reading.started || !sameCounters(total, last)) {
      reading.out.push(
        gapLine(reading.frame, place, { dimension: 'usage', reason: 'missing_usage', records: 1 }),
      );
      return;
    }
    reading.started = true;
    return emitUsage(reading, place, total, json, totals);
  }
  const delta = difference(total, previous);
  if (delta === null) return breakChain(reading, place);
  reading.previous = total;
  if (isZero(delta)) return;
  emitUsage(reading, place, delta, json, totals);
}

function emitUsage(
  reading: Reading,
  place: string,
  tokens: Tokens,
  json: JsonRecord,
  { contextWindow, contextTokens }: { contextWindow: number | null; contextTokens: number | null },
) {
  if (reading.model === null) {
    reading.out.push(
      gapLine(reading.frame, place, { dimension: 'usage', reason: 'invalid_record', records: 1 }),
    );
    return;
  }
  reading.out.push(
    eventLine(
      reading.frame,
      'usage',
      place,
      {
        provider: 'openai',
        model: reading.model,
        effort: reading.effort,
        billing: null,
        tokens,
        contextWindow,
        contextTokens,
        cacheWriteTiers: null,
      },
      textOf(json.document, 'timestamp'),
    ),
  );
}

function readTurnEdge(
  reading: Reading,
  line: JsonLine,
  payload: Record<string, unknown>,
  closed: boolean,
) {
  const type = payload.type as keyof typeof turnEdges;
  const turn = textOf(payload, 'turn_id');
  if (turn === null || !closed || !hasOnlyKeys(payload, turnEdgeKeys[type])) {
    reading.out.push(
      gapLine(reading.frame, `turn\n${line.index}`, {
        dimension: 'time',
        reason: turn === null ? 'missing_time' : 'invalid_record',
        records: 1,
      }),
    );
    return;
  }
  const edge = turnEdges[type];
  reading.out.push(
    eventLine(
      reading.frame,
      'time_span',
      `turn-${edge}\n${turn}`,
      {
        span: pseudonym('codex-turn', reading.thread, turn),
        edge,
        phase: 'turn',
        activity: 'work',
        waitReason: null,
      },
      textOf(line.json!.document, 'timestamp'),
    ),
  );
}

function readTurnContext(
  reading: Reading,
  line: JsonLine,
  payload: Record<string, unknown> | null,
  closed: boolean,
) {
  // A turn context that cannot be read leaves no model: later usage is a gap, never a stale model.
  reading.model =
    closed && payload !== null && isInside(payload, turnContextKeys, turnContextCountFree)
      ? textOf(payload, 'model')
      : null;
  reading.effort = reading.model === null ? null : textOf(payload, 'effort');
  if (reading.model === null)
    reading.out.push(
      gapLine(reading.frame, `model\n${line.index}`, {
        dimension: 'usage',
        reason: 'invalid_record',
        records: 1,
      }),
    );
}

// The members of a line this adapter reads that its closed reading does not name, at every level
// it reads; an unread line of a type not known to be free of counts is named by its type. `null`
// for a line the reading does not judge.
function outsideOf(document: Record<string, unknown>, first: boolean): string[] | null {
  const payload = isPlainObject(document.payload) ? document.payload : null;
  const type = document.type;
  const read = (
    allowed: ReadonlySet<string>,
    prefix: string,
    countFreeMembers?: ReadonlySet<string>,
  ) => [
    ...outsideMembers(document, lineKeys),
    ...(payload === null ? [] : outsideMembers(payload, allowed, prefix, countFreeMembers)),
  ];
  if (first && type === 'session_meta')
    return read(sessionMetaKeys, 'session_meta.', sessionMetaCountFree);
  if (type === 'turn_context') return read(turnContextKeys, 'turn_context.', turnContextCountFree);
  if (type === interAgent)
    return payload === null
      ? [`${interAgent}.payload`]
      : read(interAgentKeys, `${interAgent}.`, interAgentKeys);
  if (type === 'event_msg') {
    if (payload === null || typeof payload.type !== 'string') return ['event_msg.payload'];
    if (payload.type === 'token_count') {
      const names = read(tokenCountKeys, 'token_count.');
      const info = payload.info;
      if (isPlainObject(info)) {
        names.push(...outsideMembers(info, infoKeys, 'token_count.info.'));
        for (const key of ['total_token_usage', 'last_token_usage'])
          if (isPlainObject(info[key]))
            names.push(...outsideMembers(info[key], counterKeys, `token_count.info.${key}.`));
      }
      return names;
    }
    if (Object.hasOwn(turnEdges, payload.type)) {
      const edge = payload.type as keyof typeof turnEdges;
      return read(turnEdgeKeys[edge], `${edge}.`);
    }
    // An event type is a value of the record: it is never shown, only that it was not known.
    return noUsageEvents.has(payload.type) ? null : [`event_msg.${OTHER}`];
  }
  if (type === 'token_usage_record' || (typeof type === 'string' && countFree.has(type)))
    return null;
  return [`type.${OTHER}`];
}

// The inter-agent line in its measured shape: it holds no count and keeps the chain of totals.
const isCountFreeInterAgent = (document: Record<string, unknown>) =>
  isInside(document, lineKeys) &&
  isPlainObject(document.payload) &&
  isInside(document.payload, interAgentKeys, interAgentKeys);

// A rollout that cannot be read as one thread is one gap of the record, whose identity no client
// version decides.
function recordGap(lines: readonly JsonLine[], telemetry: TelemetryContext): string[] {
  const recordDigest = versionFreeIdentity(
    lines.map((line) => line.json?.document ?? null),
    (document) => {
      if (document.type !== 'session_meta' || !isPlainObject(document.payload)) return document;
      const { cli_version, ...payload } = document.payload;
      return { ...document, payload };
    },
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

function decodeRollout(
  record: TelemetryRecord,
  telemetry: TelemetryContext,
  outside: OutsideReading,
): string[] {
  const { lines, incompleteTail } = readJsonLines(record, bounds);
  for (const line of lines) {
    const document = line.json?.document;
    if (document === undefined) continue;
    const names = outsideOf(document, line === lines[0]);
    if (names !== null) outside(names);
  }
  const meta = metaOf(lines);
  const thread = textOf(meta, 'id');
  if (
    meta === null ||
    thread === null ||
    !isInside(meta, sessionMetaKeys, sessionMetaCountFree) ||
    !isInside(lines[0]!.json!.document, lineKeys)
  )
    return recordGap(lines, telemetry);
  const identity = pseudonym('codex-thread', thread);
  const frame: RecordFrame = {
    schemaVersion: 2,
    adapter,
    adapterVersion,
    formatVersion: 'structure-1',
    clientVersion: clientVersionOf(meta, 'cli_version'),
    recordDigest: identity,
    telemetry,
    client: 'codex',
    session: identity,
  };
  // A gap that stands for several lines names no client version.
  const several = { ...frame, clientVersion: null };
  const reading: Reading = {
    frame,
    thread,
    out: [],
    model: null,
    effort: null,
    previous: null,
    started: false,
  };
  const invalid = lines.filter((line) => line.json === null).length + (incompleteTail ? 1 : 0);
  if (invalid > 0)
    reading.out.push(
      gapLine(several, 'lines-invalid', {
        dimension: 'source',
        reason: 'invalid_record',
        records: invalid,
      }),
    );
  // Per-response records are covered by the next cumulative total; those after the last total are
  // covered by none.
  let uncoveredRecords = 0;
  for (const line of lines.slice(1)) {
    const document = line.json?.document;
    const payload = document && isPlainObject(document.payload) ? document.payload : null;
    // Only the lines read here are judged by their members; messages and tool calls are not read.
    const closed = document !== undefined && hasOnlyKeys(document, lineKeys);
    if (document?.type === 'turn_context') readTurnContext(reading, line, payload, closed);
    else if (document?.type === 'token_usage_record') uncoveredRecords++;
    else if (document?.type === 'event_msg' && typeof payload?.type === 'string') {
      if (payload.type === 'token_count') {
        if (payload.info !== null && payload.info !== undefined) uncoveredRecords = 0;
        readTokenCount(reading, line, payload, closed);
      } else if (Object.hasOwn(turnEdges, payload.type))
        readTurnEdge(reading, line, payload, closed);
      else if (!noUsageEvents.has(payload.type)) breakChain(reading, `usage\n${line.index}`);
    }
    // The chain of totals survives only lines known to carry no count; any other line (unreadable,
    // of an unknown type or a type that is no string, an event whose payload or type cannot be
    // read, an inter-agent line in another shape) may have been a count.
    else if (document?.type === interAgent && isCountFreeInterAgent(document)) continue;
    else if (typeof document?.type !== 'string' || !countFree.has(document.type))
      breakChain(reading, `usage\n${line.index}`);
  }
  if (uncoveredRecords > 0)
    reading.out.push(
      gapLine(several, 'usage-records', {
        dimension: 'usage',
        reason: 'missing_usage',
        records: uncoveredRecords,
      }),
    );
  return reading.out;
}

/**
 * A Codex rollout (one JSON line per entry) as usage per response and turn time spans. Read by
 * structure, whatever client version wrote it (REQ-OBS-018): each line the adapter reads may carry
 * only the members the reading names, and a line with another member is outside the reading. Only
 * the client version (an attribute), the thread id (as a SHA-256 pseudonym), the turn model, the
 * cumulative token totals and the turn start and end are read; messages, reasoning, tool calls and
 * paths are not.
 */
export const codexRolloutSource: StructureTelemetrySource = Object.freeze({
  adapter,
  adapterVersion,
  reading: 'structure',
  decode: decodeRollout,
});
