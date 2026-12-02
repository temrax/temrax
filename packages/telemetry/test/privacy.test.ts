// No content leaves an adapter, even before the observer's privacy filter: no prompt, answer or
// free text, no path and no raw job, run or session id. Canaries are built at run time.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  readTelemetryRecord,
  routerResultSource,
  TelemetryRecordRefusal,
  verifyResultSource,
} from '../src/index.ts';
import { parseObserverEvent } from '@temrax/schema/observer-event';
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
    // Each line is a valid event even when the adapter is called directly, without the reader.
    parseObserverEvent(line);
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
  const run = canary('run');
  const record = { ...fixtureObject('verify-result-recorded.json'), run };
  for (const input of [record, { ...record, candidate: null }])
    for (const lines of [
      readTelemetryRecord(verifyResultSource, recordOf(input), telemetry),
      verifyResultSource.decode(recordOf(input), 'recorded-1', telemetry),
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
  assertNoContent(readTelemetryRecord(verifyResultSource, recordOf(carrying), telemetry), [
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
    () => verifyResultSource.decode(recordOf(carrying), 'recorded-1', telemetry),
    TelemetryRecordRefusal,
  );
});
