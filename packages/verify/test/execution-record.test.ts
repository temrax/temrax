// Claim 8 at the execution record: the outcome class, helper failure and environment are read
// exactly; an unknown version is refused; each valid twin reads.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { HelperFailureRecord } from '@temrax/supervisor/execution';
import {
  executionRecordText,
  ExecutionRecordRefusal,
  readExecutionRecord,
  type ExecutionRecord,
} from '../src/index.ts';

const cause = {
  call: 'stream',
  executable: 'toy-helper/keeper',
  code: 'UNKNOWN',
  errno: -4094,
  status: null,
  signal: null,
  detail: 'toy detail',
};
const policyRecord: NonNullable<HelperFailureRecord['policy']> = {
  log: 'Microsoft-Windows-CodeIntegrity/Operational',
  event: 3077,
  record: 4711,
  time: '2026-12-04T10:00:00.0000000Z',
  policyName: 'Toy policy',
  policyId: '{toy}',
  status: '0xc0e90002',
};
const ended: ExecutionRecord = {
  schemaVersion: 1,
  kind: 'verify-execution',
  dispatch: 'a'.repeat(64),
  outcome: 'ended',
  exit: 0,
  failure: null,
  jobDirectory: 'free',
  cancel: null,
  tree: 'intact',
  environment: {
    platform: 'win32',
    arch: 'x64',
    host: 'b'.repeat(64),
    helper: { path: 'toy-helper/keeper.exe', sha256: 'c'.repeat(64) },
    policy: { smartAppControl: 'on', codeIntegrityLog: 'readable' },
  },
  endedAt: '2026-12-04T10:00:01.250Z',
};
const blocked: ExecutionRecord = {
  ...ended,
  outcome: 'policy_blocked',
  exit: null,
  tree: 'unknown',
  failure: { outcome: 'policy_blocked', cause, evidence: 'recorded', policy: policyRecord },
};
const startFailed: ExecutionRecord = {
  ...blocked,
  outcome: 'helper_start_failed',
  failure: { outcome: 'helper_start_failed', cause, evidence: 'no_record', policy: null },
};
const unconfirmed: ExecutionRecord = {
  ...startFailed,
  outcome: 'end_unconfirmed',
  jobDirectory: 'locked',
};
const refused: ExecutionRecord = {
  ...ended,
  outcome: 'launch_refused',
  exit: null,
  tree: 'unknown',
};

const text = (value: unknown) =>
  // Canonical text of a deliberately invalid value, built without the checking writer.
  JSON.stringify(sortKeys(value));
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value !== 'object' || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort())
    out[key] = sortKeys((value as Record<string, unknown>)[key]);
  return out;
}
const refuses = (
  value: unknown,
  code: 'invalid_document' | 'unsupported_version' = 'invalid_document',
) =>
  assert.throws(
    () => readExecutionRecord(typeof value === 'string' ? value : text(value)),
    (error) => error instanceof ExecutionRecordRefusal && error.code === code,
    typeof value === 'string' ? value.slice(0, 80) : JSON.stringify(value).slice(0, 200),
  );

test('each outcome class reads with its own failure, lock and tree state', () => {
  for (const record of [
    ended,
    { ...ended, exit: null },
    { ...ended, exit: 4294967295, tree: 'changed' as const },
    {
      ...ended,
      environment: { ...ended.environment, helper: null, policy: null, platform: 'linux' },
    },
    blocked,
    startFailed,
    unconfirmed,
    { ...unconfirmed, failure: null },
    { ...ended, cancel: 'runtime_limit' as const },
    { ...ended, exit: 1, cancel: 'requested' as const },
    refused,
  ])
    assert.deepEqual(readExecutionRecord(executionRecordText(record)), record);
});

test('an unknown version is refused; the supported twin reads', () => {
  refuses({ ...ended, schemaVersion: 3 }, 'unsupported_version');
  assert.equal(
    readExecutionRecord(
      text({
        ...ended,
        schemaVersion: 2,
        inputs: { before: 'd'.repeat(64), after: 'd'.repeat(64) },
      }),
    ).schemaVersion,
    2,
  );
  refuses({ ...ended, schemaVersion: 2 });
  refuses({ ...ended, schemaVersion: 2, inputs: { before: 'd'.repeat(64) } });
  refuses({
    ...refused,
    schemaVersion: 2,
    inputs: { before: 'd'.repeat(64), after: 'd'.repeat(64) },
  });
  refuses(text(ended).replace('"schemaVersion":1', '"schemaVersion":1.0'));
  refuses({ ...ended, schemaVersion: 0 });
  assert.equal(readExecutionRecord(text(ended)).schemaVersion, 1);
});

test('a record that breaks a rule of the outcome classes is refused', () => {
  const cases: unknown[] = [
    // A policy block only with a recorded policy record of the helper.
    { ...blocked, failure: { ...blocked.failure!, evidence: 'no_record' } },
    { ...blocked, failure: { ...blocked.failure!, policy: null } },
    { ...blocked, failure: { ...blocked.failure!, policy: { ...policyRecord, event: 3033 } } },
    { ...startFailed, failure: { ...startFailed.failure!, evidence: 'recorded' } },
    // A helper class carries its own failure; other classes carry none, except an unconfirmed end.
    { ...blocked, failure: null },
    { ...blocked, failure: startFailed.failure },
    { ...ended, failure: startFailed.failure },
    { ...refused, failure: startFailed.failure },
    // Locked exactly for an unconfirmed end; an exit code and a changed tree only for an end.
    { ...unconfirmed, jobDirectory: 'free' },
    { ...ended, jobDirectory: 'locked' },
    { ...refused, exit: 0 },
    { ...unconfirmed, tree: 'changed' },
    { ...ended, exit: -1 },
    { ...ended, exit: 4294967296 },
    { ...ended, outcome: 'stopped' },
    { ...ended, tree: 'dirty' },
    { ...ended, cancel: 'stopped' },
    { ...ended, cancel: undefined },
    // Closed structure, value forms.
    { ...ended, extra: true },
    { ...ended, kind: 'verify-dispatch' },
    { ...ended, dispatch: 'A'.repeat(64) },
    { ...ended, endedAt: '2026-12-04 10:00:00Z' },
    { ...ended, endedAt: '2026-13-04T10:00:00Z' },
    { ...ended, environment: { ...ended.environment, host: 'b'.repeat(63) } },
    { ...ended, environment: { ...ended.environment, platform: 'Win32' } },
    {
      ...ended,
      environment: { ...ended.environment, helper: { path: '', sha256: 'c'.repeat(64) } },
    },
    {
      ...ended,
      environment: {
        ...ended.environment,
        policy: { smartAppControl: 'maybe', codeIntegrityLog: 'readable' },
      },
    },
    { ...startFailed, failure: { ...startFailed.failure!, cause: { ...cause, errno: 1.5 } } },
    {
      ...startFailed,
      failure: { ...startFailed.failure!, cause: { ...cause, detail: 'x'.repeat(4097) } },
    },
    { ...startFailed, failure: { ...startFailed.failure!, cause: { ...cause, extra: null } } },
  ];
  for (const value of cases) refuses(value);
  // Bytes that are not the record's canonical form, reserved keys and oversized text.
  refuses(JSON.stringify(ended));
  refuses(text(ended).replace('{', '{"__proto__":{},'));
  refuses(text(ended).replace('"exit":0', '"exit":0,"exit":0'));
  refuses(text(ended) + ' ');
  refuses('x'.repeat(64 * 1024 + 1));
  refuses('null');
});
