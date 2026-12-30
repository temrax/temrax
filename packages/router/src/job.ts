import { createHash } from 'node:crypto';
import type { PathFileSystem } from '@temrax/core';
import type { Result } from '@temrax/schema';
import { billingRoute } from './billing.ts';
import { dispatch } from './dispatch.ts';
import type { DispatchContext, DispatchResult, ProbeException, Switch } from './dispatch.ts';
import { checkLimits } from './limits.ts';
import type { LimitCause, RouterLimits } from './limits.ts';
import { checkQaTargets, fileWorkspaceGuard } from './qa.ts';
import type { FileWorkspaceGuard, QaWrite } from './qa.ts';
import { RouterRefusal } from './refusal.ts';
import { dispatchedResult, refusedResult } from './result.ts';
import type { Binding, ResultHead } from './result.ts';
import { addUsd } from './spend.ts';
import type { Billing, ModelProfile, Operation, Outcome, RequestReceipt, Route } from './types.ts';
import type { BoundRequest } from './view/request.ts';

export interface JobRequest {
  readonly job: string;
  readonly operation: Operation;
  readonly configuredRoute: Route;
  readonly callerProvider: string | null;
  readonly profiles: readonly ModelProfile[];
  readonly prompt: string;
  // The request bound to its view by `bindRequest` from this prompt; dispatch sends only it.
  readonly bound: BoundRequest;
  // How many images the request attaches.
  readonly images?: number | undefined;
  // The bound view: base, candidate and the hashes of view and request (M1.12 builds the view).
  readonly binding: Binding;
  readonly limits: RouterLimits;
  // Optional for `qa`, refused for every other operation.
  readonly qa?: QaWrite | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface JobContext extends DispatchContext {
  // The identifier of the price catalog the attempts are priced with.
  readonly priceCatalog: string | null;
  readonly filesystem?: PathFileSystem | undefined;
}

export interface JobResult {
  // Summary only. Neither the evidence nor the result schema gains fields.
  readonly warnings?: readonly { code: 'budget_exceeded'; budgetUsd: number; spentUsd: number }[];
  readonly result: Result;
  // The redacted answer text of the last attempt, kept by the caller as evidence; null when no
  // attempt answered.
  readonly text: string | null;
  // For `qa`: whether the targets kept a partial state after a halt, and whether they were
  // restored after another failed end.
  readonly workspace: 'kept' | 'partial' | 'restored' | 'unchanged' | null;
  // Every profile probe of the job that threw, with its message; result.json version 1 has no
  // place for them, so the caller records them beside it.
  readonly probeExceptions: readonly ProbeException[];
  // The switches between attempts as dispatch recorded them, in order: with the first profile of
  // the request, the chain a caller checks the used profile with. result.json version 1 has no place
  // for them; empty when no attempt ran.
  readonly switches: readonly Switch[];
  // Per attempt, in order, its profile, channel and billing: result.json version 1 records neither
  // the channel's billing nor a switch, so the caller keeps them in the job record.
  readonly attempts?: readonly JobAttempt[];
  readonly requests?: readonly (RequestReceipt & {
    readonly attempt: number;
    readonly request: number;
  })[];
  // The router's own message when it refused the job before any call (a missing key names the key
  // and that the job does not switch to the subscription); null otherwise. No secret is in it.
  readonly message?: string | null;
}

export interface JobAttempt {
  readonly profile: string;
  readonly channel: string;
  readonly billing: Billing;
}

// Halts keep the partial state of a writing job; every other failed end restores it.
const HALT_OUTCOMES: readonly Outcome[] = ['interrupted', 'limit_exceeded'];

function isHalt(dispatched: DispatchResult, limit: LimitCause | undefined): boolean {
  if (limit !== undefined) return true;
  if (dispatched.cause !== null && dispatched.cause !== 'restore_failed') return true;
  return dispatched.outcome !== null && HALT_OUTCOMES.includes(dispatched.outcome);
}

// Runs one job: the limits before any call, the restricted-writer check of a QA job's targets,
// dispatch over the bound view, and the schema-valid result. Every refusal and every hard limit violation
// is a blocked result with its own cause; nothing here throws for a job the router can describe.
export async function runJob(request: JobRequest, context: JobContext): Promise<JobResult> {
  const head: ResultHead = {
    job: request.job,
    operation: request.bound?.imageCheck ? 'role' : request.operation,
    route:
      request.profiles[0]?.provider === 'google'
        ? billingRoute({
            configured: request.configuredRoute,
            callerProvider: request.callerProvider,
            modelProvider: 'google',
          })
        : request.configuredRoute,
  };
  const { binding } = request;
  const limits = checkLimits(request.limits);
  const clock = context.clock ?? Date.now;
  const refused = (cause: string, message: string | null = null): JobResult => ({
    result: refusedResult(head, binding, cause),
    text: null,
    workspace: request.operation === 'qa' ? 'unchanged' : null,
    probeExceptions: [],
    switches: [],
    attempts: [],
    message,
  });

  if (typeof request.prompt !== 'string') return refused('invalid_request');
  // The binding the result records must be the one the request was bound to.
  const bound = request.bound?.binding;
  if (
    !bound ||
    bound.requestSha256 !== createHash('sha256').update(request.prompt).digest('hex') ||
    bound.requestSha256 !== binding.requestSha256 ||
    bound.viewSha256 !== binding.viewSha256 ||
    bound.attachments.length !== binding.attachments.length ||
    bound.attachments.some((digest, index) => digest !== binding.attachments[index]) ||
    bound.base !== binding.base ||
    bound.candidate !== binding.candidate
  )
    return refused('view_unbound');
  if (Buffer.byteLength(request.prompt, 'utf8') > limits.limits.promptBytes)
    return refused('prompt_limit_exceeded');
  const images = request.images ?? 0;
  if (!Number.isSafeInteger(images) || images < 0) return refused('invalid_request');
  if (Math.max(images, request.bound.imageCheck?.pictures.length ?? 0) > limits.imageLimit)
    return refused('image_limit_exceeded');

  let guard: FileWorkspaceGuard | undefined;
  if (request.operation === 'qa' && request.qa) {
    const refusal = await checkQaTargets(request.qa, context.filesystem);
    if (refusal !== null) return refused(`write_refused_${refusal.reason}`);
    guard = fileWorkspaceGuard(request.qa, context.filesystem);
  } else if (request.qa) return refused('invalid_request');

  const deadline = clock() + limits.limits.jobTimeoutMs;
  let dispatched: DispatchResult;
  try {
    dispatched = await dispatch(
      {
        operation: request.operation,
        configuredRoute: request.configuredRoute,
        callerProvider: request.callerProvider,
        profiles: request.profiles,
        bound: request.bound,
        expectedViewSha256: binding.viewSha256,
        guard,
        signal: request.signal,
        deadline,
        // Preserve the price check and per-response accounting, including missing usage.
        budgetUsd: limits.budgetPolicy === 'warn' ? Number.POSITIVE_INFINITY : limits.budgetUsd.job,
      },
      context,
    );
  } catch (error) {
    if (error instanceof RouterRefusal) return refused(error.code, error.message);
    throw error;
  }

  let limit: LimitCause | undefined;
  const spent = dispatched.attempts.reduce((sum, attempt) => {
    if (attempt.billing !== 'api') return sum;
    const debit = attempt.cost.amountPaidUsd ?? attempt.cost.apiEquivalentUsd ?? 0;
    // Report priced API attempts only. A reservation for missing usage is not a charge.
    return attempt.channel === 'gemini-api' || limits.budgetPolicy === 'warn'
      ? addUsd(sum, debit)
      : sum + debit;
  }, 0);
  const overBudget = spent > limits.budgetUsd.job;
  if (overBudget && limits.budgetPolicy !== 'warn') limit = 'budget_exceeded';
  // A job whose deadline passed is late however its last attempt ended, unless the attempt stopped
  // for a reason of its own (a refusal, an invalid answer and the like keep their cause).
  else if (
    dispatched.cause === null &&
    clock() >= deadline &&
    (dispatched.status === 'finished' ||
      (dispatched.outcome !== null && HALT_OUTCOMES.includes(dispatched.outcome)))
  )
    limit = 'time_limit_exceeded';
  else if (
    dispatched.status === 'finished' &&
    Buffer.byteLength(dispatched.text ?? '', 'utf8') > limits.limits.answerBytes
  )
    limit = 'answer_limit_exceeded';

  let result = dispatchedResult({
    imageExpectations: request.bound.imageCheck?.count,
    head,
    binding,
    dispatched,
    priceCatalog: context.priceCatalog,
    limit,
  });

  let workspace: JobResult['workspace'] = null;
  if (guard) {
    if (result.status === 'finished') workspace = 'kept';
    else if (dispatched.cause === 'restore_failed') workspace = 'partial';
    else if (!guard.changed()) workspace = 'unchanged';
    else if (isHalt(dispatched, limit)) {
      workspace = 'partial';
      try {
        guard.keepPartial();
      } catch {
        // The partial state stays in the workspace; only its copy failed.
      }
    } else {
      try {
        await guard.restore();
        workspace = 'restored';
      } catch {
        workspace = 'partial';
        result = dispatchedResult({
          head,
          binding,
          dispatched,
          priceCatalog: context.priceCatalog,
          limit,
          cause: 'restore_failed',
        });
      }
    }
  }
  const requests = dispatched.attempts.flatMap(
    ({ accounting }, attempt) =>
      accounting?.requests?.map((receipt, request) => ({ attempt, request, ...receipt })) ?? [],
  );
  return {
    result,
    ...(overBudget && limits.budgetPolicy === 'warn'
      ? {
          warnings: [
            { code: 'budget_exceeded' as const, budgetUsd: limits.budgetUsd.job, spentUsd: spent },
          ],
        }
      : {}),
    ...(requests.length ? { requests } : {}),
    text: dispatched.text,
    workspace,
    probeExceptions: dispatched.probeExceptions,
    switches: dispatched.switches,
    attempts: dispatched.attempts.map(({ profile, channel, billing }) => ({
      profile,
      channel,
      billing,
    })),
    message:
      dispatched.message ??
      (dispatched.cause === 'budget' && limits.budgetUsd.job === 0
        ? 'No paid API call starts without a budget. Set "maxBudgetUsd" under "router" in the temrax.config.json of the default branch, for example 10 for at most 10 USD in each job. The subscription needs none.'
        : null),
  };
}
