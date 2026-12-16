// A transport that has no network implementation. Record every request, including counts.
import {
  environmentCredentials,
  geminiApiProvider,
  ProviderRegistry,
  runJob,
  type AttemptReport,
  type GeminiApiOptions,
  type JobRequest,
  type ModelProfile,
  type ProviderAdapter,
} from '../../src/index.ts';
import { config } from './fixtures.ts';
import { job } from './jobs.ts';
import { personalHost } from './personal-host.ts';

export const neon = 'gemini-4-neon';
export const carbon = 'gemini-4-carbon';
export const google = (model = neon, effort = 'high'): ModelProfile => ({
  id: model + '-' + effort,
  model,
  effort,
  provider: 'google',
  family: 'gemini',
});
export const usage = {
  promptTokenCount: 80,
  toolUsePromptTokenCount: 20,
  cachedContentTokenCount: 30,
  candidatesTokenCount: 7,
  thoughtsTokenCount: 3,
  totalTokenCount: 110,
};
export const verdict = { text: 'VERDICT: APPROVE' };
export const call = (id: string) => ({ functionCall: { id, name: 'read_diff', args: {} } });
export const first = (id: string) => ({ ...call(id), thoughtSignature: 'private-signature' });
export const reply = (
  parts: unknown[] = [verdict],
  finishReason: unknown = 'STOP',
  usageMetadata: unknown = usage,
  modelVersion = neon,
) => ({
  candidates: [{ finishReason, content: { role: 'model', parts } }],
  usageMetadata,
  modelVersion,
});

type Reply = () => Response | Promise<Response>;
type Options = {
  readonly request?: Partial<JobRequest>;
  readonly unmarked?: boolean;
  readonly count?: Reply;
  readonly limits?: GeminiApiOptions['limits'];
  readonly clock?: () => number;
};

export async function exercise(replies: Reply[], options: Options = {}) {
  const requests: { url: string; init: RequestInit; body: Record<string, unknown> }[] = [];
  const reports: AttemptReport[] = [];
  let subscriptions = 0;
  const api = geminiApiProvider({
    ...(options.limits ? { limits: options.limits } : {}),
    ...(options.clock ? { clock: options.clock } : {}),
    transport: async (url, init) => {
      requests.push({ url, init, body: JSON.parse(String(init.body)) });
      if (url.endsWith(':countTokens'))
        return options.count ? options.count() : Response.json({ totalTokens: 100 });
      const next = replies.shift();
      if (!next) throw new Error('unexpected request');
      return next();
    },
  });
  const traced: ProviderAdapter = {
    ...api,
    async attempt(request) {
      const report = await api.attempt(request);
      reports.push(report);
      return report;
    },
  };
  const subscription: ProviderAdapter = {
    ...api,
    switchReasons: {},
    id: 'test-subscription',
    billing: 'subscription',
    async attempt() {
      subscriptions++;
      throw new Error('unexpected billing switch');
    },
  };
  const name = 'TEMRAX_TEST_GOOGLE';
  const answer = await runJob(
    job({ operation: 'review', profiles: [google()], ...options.request }),
    {
      registry: new ProviderRegistry([traced, subscription]),
      config: { ...config, credentials: { names: [{ provider: 'google', name }] } },
      credentials: environmentCredentials({ [name]: 'invented-for-the-stub' }),
      priceCatalog: 'test-prices',
      personalHost: options.unmarked ? null : personalHost(['google']),
      ...(options.clock ? { clock: options.clock } : {}),
    },
  );
  return { answer, result: answer.result, requests, reports, subscriptions };
}
