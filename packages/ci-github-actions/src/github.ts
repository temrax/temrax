// The GitHub calls of the CI adapter: a fixed allow-list of REST endpoints of one bound repository,
// each built from checked values and sent through `gh api`, each answer read exactly (claim 8 at
// the API boundary). Nothing of an answer is trusted before it passed its reader.
import { CiRefusal } from '@temrax/core/ci';
import dispatchSchema from '@temrax/schema/ci-dispatch-v1.schema.json' with { type: 'json' };
import { fixedSecretPatterns } from '@temrax/schema/config';
import { decodeJsonText } from '@temrax/schema/json-text';
import type { GhRunner } from '@temrax/core';

const form = (pattern: string) => new RegExp(pattern, 'u');
/** The fixed forms of the dispatch record, shared so a bound value always fits the record. */
export const forms = Object.freeze({
  repository: form(dispatchSchema.$defs.repository.pattern),
  workflow: form(dispatchSchema.$defs.workflow.pattern),
  branch: form(dispatchSchema.$defs.branch.pattern),
  commit: form(dispatchSchema.$defs.commit.pattern),
  nonce: form(dispatchSchema.$defs.nonce.pattern),
  step: form(dispatchSchema.$defs.step.pattern),
  id: /^[1-9][0-9]{0,15}$/u,
});

export type RunStatus =
  'requested' | 'queued' | 'pending' | 'waiting' | 'in_progress' | 'completed';
export type RunConclusion =
  | 'success'
  | 'failure'
  | 'cancelled'
  | 'skipped'
  | 'timed_out'
  | 'stale'
  | 'startup_failure'
  | 'action_required'
  | 'neutral';
const statuses: readonly RunStatus[] = [
  'requested',
  'queued',
  'pending',
  'waiting',
  'in_progress',
  'completed',
];
const conclusions: readonly RunConclusion[] = [
  'success',
  'failure',
  'cancelled',
  'skipped',
  'timed_out',
  'stale',
  'startup_failure',
  'action_required',
  'neutral',
];
export interface WorkflowRun {
  readonly id: string;
  readonly repository: string;
  readonly path: string;
  readonly event: string;
  readonly head: string;
  /** The branch the run ran on; `null` when GitHub names none. */
  readonly branch: string | null;
  /**
   * The workflow URL GitHub names, or `null` when the answer has none. A ruleset-required run's
   * URL ends in `/actions/required_workflows/<id>`; its `path` alone does not tell it from a
   * repository workflow at the same path (`queue-gate.md`, fact 2).
   */
  readonly workflowUrl: string | null;
  readonly title: string;
  readonly attempt: number;
  readonly status: RunStatus;
  /** `null` exactly while the run has not completed. */
  readonly conclusion: RunConclusion | null;
}
export interface RunArtifact {
  readonly id: string;
  readonly name: string;
  readonly size: number;
  readonly expired: boolean;
  /** Run and head the artifact belongs to; `null` when GitHub names none. */
  readonly run: string | null;
  readonly head: string | null;
}
/** The calls the adapter makes, all on the bound repository. */
export interface ActionsApi {
  readonly repository: string;
  branchHead(branch: string): Promise<string>;
  dispatchWorkflow(
    workflow: string,
    branch: string,
    inputs: Readonly<Record<string, string>>,
  ): Promise<void>;
  workflowRuns(workflow: string, head: string): Promise<readonly WorkflowRun[]>;
  /** The repository's `merge_group` runs at group commit `head`, of every workflow. */
  queueRuns(head: string): Promise<readonly WorkflowRun[]>;
  runArtifacts(run: string): Promise<readonly RunArtifact[]>;
  /** Up to `limit` bytes of the artifact's archive; more refuses. */
  artifactArchive(artifact: string, limit: number): Promise<Uint8Array>;
}

/** At most 8 MiB of JSON per answer; a page holds at most 100 entries. */
export const answerLimit = 8 * 1024 * 1024;
export const pageSize = 100;
/** Backoff delays (ms) for retrying read-only artifact GET calls on transient `call_failed`. */
export const artifactRetryDelaysMs: readonly number[] = Object.freeze([1_000, 3_000]);

export interface ActionsApiOptions {
  readonly sleep?: (ms: number) => Promise<void>;
  /** Optional wall-clock deadline (ms since epoch); retries never sleep or start past it. */
  readonly deadlineMs?: number;
  readonly now?: () => number;
}

/** `call_failed` refusals caused by an oversized response body (`> limit`): never retried. */
const oversizedRefusals = new WeakSet<CiRefusal>();
const invalid = () => new CiRefusal('invalid_response');
type Json = Record<string, unknown>;

/** A JSON number as its source token; its value is read only from that exact text. */
class NumberToken {
  readonly source: string;
  constructor(source: string) {
    this.source = source;
  }
}
const integerToken = /^(?:0|[1-9][0-9]{0,15})$/u;

export function isObject(value: unknown): value is Json {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof NumberToken)
  );
}
function member(object: Json, key: string): unknown {
  if (!Object.hasOwn(object, key)) throw invalid();
  return object[key];
}
export function text(object: Json, key: string, pattern?: RegExp): string {
  const value = member(object, key);
  if (typeof value !== 'string' || (pattern && !pattern.test(value))) throw invalid();
  return value;
}
/** An integer written as plain decimal digits, never rounded from a fraction or an exponent. */
export function count(object: Json, key: string, minimum: number): number {
  const value = member(object, key);
  if (!(value instanceof NumberToken) || !integerToken.test(value.source)) throw invalid();
  const number = Number(value.source);
  if (!Number.isSafeInteger(number) || number < minimum) throw invalid();
  return number;
}
function identifier(object: Json, key: string): string {
  return String(count(object, key, 1));
}
function nullable(object: Json, key: string): string | null {
  return member(object, key) === null ? null : text(object, key);
}
function choice<T extends string>(object: Json, key: string, allowed: readonly T[]): T {
  const value = member(object, key);
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) throw invalid();
  return value as T;
}
export function object(value: Json, key: string): Json {
  const nested = member(value, key);
  if (!isObject(nested)) throw invalid();
  return nested;
}

/** Decodes one JSON answer: UTF-8, duplicate and reserved keys and fixed secret shapes refused. */
export function readAnswer(bytes: Uint8Array): Json {
  let source: string;
  try {
    source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw invalid();
  }
  if (source.startsWith('﻿')) throw invalid();
  decodeJsonText(source, answerLimit, invalid);
  const document: unknown = JSON.parse(source, (_key, value, context?: { source?: string }) => {
    if (typeof value !== 'number') return value;
    if (typeof context?.source !== 'string') throw invalid();
    return new NumberToken(context.source);
  });
  if (!isObject(document)) throw invalid();
  return document;
}

export function readRun(value: unknown): WorkflowRun {
  if (!isObject(value)) throw invalid();
  const status = choice(value, 'status', statuses);
  const rawConclusion = member(value, 'conclusion');
  const conclusion = rawConclusion === null ? null : choice(value, 'conclusion', conclusions);
  // A completed run has a conclusion and only a completed run has one.
  if ((status === 'completed') !== (conclusion !== null)) throw invalid();
  return {
    id: identifier(value, 'id'),
    repository: text(object(value, 'repository'), 'full_name', forms.repository),
    path: text(value, 'path'),
    event: text(value, 'event'),
    head: text(value, 'head_sha', forms.commit),
    branch: nullable(value, 'head_branch'),
    workflowUrl: Object.hasOwn(value, 'workflow_url') ? nullable(value, 'workflow_url') : null,
    title: text(value, 'display_title'),
    attempt: count(value, 'run_attempt', 1),
    status,
    conclusion,
  };
}

function readArtifact(value: unknown): RunArtifact {
  if (!isObject(value)) throw invalid();
  const origin = member(value, 'workflow_run');
  if (origin !== null && !isObject(origin)) throw invalid();
  const expired = member(value, 'expired');
  if (typeof expired !== 'boolean') throw invalid();
  return {
    id: identifier(value, 'id'),
    name: text(value, 'name'),
    size: count(value, 'size_in_bytes', 0),
    expired,
    run: origin === null ? null : identifier(origin, 'id'),
    head: origin === null ? null : text(origin, 'head_sha', forms.commit),
  };
}

/** One page of a list answer; a longer list than one page refuses rather than read a part. */
export function readPage<T>(document: Json, key: string, read: (value: unknown) => T): T[] {
  const entries = member(document, key);
  const total = count(document, 'total_count', 0);
  if (!Array.isArray(entries) || entries.length > pageSize) throw invalid();
  if (total > entries.length) throw new CiRefusal('too_many_entries');
  if (total !== entries.length) throw invalid();
  return entries.map(read);
}

const headers = [
  '--header',
  'Accept: application/vnd.github+json',
  '--header',
  'X-GitHub-Api-Version: 2022-11-28',
];

/** Shared by the REST calls and the fixed pull request timeline query. */
export async function githubCall(
  runner: GhRunner,
  args: readonly string[],
  input: Uint8Array | null,
  limit: number,
): Promise<Uint8Array> {
  // No argument may carry a value in the form of a secret, whatever passed its own check.
  if (args.some((arg) => fixedSecretPatterns.some((pattern) => pattern.test(arg))))
    throw new CiRefusal('invalid_request');
  let answer;
  try {
    answer = await runner.run(args, input, limit);
  } catch {
    throw new CiRefusal('call_failed');
  }
  if (answer.oversized === true) {
    const refusal = new CiRefusal('call_failed');
    oversizedRefusals.add(refusal);
    throw refusal;
  }
  if (answer.exit !== 0 || !(answer.stdout instanceof Uint8Array))
    throw new CiRefusal('call_failed');
  if (answer.stdout.length > limit) {
    const refusal = new CiRefusal('call_failed');
    oversizedRefusals.add(refusal);
    throw refusal;
  }
  return answer.stdout;
}

function isRetryableCallFailure(error: unknown): boolean {
  return (
    error instanceof CiRefusal && error.code === 'call_failed' && !oversizedRefusals.has(error)
  );
}

export function repositoryApi(repository: string, runner: GhRunner, host: string) {
  if (typeof repository !== 'string' || !forms.repository.test(repository))
    throw new CiRefusal('invalid_request');
  const base = `repos/${repository}`;
  async function call(
    method: 'GET' | 'POST',
    endpoint: string,
    input: Uint8Array | null,
    limit: number,
  ): Promise<Uint8Array> {
    const args = ['api', '--hostname', host, '--method', method, ...headers];
    if (input !== null) args.push('--input', '-');
    args.push(base + endpoint);
    return githubCall(runner, args, input, limit);
  }
  const get = async (endpoint: string) =>
    readAnswer(await call('GET', endpoint, null, answerLimit));
  return { call, get };
}

/** The GitHub calls of the CI adapter on `repository` (`owner/name`) through `runner`. */
export function actionsApi(
  repository: string,
  runner: GhRunner,
  host?: string,
  options?: ActionsApiOptions,
): ActionsApi {
  const { get, call } = repositoryApi(repository, runner, host ?? 'github.com');
  const wait =
    options?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options?.now ?? Date.now;
  const deadlineMs = options?.deadlineMs;
  async function retryArtifactGet<T>(read: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await read();
      } catch (error) {
        if (!isRetryableCallFailure(error) || attempt >= artifactRetryDelaysMs.length) throw error;
        const delay = artifactRetryDelaysMs[attempt]!;
        if (deadlineMs !== undefined && now() + delay >= deadlineMs) throw error;
        await wait(delay);
        if (deadlineMs !== undefined && now() >= deadlineMs) throw error;
      }
    }
  }
  const checked = (value: string, pattern: RegExp) => {
    if (typeof value !== 'string' || !pattern.test(value)) throw new CiRefusal('invalid_request');
    return value;
  };
  return Object.freeze<ActionsApi>({
    repository,
    async branchHead(branch) {
      checked(branch, forms.branch);
      const document = await get(`/git/ref/heads/${branch}`);
      if (text(document, 'ref') !== `refs/heads/${branch}`) throw invalid();
      const target = object(document, 'object');
      if (text(target, 'type') !== 'commit') throw invalid();
      return text(target, 'sha', forms.commit);
    },
    async dispatchWorkflow(workflow, branch, inputs) {
      checked(workflow, forms.workflow);
      checked(branch, forms.branch);
      // The full reference: a tag or another ref of the same short name is never meant.
      const ref = `refs/heads/${branch}`;
      const body = new TextEncoder().encode(JSON.stringify({ ref, inputs }));
      const answer = await call('POST', `/actions/workflows/${workflow}/dispatches`, body, 4096);
      // The dispatch answers 204 without a body.
      if (answer.length !== 0) throw invalid();
    },
    async workflowRuns(workflow, head) {
      checked(workflow, forms.workflow);
      checked(head, forms.commit);
      const query = `?event=workflow_dispatch&head_sha=${head}&per_page=${pageSize}`;
      const document = await get(`/actions/workflows/${workflow}/runs${query}`);
      return readPage(document, 'workflow_runs', readRun);
    },
    async queueRuns(head) {
      checked(head, forms.commit);
      const query = `?event=merge_group&head_sha=${head}&per_page=${pageSize}`;
      const document = await get(`/actions/runs${query}`);
      return readPage(document, 'workflow_runs', readRun);
    },
    async runArtifacts(run) {
      checked(run, forms.id);
      const document = await retryArtifactGet(() =>
        get(`/actions/runs/${run}/artifacts?per_page=${pageSize}`),
      );
      return readPage(document, 'artifacts', readArtifact);
    },
    async artifactArchive(artifact, limit) {
      checked(artifact, forms.id);
      const bytes = await retryArtifactGet(() =>
        call('GET', `/actions/artifacts/${artifact}/zip`, null, limit),
      );
      if (bytes.length === 0) throw invalid();
      return bytes;
    },
  });
}
