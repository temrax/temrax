// No content leaves an adapter, even before the observer's privacy filter: no prompt, answer or
// free text, no path and no raw job, run or session id. Canaries are built at run time.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  claudeHookSource,
  claudeTranscriptSource,
  codexRolloutSource,
  projectClaudeHookInput,
  readTelemetryRecord,
  routerResultSource,
  TelemetryRecordRefusal,
  verifyResultSource,
} from '../src/index.ts';
import { readObserverEvent } from '@temrax/schema/observer-event';
import { fixtureObject, fixtureText, recordOf, telemetry } from './support.ts';

const canary = (label: string) => ['canary', label, 'f00d'].join('-');
const pathCanary = ['', 'work', 'project', canary('path'), 'file.ts'].join('/');
const drivePathCanary = ['X:', 'work', canary('drive'), 'file.ts'].join('\\');
const sentence = `Please review ${canary('prompt')} and answer ${canary('answer')}`;

function stringsOf(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(stringsOf);
  if (value && typeof value === 'object') return Object.values(value).flatMap(stringsOf);
  return [];
}

function assertNoContent(lines: readonly string[], canaries: readonly string[]) {
  assert.ok(lines.length > 0);
  for (const line of lines) {
    // Each line is a valid event even when the adapter is called directly, without the reader.
    readObserverEvent(line);
    for (const text of canaries) assert.ok(!line.includes(text), `carried: ${text}`);
    for (const value of stringsOf(JSON.parse(line)))
      assert.doesNotMatch(value, /[\s/\\@]/u, `a string with space, slash or at sign: ${value}`);
  }
}

test('a router result carries no job id, cause, omission, free-text effort or path into an event', () => {
  const job = canary('job');
  const finished = fixtureObject('router-result-v1.json');
  finished.job = job;
  finished.binding.omissions = [
    { item: pathCanary, reason: 'redacted', requiredForOperation: false },
    { item: drivePathCanary, reason: 'excluded', requiredForOperation: false },
  ];
  for (const attempt of finished.attempts) attempt.effort = sentence;
  finished.attempts[1].priceCatalog = drivePathCanary;
  const blocked = {
    schemaVersion: 1,
    job,
    operation: 'review',
    route: 'api-first',
    status: 'blocked',
    binding: { ...finished.binding },
    attempts: [
      { ...finished.attempts[0], model: pathCanary, usage: { inputTokens: 1, outputTokens: 1 } },
    ],
    cause: canary('cause').replaceAll('-', '_'),
  };
  const canaries = [job, canary('path'), canary('drive'), canary('prompt'), canary('answer')];
  for (const record of [finished, blocked]) {
    for (const lines of [
      readTelemetryRecord(routerResultSource, recordOf(record), telemetry),
      routerResultSource.decode(recordOf(record), '1', telemetry),
    ])
      assertNoContent(lines, [...canaries, canary('cause').replaceAll('-', '_')]);
  }
});

test('a verify record carries no run id; one with scope, branch, steps or paths is not read', () => {
  const bound = { ...telemetry, context: { delivery: 'example-delivery-7' } };
  const run = canary('run');
  const record = { ...fixtureObject('verify-result-recorded.json'), run };
  for (const input of [record, { ...record, candidate: null }])
    for (const lines of [
      readTelemetryRecord(verifyResultSource, recordOf(input), bound),
      verifyResultSource.decode(recordOf(input), 'recorded-1', bound),
    ])
      assertNoContent(lines, [run]);
  const carrying = {
    ...record,
    scope: sentence,
    branch: canary('branch'),
    delivery: canary('delivery'),
    selection: { unit: { files: [pathCanary] } },
    steps: [{ stage: 'unit', name: drivePathCanary, outcome: 'passed' }],
    selected_tests: [{ stage: 'unit', name: canary('test'), seconds: 1 }],
    window: { from: canary('window'), reds: [sentence] },
    process: { note: canary('process') },
  };
  assertNoContent(readTelemetryRecord(verifyResultSource, recordOf(carrying), bound), [
    run,
    canary('prompt'),
    canary('answer'),
    canary('branch'),
    canary('delivery'),
    canary('path'),
    canary('drive'),
    canary('test'),
    canary('window'),
    canary('process'),
  ]);
  assert.throws(
    () => verifyResultSource.decode(recordOf(carrying), 'recorded-1', bound),
    TelemetryRecordRefusal,
  );
});

test('a Claude transcript carries no prompt, answer, tool content, path, branch or raw id', () => {
  const session = canary('session');
  const text = fixtureText('claude-transcript-2.1.334.jsonl')
    .replaceAll('example-session-1', session)
    .replaceAll('Example prompt text.', sentence)
    .replaceAll('Example answer text.', canary('answer'))
    .replaceAll('Example reasoning text.', canary('reasoning'))
    .replaceAll('Example tool output.', JSON.stringify(drivePathCanary).slice(1, -1))
    .replaceAll('/work/example-project', pathCanary)
    .replaceAll('example-branch', canary('branch'))
    .replaceAll('example-request-1', canary('request'))
    .replaceAll('"command":"example"', `"command":${JSON.stringify(canary('command'))}`);
  const record = recordOf(text);
  for (const lines of [
    readTelemetryRecord(claudeTranscriptSource, record, telemetry),
    claudeTranscriptSource.decode(record, telemetry, () => {}),
  ])
    assertNoContent(lines, [
      session,
      canary('prompt'),
      canary('answer'),
      canary('reasoning'),
      canary('drive'),
      canary('path'),
      canary('branch'),
      canary('request'),
      canary('command'),
    ]);
});

test('a Codex rollout carries no message, path or raw thread id', () => {
  const thread = canary('thread');
  const text = fixtureText('codex-rollout-0.171.0.jsonl')
    .replaceAll('example-thread-1', thread)
    .replaceAll('Example prompt.', sentence)
    .replaceAll('Example answer.', canary('answer'))
    .replaceAll('/work/example-project', pathCanary)
    .replaceAll('example-response-1', canary('response'));
  const record = recordOf(text);
  for (const lines of [
    readTelemetryRecord(codexRolloutSource, record, telemetry),
    codexRolloutSource.decode(record, telemetry, () => {}),
  ])
    assertNoContent(lines, [
      thread,
      canary('prompt'),
      canary('answer'),
      canary('path'),
      canary('response'),
    ]);
});

test('a hook projection keeps no prompt, message, tool content, path or raw id', () => {
  const session = canary('session');
  const agent = canary('agent');
  const at = '2030-01-02T03:01:00.000Z';
  for (const event of ['UserPromptSubmit', 'Stop', 'SubagentStop', 'PreToolUse']) {
    const projected = projectClaudeHookInput(
      {
        hook_event_name: event,
        session_id: session,
        agent_id: agent,
        transcript_path: pathCanary,
        cwd: drivePathCanary,
        prompt: sentence,
        last_assistant_message: canary('answer'),
        tool_input: { command: canary('command') },
      },
      at,
    );
    if (projected === null) continue;
    for (const text of [
      session,
      agent,
      canary('path'),
      canary('drive'),
      canary('prompt'),
      canary('answer'),
      canary('command'),
    ])
      assert.ok(!projected.includes(text), `projected: ${text}`);
    assertNoContent(readTelemetryRecord(claudeHookSource, recordOf(projected), telemetry), [
      session,
      agent,
    ]);
  }
});
