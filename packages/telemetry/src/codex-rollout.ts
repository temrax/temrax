import type { TelemetryContext, TelemetryRecord, TelemetrySource } from '@temrax/core/observation';
import type { UsagePayload } from '@temrax/schema/observer-event';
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

const adapter = 'codex-rollout';
const adapterVersion = 1;
// A rollout names the client version that wrote it in its first line; these are the versions this
// adapter version decodes.
const cliVersions = Object.freeze(['0.171.0-alpha.13.2']);
const bounds = { maximumBytes: 64 * 1024 * 1024, maximumLineBytes: 8 * 1024 * 1024 };

type Tokens = UsagePayload['tokens'];
const tokenKeys = {
  input: 'input_tokens',
  cachedInput: 'cached_input_tokens',
  cacheWrite: 'cache_write_input_tokens',
  output: 'output_tokens',
  reasoning: 'reasoning_output_tokens',
} as const;
// Input includes cached input and output includes reasoning in this format, which is the neutral
// form of @temrax/pricing as it stands; these two must be reported.
const requiredKeys = ['input', 'output'] as const;

function metaOf(lines: readonly JsonLine[]): Record<string, unknown> | null {
  const first = lines[0]?.json?.document;
  return first && first.type === 'session_meta' && isPlainObject(first.payload)
    ? first.payload
    : null;
}

function observeVersion(record: TelemetryRecord): string | null {
  const meta = metaOf(readJsonLines(record, bounds).lines);
  return meta ? textOf(meta, 'cli_version') : null;
}

// One cumulative counter set, each count judged by its exact JSON token; `null` when the two
// required totals are not both counts or an optional one is present but no count.
function countersOf(json: JsonRecord, holder: unknown): Tokens | null {
  if (!isPlainObject(holder)) return null;
  const tokens: Record<string, number | null> = {};
  for (const [name, key] of Object.entries(tokenKeys)) {
    if (!Object.hasOwn(holder, key)) tokens[name] = null;
    else if (typeof holder[key] === 'number' && isCountToken(json.numberToken(holder, key)))
      tokens[name] = holder[key];
    else return null;
  }
  return requiredKeys.every((name) => tokens[name] !== null) ? (tokens as Tokens) : null;
}

const sameCounters = (a: Tokens, b: Tokens) =>
  Object.keys(tokenKeys).every((name) => a[name as keyof Tokens] === b[name as keyof Tokens]);

// What a cumulative total added since the previous one; `null` for a decrease.
function difference(total: Tokens, previous: Tokens): Tokens | null {
  const delta: Record<string, number | null> = {};
  for (const name of Object.keys(tokenKeys) as (keyof Tokens)[]) {
    const now = total[name];
    const before = previous[name];
    if (now === null || before === null) delta[name] = null;
    else if (now < before) return null;
    else delta[name] = now - before;
  }
  return delta as Tokens;
}

const isZero = (tokens: Tokens) => Object.values(tokens).every((count) => !count);

interface Reading {
  readonly frame: RecordFrame;
  readonly thread: string;
  readonly out: string[];
  model: string | null;
  previous: Tokens | null;
}

function readTokenCount(reading: Reading, line: JsonLine, payload: Record<string, unknown>) {
  const info = payload.info;
  if (info === null || info === undefined) return; // reported before the first response
  const json = line.json!;
  const place = `usage\n${line.index}`;
  const usageGap = (reason: 'invalid_record' | 'missing_usage') =>
    reading.out.push(gapLine(reading.frame, place, { dimension: 'usage', reason, records: 1 }));
  const total = isPlainObject(info) ? countersOf(json, info.total_token_usage) : null;
  const last = isPlainObject(info) ? countersOf(json, info.last_token_usage) : null;
  if (!isPlainObject(info) || total === null || info.last_usage_includes_reasoning !== true)
    return usageGap('invalid_record');
  const previous = reading.previous;
  reading.previous = total;
  // The first total starts from zero only when it equals the last response; a resumed or forked
  // thread starts from counts this file does not hold.
  const delta =
    previous === null
      ? last !== null && sameCounters(total, last)
        ? total
        : null
      : difference(total, previous);
  if (delta === null) return usageGap(previous === null ? 'missing_usage' : 'invalid_record');
  if (isZero(delta)) return;
  if (reading.model === null) return usageGap('invalid_record');
  reading.out.push(
    eventLine(
      reading.frame,
      'usage',
      place,
      { provider: 'openai', model: reading.model, billing: null, tokens: delta },
      textOf(json.document, 'timestamp'),
    ),
  );
}

const turnEdges = { task_started: 'start', task_complete: 'end', turn_aborted: 'end' } as const;

function readTurnEdge(reading: Reading, line: JsonLine, payload: Record<string, unknown>) {
  const edge = turnEdges[payload.type as keyof typeof turnEdges];
  const turn = textOf(payload, 'turn_id');
  if (turn === null) {
    reading.out.push(
      gapLine(reading.frame, `turn\n${line.index}`, {
        dimension: 'time',
        reason: 'missing_time',
        records: 1,
      }),
    );
    return;
  }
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

function decodeRollout(
  record: TelemetryRecord,
  formatVersion: string,
  telemetry: TelemetryContext,
): string[] {
  if (!cliVersions.includes(formatVersion)) throw new TelemetryRecordRefusal();
  const { lines, incompleteTail } = readJsonLines(record, bounds);
  const thread = textOf(metaOf(lines), 'id');
  if (thread === null) throw new TelemetryRecordRefusal();
  const identity = pseudonym('codex-thread', thread);
  const frame: RecordFrame = {
    adapter,
    adapterVersion,
    formatVersion,
    recordDigest: identity,
    telemetry,
    client: 'codex',
    session: identity,
  };
  const reading: Reading = { frame, thread, out: [], model: null, previous: null };
  const invalid = lines.filter((line) => line.json === null).length + (incompleteTail ? 1 : 0);
  if (invalid > 0)
    reading.out.push(
      gapLine(frame, 'lines-invalid', {
        dimension: 'source',
        reason: 'invalid_record',
        records: invalid,
      }),
    );
  let usageRecords = 0;
  let counted = false;
  for (const line of lines) {
    const document = line.json?.document;
    if (!document || !isPlainObject(document.payload)) continue;
    const payload = document.payload;
    if (document.type === 'turn_context') reading.model = textOf(payload, 'model');
    else if (document.type === 'token_usage_record') usageRecords++;
    else if (document.type === 'event_msg' && payload.type === 'token_count') {
      if (payload.info !== null && payload.info !== undefined) counted = true;
      readTokenCount(reading, line, payload);
    } else if (document.type === 'event_msg' && Object.hasOwn(turnEdges, String(payload.type)))
      readTurnEdge(reading, line, payload);
  }
  // Per-response records are not counted beside the totals; without totals their usage is a gap.
  if (!counted && usageRecords > 0)
    reading.out.push(
      gapLine(frame, 'usage-records', {
        dimension: 'usage',
        reason: 'missing_usage',
        records: usageRecords,
      }),
    );
  return reading.out;
}

/**
 * A Codex rollout (one JSON line per entry) as usage per response and turn time spans. Only the
 * client version, the thread id (as a SHA-256 pseudonym), the turn model, the cumulative token
 * totals and the turn start and end are read; messages, reasoning, tool calls and paths are not.
 */
export const codexRolloutSource: TelemetrySource = Object.freeze({
  adapter,
  adapterVersion,
  formatVersions: cliVersions,
  observeVersion,
  decode: decodeRollout,
});
