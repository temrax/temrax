// Scripted providers and an invented bound view for the job, result and QA tests. Every model id,
// key, hash and path here is invented.
import { randomBytes } from 'node:crypto';
import {
  environmentCredentials,
  ProviderRegistry,
  ROUTER_LIMIT_DEFAULTS,
} from '../../src/index.ts';
import { report } from '../../src/types.ts';
import type {
  AttemptReport,
  AttemptRequest,
  Binding,
  JobContext,
  JobRequest,
  Operation,
  Outcome,
  ProviderAdapter,
  RouterLimits,
} from '../../src/index.ts';
import {
  anthropicFallback,
  anthropicPrimary,
  catalog,
  config,
  keys,
  openaiFallback,
  openaiPrimary,
} from './fixtures.ts';
import { personalHost } from './personal-host.ts';
import { bound } from './view.ts';

export { anthropicFallback, anthropicPrimary, openaiFallback, openaiPrimary };

const hex = (bytes: number) => randomBytes(bytes).toString('hex');

export function binding(): Binding {
  return {
    format: 'evidence-bytes-v1',
    base: hex(20),
    candidate: hex(20),
    diffSha256: hex(32),
    viewSha256: hex(32),
    requestSha256: hex(32),
    attachments: [],
    omissions: [],
  };
}

// 100 000 input and 10 000 output tokens: 0.30 USD at the invented catalog's rates.
export const USAGE = { input_tokens: 100_000, output_tokens: 10_000 };

export type Step = (request: AttemptRequest) => AttemptReport | Promise<AttemptReport>;

// An answer from the requested model.
export const answer =
  (text: string, outcome: Outcome = 'completed', usage: typeof USAGE | null = USAGE): Step =>
  (request) =>
    report(outcome, { evidencedModel: request.model, usage, text });

// An end without an answer.
export const ended =
  (outcome: Outcome, usage: typeof USAGE | null = null): Step =>
  () =>
    report(outcome, { usage, detail: outcome });

export interface Script {
  readonly openaiApi?: Step[];
  readonly openaiSubscription?: Step[];
  readonly anthropicApi?: Step[];
  readonly anthropicSubscription?: Step[];
}

function adapter(
  id: ProviderAdapter['id'],
  provider: string,
  billing: 'api' | 'subscription',
  operations: readonly Operation[],
  steps: Step[],
  calls: string[],
  switchReasons?: ProviderAdapter['switchReasons'],
): ProviderAdapter {
  return {
    id,
    provider,
    billing,
    operations,
    execution: {
      read: true,
      write: operations.includes('qa'),
      workLocation: { kind: 'native', path: null },
      providerSession: 'custom',
      confirmedEnd: true,
    },
    usageFormat: 'invented',
    readsView: 'functions',
    ...(switchReasons && { switchReasons }),
    async attempt(request) {
      calls.push(`${provider}/${billing}:${request.model}`);
      const step = steps.shift();
      if (!step) throw new Error(`unexpected ${provider}/${billing} attempt`);
      return step(request);
    },
  };
}

export function scripted(script: Script) {
  const calls: string[] = [];
  const registry = new ProviderRegistry([
    adapter(
      'openai-agents-api',
      'openai',
      'api',
      ['review', 'role'],
      [...(script.openaiApi ?? [])],
      calls,
      { review: ['credit_exhausted', 'spending_limit', 'unavailable'] },
    ),
    adapter(
      'codex-cli',
      'openai',
      'subscription',
      ['review'],
      [...(script.openaiSubscription ?? [])],
      calls,
    ),
    adapter(
      'claude-cli',
      'anthropic',
      'api',
      ['review', 'qa'],
      [...(script.anthropicApi ?? [])],
      calls,
      { review: ['credit_exhausted', 'unavailable'], qa: ['credit_exhausted', 'unavailable'] },
    ),
    adapter(
      'claude-cli',
      'anthropic',
      'subscription',
      ['review', 'qa'],
      [...(script.anthropicSubscription ?? [])],
      calls,
    ),
  ]);
  return { registry, calls };
}

export function context(registry: ProviderRegistry, fields: Partial<JobContext> = {}): JobContext {
  return {
    registry,
    credentials: environmentCredentials(keys),
    config,
    catalog,
    priceCatalog: 'invented-catalog-2026-11-30',
    personalHost: personalHost(),
    ...fields,
  };
}

export const LIMITS: RouterLimits = {
  ...ROUTER_LIMIT_DEFAULTS,
  budgetUsd: { job: 5 },
};

// A job over the standard view: its prompt is bound there, and the binding is that of the
// bound request plus an invented digest of the retained original diff.
export function job(fields: Partial<JobRequest> & Pick<JobRequest, 'operation'>): JobRequest {
  const prompt = fields.prompt ?? 'Review the bound view.';
  const request = bound(fields.operation, prompt);
  const { format, base, candidate, viewSha256, requestSha256, attachments, omissions } =
    request.binding;
  return {
    job: `job-${hex(4)}`,
    configuredRoute: 'api-first',
    callerProvider: null,
    profiles: [openaiPrimary],
    prompt,
    bound: request,
    binding: {
      format,
      base,
      candidate,
      diffSha256: hex(32),
      viewSha256,
      requestSha256,
      attachments: [...attachments],
      omissions: omissions.map((omission) => ({ ...omission })),
    },
    limits: LIMITS,
    ...fields,
  };
}
