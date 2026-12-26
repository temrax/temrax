import { codexThreadPseudonym } from './session-mark.ts';
import type {
  OutsideReading,
  StructureTelemetrySource,
  TelemetryContext,
  TelemetryFile,
  TelemetryRecord,
} from '@temrax/core/observation';
import type { UsagePayload } from '@temrax/schema/observer-event';
import { CodexSubagents, RolloutActivity } from './codex-subagents.ts';
import {
  eventId,
  eventLine,
  gapLine,
  pseudonym,
  usageEffort,
  withRole,
  type RecordFrame,
} from './event-line.ts';
import type { ReadingContext } from './read.ts';
import { readStructureEvents } from './read.ts';
import {
  digestOf,
  isCountToken,
  isPlainObject,
  isUtcTimestamp,
  readJsonLines,
  sha256,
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
// Version 3 reads a subagent's answers as a helper's and the plan that paid them.
const adapterVersion = 3;
// A rollout names the client version that wrote it in its first line; that version is an attribute
// of every event read from the rollout and never decides what is read. The member names below are
// the closed reading of the lines this adapter reads.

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
// A completed item can describe activity. Its own content count is never a usage total.
const noUsageEvents = keys('item_completed', 'thread_settings_applied');
const guardianAnswerKeys = keys('type', 'response_id', 'guardian', 'token_usage', 'usage_metadata');
const guardianKeys = keys('parent_turn_id', 'model', 'incomplete_error');
const itemCompletedKeys = keys(
  'type',
  'thread_id',
  'turn_id',
  'item',
  'content_token_count',
  'started_at_ms',
  'completed_at_ms',
);
const activityKeys = keys(
  'type',
  'id',
  'kind',
  'agent_thread_id',
  'agent_path',
  'model',
  'reasoning_effort',
);
const sourceKeys = keys('subagent');
const subagentKeys = keys('thread_spawn');
const otherSourceKeys = keys('other');
const spawnKeys = keys(
  'parent_thread_id',
  'depth',
  'agent_path',
  'agent_nickname',
  'agent_role',
  'agent_type',
);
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

function metaOf({ json }: JsonLine): Record<string, unknown> | null {
  const first = json?.document;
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
  /** Another thread started this one. */
  helper: boolean;
  /** Takes the gaps that an older reader left for what this one reads. */
  readonly readable: Set<string> | undefined;
  /** An answer of the client's reviewer came since the last total, where an older reader lost it. */
  reviewed: boolean;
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
  return {
    total,
    last,
    contextWindow:
      typeof window === 'number' && window > 0 && isExactCount(json, info, 'model_context_window')
        ? window
        : null,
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
  if (reading.reviewed) reading.readable?.add(eventId(reading.frame, 'gap', place));
  reading.reviewed = false;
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
  // The client names a plan only for a signed-in subscription.
  const { payload } = json.document;
  const limits = isPlainObject(payload) ? payload.rate_limits : null;
  const plan = isPlainObject(limits) ? textOf(limits, 'plan_type') : null;
  if (reading.model === null) {
    reading.out.push(
      gapLine(reading.frame, place, { dimension: 'usage', reason: 'invalid_record', records: 1 }),
    );
    return;
  }
  reading.out.push(
    eventLine(
      reading.helper ? withRole(reading.frame, 'helper') : reading.frame,
      'usage',
      place,
      {
        provider: 'openai',
        model: reading.model,
        effort: reading.effort,
        billing: plan === null ? null : 'subscription',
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
  reading.effort = reading.model === null ? null : usageEffort(textOf(payload, 'effort'));
  if (reading.model === null)
    reading.out.push(
      gapLine(reading.frame, `model\n${line.index}`, {
        dimension: 'usage',
        reason: 'invalid_record',
        records: 1,
      }),
    );
}

const threadId = codexThreadPseudonym;
const identifier = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;
const optionalText = (value: unknown) => value == null || typeof value === 'string';
const optionalCount = (json: JsonRecord, holder: Record<string, unknown>, name: string) =>
  !Object.hasOwn(holder, name) || isExactCount(json, holder, name);

function outsideLink(meta: Record<string, unknown>): string[] {
  const source = meta.source;
  if (!isPlainObject(source) || !Object.hasOwn(source, 'subagent')) return [];
  const subagent = source.subagent;
  const prefix = 'session_meta.source.';
  const names = outsideMembers(source, sourceKeys, prefix);
  if (isPlainObject(subagent)) {
    const allowed =
      Object.hasOwn(subagent, 'other') && !Object.hasOwn(subagent, 'thread_spawn')
        ? otherSourceKeys
        : subagentKeys;
    names.push(...outsideMembers(subagent, allowed, `${prefix}subagent.`));
    if (isPlainObject(subagent.thread_spawn))
      names.push(
        ...outsideMembers(subagent.thread_spawn, spawnKeys, `${prefix}subagent.thread_spawn.`),
      );
  }
  return names;
}

// An answer of the client's own reviewer, which judges what a command may do. The thread under review
// repeats it outside of its totals, so its own chain goes on. Whether the reviewer's own rollout holds
// the answer is known only after every file was read (`CodexSubagents`).
const isGuardianAnswer = (payload: Record<string, unknown>) =>
  payload.type === 'raw_response_completed' &&
  hasOnlyKeys(payload, guardianAnswerKeys) &&
  textOf(payload, 'response_id') !== null &&
  isPlainObject(payload.guardian) &&
  hasOnlyKeys(payload.guardian, guardianKeys);
const responseOf = (id: string) => pseudonym('codex-response', id);

// The two parent fields can corroborate one another. A malformed nested claim must not
// silently fall back to the other field. This check affects only the subagent reading.
function parentOf(meta: Record<string, unknown>, json: JsonRecord): string | null | undefined {
  const direct = meta.parent_thread_id;
  const subagent = isPlainObject(meta.source) ? meta.source.subagent : undefined;
  if (subagent === undefined) {
    if (direct == null) return undefined;
    return identifier(direct) ? direct : null;
  }
  if (outsideLink(meta).length > 0) return null;
  // Other client tasks, such as compaction, use a string instead of a spawn record.
  if (typeof subagent === 'string' && direct == null) return undefined;
  if (!isPlainObject(subagent)) return null;
  // A task of the client itself, such as its reviewer, names its thread beside its kind.
  if (typeof subagent.other === 'string')
    return direct == null ? undefined : identifier(direct) ? direct : null;
  const spawn = subagent.thread_spawn;
  if (
    !isPlainObject(spawn) ||
    !identifier(spawn.parent_thread_id) ||
    (direct != null && direct !== spawn.parent_thread_id) ||
    !optionalCount(json, spawn, 'depth') ||
    ![spawn.agent_path, spawn.agent_nickname, spawn.agent_role, spawn.agent_type].every(
      optionalText,
    )
  )
    return null;
  return spawn.parent_thread_id;
}

function invalidActivity(reading: Reading, place: string) {
  reading.out.push(
    gapLine(reading.frame, `subagent-invalid\n${place}`, {
      dimension: 'time',
      reason: 'invalid_record',
      records: 1,
    }),
  );
}

interface ActivityReading {
  readonly subagents: RolloutActivity;
  readonly outside: OutsideReading;
  readonly fork: boolean;
  /** No boundary, a proven boundary, or a malformed boundary. */
  readonly firstOrdinal: number | undefined | null;
}

function historyStart(json: JsonRecord, meta: Record<string, unknown>) {
  const ordinal = meta.subagent_history_start_ordinal;
  if (ordinal === undefined) return undefined;
  return typeof ordinal === 'number' && isExactCount(json, meta, 'subagent_history_start_ordinal')
    ? ordinal
    : null;
}

function historyOf(activity: ActivityReading, json: JsonRecord, parent: unknown, thread: string) {
  if (activity.fork && identifier(parent) && parent !== thread) return 'inherited';
  const { firstOrdinal } = activity;
  const { ordinal } = json.document;
  if (!optionalCount(json, json.document, 'ordinal')) return 'invalid';
  if (firstOrdinal === undefined) return 'own';
  if (firstOrdinal === null || typeof ordinal !== 'number') return 'invalid';
  return ordinal < firstOrdinal ? 'inherited' : 'own';
}

function readActivity(
  reading: Reading,
  activity: ActivityReading,
  line: JsonLine,
  payload: Record<string, unknown>,
) {
  const item = payload.item;
  if (!isPlainObject(item) || item.type !== 'SubAgentActivity') return;
  const json = line.json!;
  const { document } = json;
  const { subagents } = activity;
  const names = [
    ...outsideMembers(document, lineKeys),
    ...outsideMembers(payload, itemCompletedKeys, 'item_completed.'),
    ...outsideMembers(item, activityKeys, 'item_completed.item.'),
  ];
  activity.outside(names);
  const { kind, agent_thread_id: child, id } = item;
  const { thread_id: parent, turn_id: turn } = payload;
  const { timestamp } = document;
  const history = historyOf(activity, json, parent, reading.thread);
  if (history === 'inherited' && names.length === 0) return;
  if (
    names.length > 0 ||
    history !== 'own' ||
    !identifier(parent) ||
    parent !== reading.thread ||
    !identifier(child) ||
    child === parent ||
    !identifier(turn) ||
    !identifier(id) ||
    !isUtcTimestamp(timestamp) ||
    !['started_at_ms', 'completed_at_ms', 'content_token_count'].every((name) =>
      optionalCount(json, payload, name),
    ) ||
    ![item.agent_path, item.model, item.reasoning_effort].every(optionalText) ||
    (kind !== 'started' && kind !== 'completed' && kind !== 'interacted' && kind !== 'interrupted')
  ) {
    if (history !== 'inherited' && identifier(child)) subagents.invalid.add(threadId(child));
    else invalidActivity(reading, identifier(id) ? `item\n${id}` : sha256(json.text));
    return;
  }
  subagents.add({
    frame: reading.frame,
    turn: pseudonym('codex-turn', reading.frame.recordDigest, turn),
    child: threadId(child),
    item: pseudonym('codex-item', reading.frame.recordDigest, id),
    kind,
    at: timestamp,
  });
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
    return [
      ...read(sessionMetaKeys, 'session_meta.', sessionMetaCountFree),
      ...(payload === null ? [] : outsideLink(payload)),
    ];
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
    return noUsageEvents.has(payload.type) || isGuardianAnswer(payload)
      ? null
      : [`event_msg.${OTHER}`];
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
function recordGap(record: TelemetryRecord | TelemetryFile, telemetry: TelemetryContext): string[] {
  const recordDigest = versionFreeIdentity(record, (document) => {
    if (document.type !== 'session_meta' || !isPlainObject(document.payload)) return document;
    const { cli_version, ...payload } = document.payload;
    return { ...document, payload };
  });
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

const rolloutFrame = (telemetry: TelemetryContext) => ({
  schemaVersion: 2 as const,
  adapter,
  adapterVersion,
  formatVersion: 'structure-1',
  telemetry,
  client: 'codex',
});

interface Start {
  readonly reading: Reading;
  readonly activity: ActivityReading;
}

/** What the first line says about the thread, or `null` when it names none. */
function startOf(
  line: JsonLine,
  telemetry: ReadingContext,
  outside: OutsideReading,
  subagents: RolloutActivity,
): Start | null {
  const meta = metaOf(line);
  const thread = textOf(meta, 'id');
  const first = line.json;
  if (
    first === null ||
    meta === null ||
    thread === null ||
    !isInside(meta, sessionMetaKeys, sessionMetaCountFree) ||
    !isInside(first.document, lineKeys)
  )
    return null;
  const identity = threadId(thread);
  const reading: Reading = {
    frame: {
      ...rolloutFrame(telemetry),
      clientVersion: clientVersionOf(meta, 'cli_version'),
      recordDigest: identity,
      session: identity,
    },
    thread,
    out: [],
    model: null,
    effort: null,
    previous: null,
    started: false,
    helper: false,
    readable: telemetry.readable,
    reviewed: false,
  };
  const parent = parentOf(meta, first);
  if (parent !== undefined) {
    if (parent === null || parent === thread || !identifier(thread))
      subagents.invalid.add(identity);
    else {
      subagents.link = { child: identity, parent: threadId(parent) };
      reading.helper = true;
      const place = 'subagent\ninvalid_record';
      telemetry.readable?.add(eventId(reading.frame, 'gap', place));
    }
  }
  const activity: ActivityReading = {
    subagents,
    outside,
    fork: identifier(meta.forked_from_id) || identifier(parent),
    firstOrdinal: historyStart(first, meta),
  };
  return { reading, activity };
}

function decodeRollout(
  record: TelemetryRecord | TelemetryFile,
  telemetry: ReadingContext,
  outside: OutsideReading,
  subagents: RolloutActivity,
): string[] {
  let start = null as Start | null;
  let lines = 0;
  let invalid = 0;
  // Per-response records are covered by the next cumulative total; those after the last total are
  // covered by none.
  let uncoveredRecords = 0;
  const readNext = ({ reading, activity }: Start, line: JsonLine) => {
    const document = line.json?.document;
    const payload = document && isPlainObject(document.payload) ? document.payload : null;
    // Only the lines read here are judged by their members; messages and tool calls are not read.
    const closed = document !== undefined && hasOnlyKeys(document, lineKeys);
    if (document?.type === 'turn_context') readTurnContext(reading, line, payload, closed);
    else if (document?.type === 'token_usage_record') {
      uncoveredRecords++;
      const response = textOf(payload, 'response_id');
      if (reading.helper && response !== null)
        activity.subagents.responses.add(responseOf(response));
    } else if (document?.type === 'event_msg' && typeof payload?.type === 'string') {
      if (payload.type === 'token_count') {
        if (payload.info !== null && payload.info !== undefined) uncoveredRecords = 0;
        readTokenCount(reading, line, payload, closed);
      } else if (Object.hasOwn(turnEdges, payload.type))
        readTurnEdge(reading, line, payload, closed);
      else if (payload.type === 'item_completed') readActivity(reading, activity, line, payload);
      else if (isGuardianAnswer(payload)) {
        const response = responseOf(textOf(payload, 'response_id')!);
        activity.subagents.repeated.push({
          ...{ frame: reading.frame, place: `usage\n${line.index}`, response },
        });
        reading.reviewed = true;
      } else if (!noUsageEvents.has(payload.type)) breakChain(reading, `usage\n${line.index}`);
    }
    // The chain of totals survives only lines known to carry no count; any other line (unreadable,
    // of an unknown type or a type that is no string, an event whose payload or type cannot be
    // read, an inter-agent line in another shape) may have been a count.
    else if (document?.type === interAgent && isCountFreeInterAgent(document)) return;
    // A helper's file repeats the head of the thread that started it, right after its own.
    else if (
      document?.type === 'session_meta' &&
      reading.helper &&
      lines === 1 &&
      payload !== null &&
      isInside(payload, sessionMetaKeys, sessionMetaCountFree)
    )
      return;
    else if (typeof document?.type !== 'string' || !countFree.has(document.type))
      breakChain(reading, `usage\n${line.index}`);
  };
  const incompleteTail = readJsonLines(record, (line) => {
    const document = line.json?.document;
    const names = document === undefined ? null : outsideOf(document, lines === 0);
    if (names !== null) outside(names);
    if (document === undefined) invalid++;
    if (lines === 0) start = startOf(line, telemetry, outside, subagents);
    else if (start !== null) readNext(start, line);
    lines++;
  });
  if (start === null) return recordGap(record, telemetry);
  const { frame, out } = start.reading;
  // A gap that stands for several lines names no client version.
  const several = { ...frame, clientVersion: null };
  if (incompleteTail) invalid++;
  if (invalid > 0)
    out.unshift(
      gapLine(several, 'lines-invalid', {
        dimension: 'source',
        reason: 'invalid_record',
        records: invalid,
      }),
    );
  if (uncoveredRecords > 0)
    out.push(
      gapLine(several, 'usage-records', {
        dimension: 'usage',
        reason: 'missing_usage',
        records: uncoveredRecords,
      }),
    );
  return out;
}

/**
 * One rollout, read by structure (REQ-OBS-018). A lone file cannot prove a cross-thread pair.
 * Use createCodexRolloutReading for a collection that can include both parent and child.
 */
export const codexRolloutSource: StructureTelemetrySource = Object.freeze({
  adapter,
  adapterVersion,
  reading: 'structure',
  decode(
    record: TelemetryRecord | TelemetryFile,
    telemetry: TelemetryContext,
    outside: OutsideReading,
  ) {
    const activity = new RolloutActivity();
    const lines = decodeRollout(record, telemetry, outside, activity);
    const subagents = new CodexSubagents();
    subagents.include(activity);
    return lines.concat(subagents.lines(rolloutFrame(telemetry)));
  },
});

/**
 * One collection with a shared telemetry context. Read each selected file, then take
 * the subagent lines once after the last file. Both readings use the reader's guard.
 * File-local usage and turn events keep their original order and line numbers.
 */
export function createCodexRolloutReading(telemetry: ReadingContext) {
  const records: RolloutActivity[] = [];
  function read(
    record: TelemetryRecord | TelemetryFile,
    outside?: OutsideReading,
    remember?: (activity: ReturnType<typeof summary>) => void,
  ) {
    const activity = new RolloutActivity();
    const result = readStructureEvents(
      codexRolloutSource,
      () => digestOf(record),
      telemetry,
      (context, report) => decodeRollout(record, context, report, activity),
      outside,
    );
    if (result.accepted) {
      records.push(activity);
      remember?.(summary(activity));
    }
    return result.lines;
  }
  // Cross-file markers are joined again even if only one file was updated.
  // Only helpers need the answer identities. Never retain a rollout's text.
  function summary(activity: RolloutActivity) {
    const { link, invalid, markers, repeated, responses } = activity;
    return {
      link,
      invalid: [...invalid],
      markers: markers.map(({ frame: { telemetry: _, ...frame }, ...rest }) => ({
        ...rest,
        frame,
      })),
      repeated: repeated.map(({ frame: { telemetry: _, ...frame }, ...rest }) => ({
        ...rest,
        frame,
      })),
      responses: link ? [...responses] : [],
    };
  }
  function reuse(saved: ReturnType<typeof summary>) {
    const activity = new RolloutActivity();
    if (saved.link) activity.link = saved.link;
    for (const id of saved.invalid) activity.invalid.add(id);
    for (const id of saved.responses) activity.responses.add(id);
    for (const item of saved.markers)
      activity.markers.push({ ...item, frame: { ...item.frame, telemetry } });
    for (const item of saved.repeated)
      activity.repeated.push({ ...item, frame: { ...item.frame, telemetry } });
    records.push(activity);
  }
  function subagentLines() {
    return readStructureEvents(
      codexRolloutSource,
      () => pseudonym('codex-subagents'),
      telemetry,
      (context) => {
        const subagents = new CodexSubagents();
        for (const record of records) subagents.include(record);
        return subagents.lines(rolloutFrame(context));
      },
    ).lines;
  }
  return { read, subagentLines, reuse };
}
