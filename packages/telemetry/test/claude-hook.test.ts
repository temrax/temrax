// The hook source: the projection keeps only the event, the time and pseudonyms; the adapter
// reads the closed hook record into one time-span edge (claim 8 at the record).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  antigravityTranscriptSourceFor,
  callingSession,
  claudeHookSource,
  claudeTranscriptSource,
  codexRolloutSource,
  projectClaudeHookInput,
  readTelemetryRecord,
} from '../src/index.ts';
import { eventsOf, fixtureObject, fixtureText, gapsOf, recordOf, telemetry } from './support.ts';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const at = '2030-01-02T03:01:00.000Z';
const unattributed = { ...telemetry, context: { delivery: 'example-delivery-7' } };
const read = (value: string | object) =>
  readTelemetryRecord(claudeHookSource, recordOf(value), unattributed);
const input = (event: string, extra: object = {}) => ({
  hook_event_name: event,
  session_id: 'example-session-1',
  transcript_path: '/work/example-project/transcript.jsonl',
  cwd: '/work/example-project',
  ...extra,
});

test('the recorded hook record gives one turn-end edge at its time', () => {
  const [event, ...rest] = eventsOf(read(fixtureText('claude-hook-v1.json')));
  assert.deepEqual(rest, []);
  assert.equal(event!.kind, 'time_span');
  assert.equal(event!.occurredAt, at);
  assert.deepEqual(event!.context, {
    delivery: 'example-delivery-7',
    session: 'e'.repeat(64),
    client: 'claude-code',
  });
  assert.deepEqual(event!.payload, {
    span: sha256(['claude-turn', 'e'.repeat(64)].join('\n')),
    edge: 'end',
    phase: 'turn',
    activity: 'work',
    waitReason: null,
  });
});

test('the projection reads the event name, session and agent only, and names them by pseudonym', () => {
  const session = sha256('claude-session\nexample-session-1');
  const projected = projectClaudeHookInput(
    input('UserPromptSubmit', { prompt: 'Example prompt.' }),
    at,
  );
  assert.deepEqual(JSON.parse(projected!), {
    schemaVersion: 1,
    event: 'UserPromptSubmit',
    at,
    session,
    agent: null,
  });
  const subagent = projectClaudeHookInput(
    input('SubagentStop', {
      agent_id: 'example-agent-1',
      last_assistant_message: 'Example answer.',
    }),
    at,
  );
  assert.equal(
    JSON.parse(subagent!).agent,
    sha256(['claude-agent', 'example-session-1', 'example-agent-1'].join('\n')),
  );
  for (const event of ['SessionStart', 'SessionEnd', 'Stop', 'SubagentStart', 'SubagentStop'])
    assert.equal(
      eventsOf(read(projectClaudeHookInput(input(event, { agent_id: 'a' }), at)!))[0]!.kind,
      'time_span',
    );
  // Events that mark no time, inputs without a session or agent, and a bad time give no record.
  assert.equal(
    projectClaudeHookInput(input('PreToolUse', { tool_input: { command: 'x' } }), at),
    null,
  );
  assert.equal(projectClaudeHookInput(input('SubagentStop'), at), null);
  assert.equal(projectClaudeHookInput({ hook_event_name: 'Stop' }, at), null);
  assert.equal(projectClaudeHookInput(input('Stop'), 'yesterday'), null);
  assert.equal(projectClaudeHookInput('Stop', at), null);
});

test('session, turn and subagent edges pair by their span', () => {
  const span = (event: string, extra: object = {}) =>
    (
      eventsOf(read(projectClaudeHookInput(input(event, extra), at)!))[0]!.payload as {
        span: string;
        phase: string;
      }
    ).span;
  assert.equal(span('SessionStart'), span('SessionEnd'));
  assert.equal(span('UserPromptSubmit'), span('Stop'));
  assert.equal(span('SubagentStart', { agent_id: 'a' }), span('SubagentStop', { agent_id: 'a' }));
  assert.notEqual(
    span('SubagentStart', { agent_id: 'a' }),
    span('SubagentStart', { agent_id: 'b' }),
  );
  assert.notEqual(span('SessionStart'), span('UserPromptSubmit'));
});

test('claim 8: the valid twin is read; an invalid twin and an unknown version are gaps', () => {
  const gap = (reason: string, formatVersion: string | null) => [
    { dimension: 'source', reason, records: 1, formatVersion },
  ];
  const twin = (change: (record: Record<string, any>) => void) => {
    const record = fixtureObject('claude-hook-v1.json');
    change(record);
    return record;
  };
  for (const record of [
    twin((record) => (record.prompt = 'Example prompt.')),
    twin((record) => delete record.agent),
    twin((record) => (record.event = 'PreToolUse')),
    twin((record) => (record.at = '2030-01-02 03:01')),
    twin((record) => (record.session = 'example-session-1')),
    twin((record) => (record.agent = 'f'.repeat(64))),
    twin((record) => {
      record.event = 'SubagentStart';
      record.agent = null;
    }),
  ])
    assert.deepEqual(gapsOf(read(record)), gap('invalid_record', '1'));
  assert.deepEqual(
    gapsOf(read(twin((record) => (record.schemaVersion = 3)))),
    gap('unknown_format_version', '3'),
  );
  assert.deepEqual(
    gapsOf(read(twin((record) => delete record.schemaVersion))),
    gap('unknown_format_version', null),
  );
});

test("a mark names a session exactly as the client's own file does", () => {
  const id = '0a1b2c3d-0000-4000-8000-00000000000a';
  const input = {
    ...{ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE' },
    created_at: at,
  };
  for (const [client, variable, source, text] of [
    [
      ...['claude-code', 'CLAUDE_CODE_SESSION_ID'],
      claudeTranscriptSource,
      fixtureText('claude-transcript-2.1.334.jsonl').replaceAll('example-session-1', id),
    ],
    [
      ...['codex', 'CODEX_THREAD_ID'],
      codexRolloutSource,
      fixtureText('codex-rollout-0.171.0.jsonl').replaceAll('example-thread-1', id),
    ],
    [
      ...['antigravity', 'ANTIGRAVITY_CONVERSATION_ID'],
      antigravityTranscriptSourceFor(id),
      JSON.stringify(input) + '\n',
    ],
  ] as [string, string, typeof claudeTranscriptSource, string][]) {
    const events = eventsOf(
      readTelemetryRecord(source, recordOf(text), { ...telemetry, context: {} }),
    );
    const session = events.find((event) => event.context.session)!.context.session;
    assert.deepEqual(callingSession({ [variable]: id }), { client, session });
    // Empty, malformed, or beside the name of another client: nobody can tell who called. The
    // result of a routed worker counts its session already.
    for (const environment of [
      { [variable]: id, ROUTED_BY_TEMRAX: '1' },
      { [variable]: '' },
      { [variable]: `${id} ` },
      { CLAUDE_CODE_SESSION_ID: id, CODEX_THREAD_ID: id, [variable]: id },
    ])
      assert.equal(callingSession(environment), null);
  }
});
