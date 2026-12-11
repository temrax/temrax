import type {
  TelemetryContext,
  TelemetryRecord,
  VersionedTelemetrySource,
} from '@temrax/core/observation';
import type { TimeSpanPayload } from '@temrax/schema/observer-event';
import { claudeSessionPseudonym } from './claude-transcript.ts';
import { eventLine, pseudonym, type RecordFrame } from './event-line.ts';
import {
  isPlainObject,
  readJsonObject,
  schemaVersionOf,
  sha256,
  textOf,
  TelemetryRecordRefusal,
} from './record.ts';

const adapter = 'claude-hook';
const adapterVersion = 1;
const maximumRecordBytes = 4 * 1024;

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

interface HookRecord {
  readonly event: HookEvent;
  readonly at: string;
  readonly session: string;
  readonly agent: string | null;
}
const recordKeys = ['agent', 'at', 'event', 'schemaVersion', 'session'];

function readHookRecord(record: TelemetryRecord): HookRecord {
  const { document } = readJsonObject(record, maximumRecordBytes);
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

/**
 * A Temrax hook record (written by `projectClaudeHookInput` when the hook fires) as one time-span
 * edge of a session, a turn or a subagent. Version 1, closed: exactly its five keys.
 */
export const claudeHookSource: VersionedTelemetrySource = Object.freeze({
  adapter,
  adapterVersion,
  reading: 'versioned',
  formatVersions: Object.freeze(['1']),
  observeVersion: (record: TelemetryRecord) =>
    schemaVersionOf(readJsonObject(record, maximumRecordBytes)),
  decode: decodeHook,
});
