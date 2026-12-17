// What the supervisor and slots reported for one dispatch, kept beside the step record (record
// 0007 decision 3, REQ-CORE-012): the outcome class, the helper failure with its cause unchanged,
// whether the job directory stays locked, whether the bound tree was intact after the command,
// and the environment it ran in. It is evidence on the host (stored in the evidence store and named
// by its digest in the journal), not a shared verify record: it holds the helper's path and the
// cause as the operating system gave it.
import type { HelperFailureRecord } from '@temrax/supervisor/execution';
import { canonicalJson, sha256 } from './canonical.ts';

/**
 * How a dispatched command ended, as the supervisor and slots proved it: `ended` (the job's end is
 * confirmed; `exit` is its code, or `null` when the supervisor confirmed the end without one),
 * `launch_refused` (the job provably never started, no helper failure), `helper_start_failed` and
 * `policy_blocked` (the helper failed while the job is proven not running), `end_unconfirmed` (the
 * job may still run; its job directory stays locked).
 */
export type ExecutionOutcome =
  'ended' | 'launch_refused' | 'helper_start_failed' | 'policy_blocked' | 'end_unconfirmed';
export const executionOutcomes: readonly ExecutionOutcome[] = [
  'ended',
  'launch_refused',
  'helper_start_failed',
  'policy_blocked',
  'end_unconfirmed',
];

/** The native helper the supervisor ran the job with: its path and the SHA-256 of its bytes. */
export interface HelperIdentity {
  readonly path: string;
  readonly sha256: string;
}
/** Application-control state of the host, as context; never the cause of a failure. */
export interface PolicyState {
  readonly smartAppControl: 'on' | 'evaluation' | 'off' | 'unknown';
  readonly codeIntegrityLog: 'readable' | 'unreadable';
}
export interface ExecutionEnvironment {
  /** Host platform and architecture. On macOS the platform includes version, mechanism and GUI domain. */
  readonly platform: string;
  readonly arch: string;
  /** SHA-256 pseudonym of the host; results of another host are never taken over. */
  readonly host: string;
  readonly helper: HelperIdentity | null;
  /** `null` where the platform keeps no application-control state (everything but Windows). */
  readonly policy: PolicyState | null;
}
export interface ExecutionRecord {
  readonly schemaVersion: 1;
  readonly kind: 'verify-execution';
  /** SHA-256 of the dispatch record. */
  readonly dispatch: string;
  readonly outcome: ExecutionOutcome;
  readonly exit: number | null;
  /** The helper failure, for the helper classes and an unconfirmed end the helper caused. */
  readonly failure: HelperFailureRecord | null;
  /** `locked` exactly when the end is unconfirmed: nothing may reuse the job directory. */
  readonly jobDirectory: 'free' | 'locked';
  /**
   * Why the slot API stopped the job, when it did: an operator's request or the hold's runtime limit.
   * A stopped command has no recorded completion, whatever its exit code.
   */
  readonly cancel: 'requested' | 'runtime_limit' | null;
  /** Whether the bound tree was still on disk unchanged once the command ended. */
  readonly tree: 'intact' | 'changed' | 'unknown';
  readonly environment: ExecutionEnvironment;
  readonly endedAt: string;
}
/**
 * Version 2 adds the digest of the step's effective inputs right before and right after the command
 * (`null` without a confirmed end): an original whose inputs moved while it ran is never taken over.
 */
export interface ExecutionRecordV2 extends Omit<ExecutionRecord, 'schemaVersion'> {
  readonly schemaVersion: 2;
  readonly inputs: { readonly before: string; readonly after: string } | null;
}
export type AnyExecutionRecord = ExecutionRecord | ExecutionRecordV2;

export type ExecutionRecordRefusalCode = 'invalid_document' | 'unsupported_version';
export class ExecutionRecordRefusal extends Error {
  readonly code: ExecutionRecordRefusalCode;
  constructor(code: ExecutionRecordRefusalCode) {
    super(code);
    this.name = 'ExecutionRecordRefusal';
    this.code = code;
  }
}

export const maximumExecutionRecordBytes = 64 * 1024;
const maximumText = 4096;
const digestPattern = /^[0-9a-f]{64}$/u;
const identifierPattern = /^[a-z][a-z0-9_-]{0,63}$/u;
const timestampPattern =
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?Z$/u;
const reservedKeys = new Set(['__proto__', 'constructor', 'prototype']);
const invalid = () => new ExecutionRecordRefusal('invalid_document');

type Value = Record<string, unknown>;
const isObject = (value: unknown): value is Value =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const hasKeys = (value: Value, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const isText = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= maximumText && value.isWellFormed();
const isNullableText = (value: unknown) => value === null || isText(value);
const isInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value);
const isNullableInteger = (value: unknown) => value === null || isInteger(value);
const isDigest = (value: unknown) => typeof value === 'string' && digestPattern.test(value);
const isTimestamp = (value: unknown) =>
  typeof value === 'string' && timestampPattern.test(value) && Number.isFinite(Date.parse(value));

function isCanonical(value: unknown, text: string): boolean {
  try {
    return canonicalJson(value) === text;
  } catch {
    // A number that is no safe integer has no canonical form.
    return false;
  }
}

function hasReservedKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasReservedKey);
  if (!isObject(value)) return false;
  return Object.keys(value).some((key) => reservedKeys.has(key) || hasReservedKey(value[key]));
}

function isCause(value: unknown): boolean {
  return (
    isObject(value) &&
    hasKeys(value, ['call', 'executable', 'code', 'errno', 'status', 'signal', 'detail']) &&
    isText(value.call) &&
    isText(value.executable) &&
    isNullableText(value.code) &&
    isNullableInteger(value.errno) &&
    isNullableInteger(value.status) &&
    isNullableText(value.signal) &&
    isNullableText(value.detail)
  );
}

function isPolicyRecord(value: unknown): boolean {
  return (
    isObject(value) &&
    hasKeys(value, ['log', 'event', 'record', 'time', 'policyName', 'policyId', 'status']) &&
    value.log === 'Microsoft-Windows-CodeIntegrity/Operational' &&
    value.event === 3077 &&
    isInteger(value.record) &&
    value.record >= 0 &&
    isText(value.time) &&
    isText(value.policyName) &&
    isText(value.policyId) &&
    isText(value.status)
  );
}

const evidenceStates = ['recorded', 'no_record', 'unreadable', 'not_queried', 'not_offered'];

function isFailure(value: unknown): value is HelperFailureRecord {
  if (!isObject(value) || !hasKeys(value, ['outcome', 'cause', 'evidence', 'policy'])) return false;
  if (!isCause(value.cause) || !evidenceStates.includes(value.evidence as string)) return false;
  // A policy block is named only with a block record of this helper (record 0007, claim 9).
  if (value.outcome === 'policy_blocked')
    return value.evidence === 'recorded' && isPolicyRecord(value.policy);
  return (
    value.outcome === 'helper_start_failed' &&
    value.evidence !== 'recorded' &&
    value.policy === null
  );
}

function isEnvironment(value: unknown): boolean {
  if (
    !isObject(value) ||
    !hasKeys(value, ['platform', 'arch', 'host', 'helper', 'policy']) ||
    typeof value.platform !== 'string' ||
    !identifierPattern.test(value.platform) ||
    typeof value.arch !== 'string' ||
    !identifierPattern.test(value.arch) ||
    !isDigest(value.host)
  )
    return false;
  const helper = value.helper;
  if (
    helper !== null &&
    !(
      isObject(helper) &&
      hasKeys(helper, ['path', 'sha256']) &&
      isText(helper.path) &&
      helper.path.length > 0 &&
      isDigest(helper.sha256)
    )
  )
    return false;
  const policy = value.policy;
  return (
    policy === null ||
    (isObject(policy) &&
      hasKeys(policy, ['smartAppControl', 'codeIntegrityLog']) &&
      ['on', 'evaluation', 'off', 'unknown'].includes(policy.smartAppControl as string) &&
      ['readable', 'unreadable'].includes(policy.codeIntegrityLog as string))
  );
}

function checkRecord(value: Value): void {
  const inputs = value.schemaVersion === 2 ? ['inputs'] : [];
  if (
    !hasKeys(value, [
      ...inputs,
      'schemaVersion',
      'kind',
      'dispatch',
      'outcome',
      'exit',
      'failure',
      'jobDirectory',
      'cancel',
      'tree',
      'environment',
      'endedAt',
    ]) ||
    value.kind !== 'verify-execution' ||
    !isDigest(value.dispatch) ||
    !executionOutcomes.includes(value.outcome as ExecutionOutcome) ||
    !['free', 'locked'].includes(value.jobDirectory as string) ||
    !(value.cancel === null || value.cancel === 'requested' || value.cancel === 'runtime_limit') ||
    !['intact', 'changed', 'unknown'].includes(value.tree as string) ||
    !isEnvironment(value.environment) ||
    !isTimestamp(value.endedAt)
  )
    throw invalid();
  const { outcome, exit, failure } = value;
  if (failure !== null && !isFailure(failure)) throw invalid();
  // Only a confirmed end has an exit code; only it can leave the tree changed.
  if (outcome === 'ended') {
    if (!(exit === null || (isInteger(exit) && exit >= 0 && exit <= 4294967295))) throw invalid();
  } else if (exit !== null) throw invalid();
  if (outcome !== 'ended' && value.tree === 'changed') throw invalid();
  // The helper classes carry their failure, of the same class; an unconfirmed end may carry one.
  if (outcome === 'helper_start_failed' || outcome === 'policy_blocked') {
    if (failure === null || failure.outcome !== outcome) throw invalid();
  } else if (outcome !== 'end_unconfirmed' && failure !== null) throw invalid();
  // An unconfirmed end keeps its job directory locked; every other outcome proved the end.
  if ((value.jobDirectory === 'locked') !== (outcome === 'end_unconfirmed')) throw invalid();
  if (value.schemaVersion === 2) {
    const moved = value.inputs;
    if (moved === null) return;
    if (
      !isObject(moved) ||
      !hasKeys(moved, ['before', 'after']) ||
      !isDigest(moved.before) ||
      !isDigest(moved.after) ||
      outcome !== 'ended'
    )
      throw invalid();
  }
}

/**
 * Reads an execution record exactly: size, JSON, no reserved key, canonical bytes, the version
 * (`unsupported_version` for any integer but 1), then the closed structure and its rules.
 */
export function readExecutionRecord(text: string): AnyExecutionRecord {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > maximumExecutionRecordBytes)
    throw invalid();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw invalid();
  }
  if (!isObject(value) || hasReservedKey(value) || !isCanonical(value, text)) throw invalid();
  if (!isInteger(value.schemaVersion) || value.schemaVersion < 1) throw invalid();
  if (value.schemaVersion !== 1 && value.schemaVersion !== 2)
    throw new ExecutionRecordRefusal('unsupported_version');
  checkRecord(value);
  return value as unknown as AnyExecutionRecord;
}

/** The canonical text of an execution record, read back through the reader. */
export function executionRecordText(record: AnyExecutionRecord): string {
  const text = canonicalJson(record);
  readExecutionRecord(text);
  return text;
}

export function executionRecordDigest(record: AnyExecutionRecord): string {
  return sha256(executionRecordText(record));
}
