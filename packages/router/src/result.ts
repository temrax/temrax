import { writeFileSync } from 'node:fs';
import type { Usage } from '@temrax/pricing';
import { parseResult } from '@temrax/schema';
import type { Result } from '@temrax/schema';
import { parseWorkResult, type WorkAttempt, type WorkResult } from '@temrax/schema/work-result';
import type { AttemptRecord, DispatchResult } from './dispatch.ts';
import { OUTPUT_LIMIT } from './providers/openai-responses-api.ts';
import type { Operation, Outcome, Route } from './types.ts';
import { countFindings, parseReportState, parseVerdict } from './verdict.ts';
import { readImageAnswer } from './view/image-answer.ts';

export type Binding = Exclude<Result['binding'], null>;
type SchemaAttempt = Result['attempts'][number];
type SchemaOutcome = SchemaAttempt['outcome'];
type LegacyChannel = Exclude<SchemaAttempt['channel'], 'gemini-api' | 'agy-cli'>;

// The attempt outcome of the result schema for each router outcome. The six outcomes the schema
// lacks are stops, never switch reasons, so they are always the last attempt; the result's cause
// keeps their exact name.
export const SCHEMA_OUTCOME: Readonly<Record<Outcome, SchemaOutcome>> = {
  completed: 'completed',
  unavailable: 'unavailable',
  credit_exhausted: 'credit_exhausted',
  spending_limit: 'spending_limit',
  model_refused: 'model_refused',
  limit_exceeded: 'limit_exceeded',
  interrupted: 'interrupted',
  invalid_response: 'invalid_response',
  authentication_failed: 'invalid_response',
  rate_limited: 'limit_exceeded',
  content_rejected: 'model_refused',
  model_mismatch: 'invalid_response',
  view_unread: 'invalid_response',
  sandbox_unavailable: 'invalid_response',
};

const CHANNELS: readonly string[] = ['openai-agents-api', 'codex-cli', 'claude-cli'];
const CAUSE = /^[a-z][a-z0-9_]*$/u;

// Every result the router builds passes the schema reader of `@temrax/schema`, the same check every
// consumer runs; a document it refuses is a router fault and never leaves the router.
function checked(document: Record<string, unknown>): Result {
  return parseResult(JSON.stringify(document));
}

export interface ResultHead {
  readonly job: string;
  readonly operation: Operation;
  // The route the job asked for; each attempt's channel shows the billing it ran on.
  readonly route: Route;
}

function usageOf(usage: Usage | null) {
  const input = usage?.input_tokens;
  const output = usage?.output_tokens;
  return Number.isSafeInteger(input) && input! >= 0 && Number.isSafeInteger(output) && output! >= 0
    ? { inputTokens: input!, outputTokens: output! }
    : null;
}

function amount(value: number | null): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function cachedUsage(usage: Usage) {
  const totals = usageOf(usage);
  const cachedInputTokens = usage.input_tokens_details?.cached_tokens;
  if (!totals || cachedInputTokens === undefined)
    throw new TypeError('result: incomplete token counts');
  return { ...totals, cachedInputTokens };
}

function attemptOf(
  record: AttemptRecord,
  binding: Binding,
  priceCatalog: string | null,
  outcome: SchemaOutcome,
): SchemaAttempt {
  const facts = {
    sentViewSha256: binding.viewSha256,
    requestSha256: binding.requestSha256,
    model: record.model,
    effort: record.effort,
    outcome,
    priceCatalog: record.cost.note === 'MODEL_NOT_IN_CATALOG' ? null : priceCatalog,
    apiEquivalentCostUsd: amount(record.cost.apiEquivalentUsd),
  };
  const { channel, accounting, cost } = record;
  if (channel === 'agy-cli') {
    if (record.billing !== 'subscription' || accounting || cost.amountPaidUsd !== null)
      throw new TypeError('result: invalid subscription accounting');
    const usage = record.usage === null ? null : cachedUsage(record.usage);
    return {
      ...facts,
      channel,
      usage,
      // The token basis for the equivalent API price, never an actual subscription charge.
      billableUsage: usage ?? { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      costCoverage: usage ? 'whole' : 'partial',
      amountPaidUsd: null,
    };
  }
  if (channel === 'gemini-api') {
    if (
      record.billing !== 'api' ||
      !accounting ||
      (cost.amountPaidUsd !== null && cost.amountPaidUsd !== 0)
    )
      throw new TypeError('result: invalid API accounting');
    return {
      ...facts,
      channel,
      usage: record.usage === null ? null : cachedUsage(record.usage),
      billableUsage: cachedUsage(accounting.billableUsage),
      costCoverage: accounting.costCoverage,
      amountPaidUsd: cost.amountPaidUsd,
    };
  }
  if (!CHANNELS.includes(channel) || accounting)
    throw new TypeError(`result: unexpected channel or accounting for ${channel}`);
  return {
    ...facts,
    channel: channel as LegacyChannel,
    usage: usageOf(record.usage),
    amountPaidUsd: amount(cost.amountPaidUsd),
  };
}

// A refusal before any provider call: no attempt. Without a bound view the binding is null.
export function refusedResult(head: ResultHead, binding: Binding | null, cause: string): Result {
  if (!CAUSE.test(cause)) throw new TypeError(`result: invalid cause ${cause}`);
  return checked({
    schemaVersion: 1,
    ...head,
    status: 'blocked',
    binding,
    attempts: [],
    cause,
  });
}

// Why a dispatch that did not finish stopped. A stop between attempts names dispatch's cause, and an
// answer cut off at its output limit has a cause of its own; otherwise the last attempt's outcome, by
// its router name, is the cause.
export function stopCause(dispatched: DispatchResult): string {
  if (dispatched.cause === 'deadline') return 'time_limit_exceeded';
  if (dispatched.cause === 'budget') return 'budget_exceeded';
  if (dispatched.cause !== null) return dispatched.cause;
  if (dispatched.attempts.at(-1)?.detail?.startsWith(OUTPUT_LIMIT)) return 'output_limit_exceeded';
  return dispatched.outcome ?? 'invalid_response';
}

export interface DispatchedInput {
  readonly imageExpectations?: number | undefined;
  readonly head: ResultHead;
  readonly binding: Binding;
  readonly dispatched: DispatchResult;
  // The identifier of the price catalog the attempts were priced with.
  readonly priceCatalog: string | null;
  // A limit the job found after dispatch; it blocks a finished dispatch as well.
  readonly limit?: string | undefined;
  // A cause that replaces the cause of a blocked result, for example a failed restore after it.
  readonly cause?: string | undefined;
}

// What a finished answer says for its operation, or why it cannot be a finished result.
type Reading = { readonly cause: string } | { readonly fields: Record<string, unknown> };

function readAnswer(
  operation: Operation,
  text: string | null,
  imageExpectations?: number,
): Reading {
  if (imageExpectations !== undefined) {
    const decisions = readImageAnswer(text, imageExpectations);
    if (!decisions) return { cause: 'image_answer_invalid' };
    // Picture checks record a role result, never a code-review verdict or approval credit.
    return {
      fields: {
        reportState: decisions.every((row) => row.decision === 'yes') ? 'finished' : 'blocked',
      },
    };
  }
  if (operation === 'review') {
    const verdict = parseVerdict(text);
    if (verdict.kind === 'line')
      return {
        fields: { verdictLine: `VERDICT: ${verdict.verdict}`, findings: countFindings(text) },
      };
    if (verdict.kind === 'prose')
      return {
        cause:
          verdict.verdict === 'APPROVE' ? 'verdict_prose_approve' : 'verdict_prose_request_changes',
      };
    return {
      cause: verdict.kind === 'contradictory' ? 'verdict_contradictory' : 'verdict_missing',
    };
  }
  const state = parseReportState(text);
  return state === null ? { cause: 'state_missing' } : { fields: { reportState: state } };
}

// The result of a dispatched job. A technical completion becomes a finished result only with a
// usable answer: a review needs its canonical verdict line, QA and role a report state. A
// completed attempt without one is recorded as `invalid_response`, because a blocked result never
// ends in a completed attempt; the cause says what was missing.
export function dispatchedResult(input: DispatchedInput): Result {
  const { head, binding, dispatched, priceCatalog, limit } = input;
  const records = dispatched.attempts;
  const finishing = dispatched.status === 'finished' && records.at(-1)?.outcome === 'completed';
  const reading =
    finishing && limit === undefined
      ? readAnswer(head.operation, dispatched.text, input.imageExpectations)
      : null;
  const blocked = reading === null || 'cause' in reading || input.cause !== undefined;
  const lastOutcome = (record: AttemptRecord): SchemaOutcome => {
    const mapped = SCHEMA_OUTCOME[record.outcome];
    if (mapped === undefined) return 'invalid_response';
    if (mapped !== 'completed' || !blocked) return mapped;
    return limit === undefined ? 'invalid_response' : 'limit_exceeded';
  };
  const attempts = records.map((record, index) =>
    attemptOf(
      record,
      binding,
      priceCatalog,
      index === records.length - 1 ? lastOutcome(record) : SCHEMA_OUTCOME[record.outcome],
    ),
  );
  const schemaVersion = attempts.some(
    (attempt) => attempt.channel === 'gemini-api' || attempt.channel === 'agy-cli',
  )
    ? 3
    : 1;
  if (!blocked) {
    if (reading === null || !('fields' in reading)) throw new Error('unreachable');
    return checked({
      schemaVersion,
      ...head,
      status: 'finished',
      binding,
      attempts,
      ...reading.fields,
    });
  }
  const cause =
    input.cause ??
    limit ??
    (reading !== null && 'cause' in reading ? reading.cause : stopCause(dispatched));
  if (!CAUSE.test(cause)) throw new TypeError(`result: invalid cause ${cause}`);
  return checked({
    schemaVersion,
    ...head,
    status: 'blocked',
    binding,
    attempts,
    cause,
  });
}

export interface WorkResultInput {
  readonly job: string;
  readonly binding: WorkResult['binding'];
  readonly worktreeClean: boolean;
  readonly conversation: string | null;
  readonly attempt: Pick<AttemptRecord, 'model' | 'effort' | 'outcome' | 'usage' | 'cost'> & {
    readonly channel: WorkAttempt['channel'];
    readonly billing: 'subscription';
  };
  readonly priceCatalog: string | null;
  readonly text: string | null;
  // A tool failure, for example a refused commit after the client completed.
  readonly cause?: string;
}

function workAttempt(input: WorkResultInput): WorkAttempt {
  const { attempt } = input;
  if (attempt.billing !== 'subscription') throw new TypeError('work requires a subscription');
  const usage = usageOf(attempt.usage);
  const priceCatalog = attempt.cost.note === 'MODEL_NOT_IN_CATALOG' ? null : input.priceCatalog;
  return {
    model: attempt.model,
    effort: attempt.effort,
    channel: attempt.channel,
    outcome: SCHEMA_OUTCOME[attempt.outcome],
    usage,
    priceCatalog,
    apiEquivalentCostUsd:
      usage === null || priceCatalog === null ? null : amount(attempt.cost.apiEquivalentUsd),
    amountPaidUsd: null,
  };
}

// A stopped client can leave a partial answer. Only a completed, clean turn can act on it.
function workReport(input: WorkResultInput) {
  if (input.cause !== undefined) return { cause: input.cause };
  if (input.attempt.outcome !== 'completed') return { cause: input.attempt.outcome };
  if (!input.worktreeClean) return { cause: 'worktree_dirty' };
  if (input.conversation === null) return { cause: 'conversation_missing' };
  const reportState = parseReportState(input.text);
  return reportState === null ? { cause: 'state_missing' } : { reportState };
}

/** The result of one work attempt, with the head observed after the tool's commit step. */
export function workResult(input: WorkResultInput): WorkResult {
  const report = workReport(input);
  const document = {
    schemaVersion: 2,
    job: input.job,
    operation: 'work',
    route: 'subscription-only',
    binding: input.binding,
    worktreeClean: input.worktreeClean,
    conversation: input.conversation,
    attempts: [workAttempt(input)],
    ...('cause' in report
      ? { status: 'blocked', reportState: 'blocked', cause: report.cause }
      : { status: 'finished', reportState: report.reportState }),
  };
  return parseWorkResult(JSON.stringify(document));
}

// The `result.json` text of a result, checked by the schema reader of `@temrax/schema` before it
// leaves the router; an invalid document is a router fault and is never written.
export function resultText(result: Result | WorkResult): string {
  const text = `${JSON.stringify(result, null, 2)}\n`;
  if (result.schemaVersion === 2) parseWorkResult(text);
  else parseResult(text);
  return text;
}

// Writes `result.json` to a new file; an existing file is never replaced.
export function writeResultFile(file: string, result: Result | WorkResult): string {
  const text = resultText(result);
  writeFileSync(file, text, { flag: 'wx' });
  return text;
}
