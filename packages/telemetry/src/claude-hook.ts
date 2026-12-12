import type {
  TelemetryContext,
  TelemetryRecord,
  VersionedTelemetrySource,
} from '@temrax/core/observation';
import {
  parseHookRecordV2,
  type HookRecordV2,
  type TimeSpanPayload,
} from '@temrax/schema/observer-event';
import { claudeSessionPseudonym } from './claude-transcript.ts';
import { clientVersionOf } from './structure.ts';
import { hookWorktree } from './worktree.ts';
import { eventLine, gapLine, pseudonym, type RecordFrame } from './event-line.ts';
import {
  isPlainObject,
  isUtcTimestamp,
  readJsonObject,
  schemaVersionOf,
  sha256,
  textOf,
  TelemetryRecordRefusal,
} from './record.ts';

const adapter = 'claude-hook';
const adapterVersion = 1;
export const HOOK_INPUT_BYTES = 1024 * 1024;
export const HOOK_RECORD_BYTES = 4 * 1024;

// The hook events that mark time; each names its span phase and edge. Every other hook event is
// not projected.
const hookEdges = {
  SessionStart: { phase: 'session', edge: 'start' },
  SessionEnd: { phase: 'session', edge: 'end' },
  UserPromptSubmit: { phase: 'turn', edge: 'start' },
  Stop: { phase: 'turn', edge: 'end' },
  SubagentStart: { phase: 'subagent', edge: 'start' },
  SubagentStop: { phase: 'subagent', edge: 'end' },
} as const;
type HookEvent = keyof typeof hookEdges;
const isHookEvent = (value: unknown): value is HookEvent =>
  typeof value === 'string' && Object.hasOwn(hookEdges, value);

const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u;
const digest = /^[0-9a-f]{64}$/u;

/**
 * Projects the input a Claude Code hook receives on standard input to a Temrax hook record, or
 * `null` when the event marks no time. This is the privacy boundary of the hook source: it reads
 * the event name, the session id and the agent id only, and writes their SHA-256 pseudonyms; the
 * prompt, tool input and output, messages and paths in the input are never read. `at` is the
 * time the hook fired, taken by the caller.
 */
export function projectClaudeHookInput(input: unknown, at: string): string | null {
  if (!isPlainObject(input) || !isHookEvent(input.hook_event_name) || !timestamp.test(at))
    return null;
  const session = textOf(input, 'session_id');
  const agent = textOf(input, 'agent_id');
  const subagent = hookEdges[input.hook_event_name].phase === 'subagent';
  if (session === null || (subagent && agent === null)) return null;
  return JSON.stringify({
    schemaVersion: 1,
    event: input.hook_event_name,
    at,
    session: claudeSessionPseudonym(session),
    agent: subagent ? pseudonym('claude-agent', session, agent!) : null,
  });
}

// Only these scalar fields can contribute to a marker. Ignore message and tool payloads.
export function projectClaudeHookRecord(
  input: TelemetryRecord,
  at: string,
  platform: NodeJS.Platform,
  realpath: (folder: string) => string,
): string | null {
  const { document } = readJsonObject(input, HOOK_INPUT_BYTES);
  const event = document.hook_event_name;
  if (!isHookEvent(event) || !isUtcTimestamp(at)) return null;
  const session = textOf(document, 'session_id');
  const agent = textOf(document, 'agent_id');
  const turn = textOf(document, 'turn_id');
  const child = hookEdges[event].phase === 'subagent';
  if (!session?.trim() || (child && !agent?.trim())) return null;
  const version =
    clientVersionOf(document, 'client_version') ??
    clientVersionOf(document, 'version') ??
    clientVersionOf(document, 'clientVersion');
  const marker: HookRecordV2 = {
    schemaVersion: 2,
    client: 'claude-code',
    event,
    at,
    session: claudeSessionPseudonym(session),
    turn: turn?.trim() ? pseudonym('claude-turn', session, turn) : null,
    agent: child ? pseudonym('claude-agent', session, agent!) : null,
    worktree: hookWorktree(platform, textOf(document, 'cwd'), realpath),
    clientVersion: version !== null && /^v?[0-9]/u.test(version) ? version : null,
  };
  const text = JSON.stringify(marker);
  parseHookRecordV2(text);
  return text;
}

interface HookRecord {
  readonly event: HookEvent;
  readonly at: string;
  readonly session: string;
  readonly agent: string | null;
}
const recordKeys = ['agent', 'at', 'event', 'schemaVersion', 'session'];

function readHookRecord(record: TelemetryRecord): HookRecord {
  const { document } = readJsonObject(record, HOOK_RECORD_BYTES);
  const keys = Object.keys(document).sort();
  const { event, at, session, agent } = document;
  if (
    keys.length !== recordKeys.length ||
    keys.some((key, index) => key !== recordKeys[index]) ||
    !isHookEvent(event) ||
    typeof at !== 'string' ||
    !timestamp.test(at) ||
    typeof session !== 'string' ||
    !digest.test(session) ||
    (hookEdges[event].phase === 'subagent'
      ? typeof agent !== 'string' || !digest.test(agent)
      : agent !== null)
  )
    throw new TelemetryRecordRefusal();
  return { event, at, session, agent: agent as string | null };
}

function decodeHook(
  record: TelemetryRecord,
  formatVersion: string,
  telemetry: TelemetryContext,
): string[] {
  if (formatVersion === '2') return [decodeMarker(record, telemetry)];
  if (formatVersion !== '1') throw new TelemetryRecordRefusal();
  const hook = readHookRecord(record);
  const { phase, edge } = hookEdges[hook.event];
  const frame: RecordFrame = {
    adapter,
    adapterVersion,
    formatVersion,
    recordDigest: sha256(record.bytes),
    telemetry,
    client: 'claude-code',
    session: hook.session,
  };
  // Turns of a session share one span; consecutive edges pair. A subagent has its own span.
  const span =
    phase === 'session'
      ? hook.session
      : phase === 'turn'
        ? pseudonym('claude-turn', hook.session)
        : hook.agent!;
  const payload: TimeSpanPayload = { span, edge, phase, activity: 'work', waitReason: null };
  return [eventLine(frame, 'time_span', 'edge', payload, hook.at)];
}

function decodeMarker(record: TelemetryRecord, telemetry: TelemetryContext): string {
  const { text, document } = readJsonObject(record, HOOK_RECORD_BYTES);
  const base = { adapter, adapterVersion, formatVersion: '2', telemetry };
  let marker;
  try {
    marker = parseHookRecordV2(text);
  } catch {
    // Count a malformed record without storing its contents or keying a gap on a version.
    const { schemaVersion, clientVersion, ...facts } = document;
    const recordDigest = sha256(
      JSON.stringify(Object.entries(facts).sort(([a], [b]) => a.localeCompare(b))),
    );
    return gapLine({ ...base, recordDigest }, 'record', {
      dimension: 'source',
      reason: 'invalid_record',
      records: 1,
    });
  }
  const { client, event, at, session, turn, agent, worktree, clientVersion } = marker;
  const { phase, edge } = hookEdges[event];
  const span =
    phase === 'session'
      ? session
      : phase === 'turn'
        ? (turn ?? pseudonym('claude-turn', session))
        : agent!;
  const recordDigest = sha256(JSON.stringify([client, event, at, session, turn, agent, worktree]));
  return eventLine(
    {
      ...base,
      schemaVersion: 3,
      recordDigest,
      client,
      session,
      worktree,
      clientVersion,
    },
    'time_span',
    'edge',
    { span, phase, edge, activity: 'work', waitReason: null },
    at,
  );
}

/** Read the original five-member record or a closed marker with worktree evidence. */
export const claudeHookSource: VersionedTelemetrySource = Object.freeze({
  adapter,
  adapterVersion,
  reading: 'versioned',
  formatVersions: Object.freeze(['1', '2']),
  observeVersion: (record: TelemetryRecord) =>
    schemaVersionOf(readJsonObject(record, HOOK_RECORD_BYTES)),
  decode: decodeHook,
});
