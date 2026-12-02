// No content leaves an adapter, even before the observer's privacy filter: no prompt, answer or
// free text, no path and no raw job, run or session id. Canaries are built at run time.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readTelemetryRecord, routerResultSource, verifyResultSource } from '../src/index.ts';
import { fixtureObject, recordOf, telemetry } from './support.ts';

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
    for (const text of canaries) assert.ok(!line.includes(text), `carried: ${text}`);
    for (const value of stringsOf(JSON.parse(line)))
      assert.doesNotMatch(value, /[\s/\\@]/u, `a string with space, slash or at sign: ${value}`);
  }
}

test('a router result carries no job id, cause, omission, effort or path into an event', () => {
  const job = canary('job');
  const finished = fixtureObject('router-result-v1.json');
  finished.job = job;
  finished.binding.omissions = [
    { item: pathCanary, reason: 'redacted', requiredForOperation: false },
    { item: drivePathCanary, reason: 'excluded', requiredForOperation: false },
  ];
  for (const attempt of finished.attempts) attempt.effort = sentence;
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
    const lines = readTelemetryRecord(routerResultSource, recordOf(record), telemetry);
    assertNoContent(lines, [...canaries, canary('cause').replaceAll('-', '_')]);
  }
});

test('a verify record carries no run id, scope, branch, delivery, test name, window or process', () => {
  const run = canary('run');
  const record = fixtureObject('verify-result-recorded.json');
  Object.assign(record, {
    run,
    scope: sentence,
    branch: canary('branch'),
    delivery: canary('delivery'),
    selection: { unit: { files: [pathCanary] } },
    steps: [
      { stage: 'unit', name: drivePathCanary, outcome: 'passed', seconds: 1, statuses: null },
    ],
    selected_tests: [{ stage: 'unit', name: canary('test'), seconds: 1 }],
    window: { from: canary('window'), to: '6'.repeat(40), reds: [sentence] },
    process: { note: canary('process') },
  });
  const lines = readTelemetryRecord(verifyResultSource, recordOf(record), telemetry);
  assertNoContent(lines, [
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
  const exit = { ...record, candidate: null };
  assertNoContent(readTelemetryRecord(verifyResultSource, recordOf(exit), telemetry), [run]);
});
