import { bundledCatalog, priceEntry } from '@temrax/pricing';
import { spendLimit } from '../spend.ts';
import { count, MODEL_PATTERN, report } from '../types.ts';
import type { AttemptReport, AttemptRequest, ProviderAdapter } from '../types.ts';
import { GoogleAccount } from './gemini-account.ts';
import { completion, httpEnd } from './gemini-response.ts';
import { declarations, readStep } from './gemini-tools.ts';
import { DEFAULT_LIMITS, INSTRUCTIONS } from './openai-responses-api.ts';
import type { ResponsesApiOptions } from './openai-responses-api.ts';
import { field, text } from './process.ts';

export const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
export type GeminiApiOptions = ResponsesApiOptions;

function refused(detail: string): AttemptReport {
  return report(detail === 'key_missing' ? 'authentication_failed' : 'invalid_response', {
    detail,
    spentUsd: 0,
    accounting: {
      billableUsage: {
        input_tokens: 0,
        output_tokens: 0,
        input_tokens_details: { cached_tokens: 0 },
      },
      costCoverage: 'whole',
    },
  });
}

// The provider counts the same bound request it is about to answer, including
// tools, instructions, signatures and previous responses. Redirects must never
// forward the released view or the API header to a different endpoint.
async function run(
  options: GeminiApiOptions,
  base: string,
  request: AttemptRequest,
): Promise<AttemptReport> {
  const key = request.credential;
  if (!key) return refused('key_missing');
  const entry =
    request.price === undefined ? priceEntry(bundledCatalog, request.model) : request.price;
  if (
    request.operation !== 'review' ||
    !MODEL_PATTERN.test(request.model) ||
    entry?.provider !== 'google' ||
    !entry.thinkingLevels.includes(request.effort)
  )
    return refused('unsupported_profile');
  const read = request.release?.functions;
  if (!read) return refused('view_missing');
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  const clock = options.clock ?? Date.now;
  const deadline = Math.min(clock() + limits.turnMs, request.deadline ?? Infinity);
  const controller = new AbortController();
  const signal = request.signal
    ? AbortSignal.any([controller.signal, request.signal])
    : controller.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // With the real clock, `setTimeout` can wake before `Date.now()` reaches `deadline` when the
  // event loop's cached tick lags behind wall time; re-arm until the clock reaches `deadline` so
  // the job does not report an early abort as a non-time limit.
  const arm = () => {
    if (signal.aborted) return;
    const left = deadline - clock();
    if (left <= 0) {
      controller.abort();
      return;
    }
    timer = setTimeout(
      options.clock ? () => controller.abort() : arm,
      Math.min(Math.ceil(left), 2_147_483_647),
    );
  };
  arm();
  const expired = () => signal.aborted || clock() >= deadline;
  const ledger = new GoogleAccount(entry, request.spend ?? spendLimit(entry, Infinity));
  const halt = () =>
    request.signal?.aborted
      ? ledger.finish('interrupted', 'aborted')
      : ledger.finish('limit_exceeded', 'turn_limit');
  const budgetStop = () => ledger.finish('limit_exceeded', 'budget', { budgetReached: true });
  const failure = () => (expired() ? halt() : ledger.finish('interrupted', 'connection_lost'));
  const model = 'models/' + request.model;
  const post = async (method: 'countTokens' | 'generateContent', body: string) => {
    const response = await options.transport(base + '/' + model + ':' + method, {
      method: 'POST',
      body,
      signal,
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key.reveal() },
    });
    let raw: string;
    try {
      raw = await response.text();
    } catch {
      // A lost generation body leaves the charge uncertain. An error status
      // already received still carries its HTTP billing decision.
      if (response.status === 200) throw new Error('response body lost');
      raw = '';
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      json = undefined;
    }
    return { status: response.status, json };
  };
  const seen = new Set<string>();
  const contents: unknown[] = [{ role: 'user', parts: [{ text: request.prompt }] }];
  const shape = {
    model,
    contents,
    systemInstruction: { parts: [{ text: INSTRUCTIONS }] },
    tools: [{ functionDeclarations: declarations(read) }],
    generationConfig: {
      maxOutputTokens: entry.maxOutputTokens,
      thinkingConfig: { thinkingLevel: request.effort.toUpperCase() },
    },
    serviceTier: 'standard',
    store: false,
  };
  try {
    for (;;) {
      if (expired()) return halt();
      let counting: string, creating: string;
      try {
        counting = JSON.stringify({ generateContentRequest: shape });
        creating = JSON.stringify(shape);
      } catch {
        return ledger.finish('invalid_response', 'unwritable_request');
      }
      if (expired()) return halt();
      let counted;
      try {
        counted = await post('countTokens', counting);
      } catch {
        return failure();
      }
      if (expired()) return halt();
      if (counted.status !== 200) {
        const { outcome, detail } = httpEnd(counted.status, counted.json);
        return ledger.finish(outcome, detail);
      }
      const input = count(field(counted.json, 'totalTokens'));
      if (input === undefined) return ledger.finish('invalid_response', 'missing_input_count');
      const reservation = ledger.reserve(input);
      if (!reservation) return budgetStop();
      if (expired()) return halt();
      let reply;
      try {
        reply = await post('generateContent', creating);
      } catch {
        ledger.settle(reservation, undefined, 'unknown');
        return failure();
      }
      if (reply.status !== 200) {
        ledger.settle(
          reservation,
          field(reply.json, 'usageMetadata'),
          reply.status >= 400 && reply.status < 600 ? 'free' : 'unknown',
        );
        if (expired()) return halt();
        const { outcome, detail } = httpEnd(reply.status, reply.json);
        return ledger.finish(outcome, detail);
      }
      const response = completion(reply.json);
      const fault = ledger.settle(reservation, field(reply.json, 'usageMetadata'), response.charge);
      if (expired()) return halt();
      if (fault === 'budget') return budgetStop();
      if (fault === 'reservation_exceeded' || fault === 'unexpected_service_tier')
        return ledger.finish('invalid_response', fault);
      if (response.end) return ledger.finish(response.end.outcome, response.end.detail);
      const version = text(field(reply.json, 'modelVersion'));
      if (version === null || !entry.modelVersions.includes(version))
        return ledger.finish('model_mismatch', 'model_version');
      if (fault) return ledger.finish('invalid_response', fault);
      const step = readStep(response.parts, read, seen, limits.functionCalls, expired);
      if (expired()) return halt();
      if ('error' in step) return ledger.finish(step.error, 'invalid_or_excessive_parts');
      if ('answer' in step)
        return ledger.finish('completed', null, {
          text: step.answer,
          evidencedModel: version,
        });
      contents.push(
        { role: 'model', parts: response.parts },
        { role: 'user', parts: step.results },
      );
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function geminiApiProvider(options: GeminiApiOptions): ProviderAdapter {
  const url = new URL(options.baseUrl ?? GEMINI_BASE_URL);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    throw new TypeError('gemini-api: the base URL must be https without credentials');
  const base = url.href.replace(/\/$/u, '');
  return {
    execution: {
      read: true,
      write: false,
      workLocation: { kind: 'remote', path: null },
      providerSession: 'custom',
      confirmedEnd: false,
    },
    id: 'gemini-api',
    provider: 'google',
    billing: 'api',
    operations: ['review'],
    switchReasons: { review: ['credit_exhausted', 'spending_limit'] },
    usageFormat: 'google-generate-content',
    readsView: 'functions',
    endpoint: base,
    attempt: (request) => run(options, base, request),
  };
}
