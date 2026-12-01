import { isSupervised } from '@temrax/supervisor/execution';
import { launcherBinding, checkPathControls, PathResolutionStopped } from '../launchers/index.ts';
import { isAbsolute } from 'node:path';
import type { Usage } from '@temrax/pricing';
import { count, MODEL_PATTERN, report } from '../types.ts';
import type { AttemptReport, AttemptRequest, ProviderAdapter } from '../types.ts';
import { childEnvironment, field, jsonLines, text } from './process.ts';
import type { ProcessLauncher, ProcessOutcome } from './process.ts';

export const CODEX_EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const PROFILE = 'temrax_review';
const THREAD = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;

// What the session record of a finished thread says about the model and effort that answered.
export interface ModelEvidence {
  readonly model: string | null;
  readonly effort: string | null;
}

export interface CodexCliOptions {
  readonly executable: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly launch: ProcessLauncher;
  // Reads the model evidence of a thread from where the launcher keeps the session records.
  readonly modelEvidence: (thread: string) => Promise<ModelEvidence | null>;
}

// One TOML inline table; a JSON string is a TOML basic string.
const inline = (entries: readonly (readonly [string, string])[]) =>
  `{${entries.map(([key, value]) => `${JSON.stringify(key)}=${value}`).join(',')}}`;

// The argument vector of the native launcher: the executable itself, no shell, no WSL.
export function codexArgs(
  cwd: string,
  model: string,
  effort: string,
  filesystem: Readonly<Record<string, 'read' | 'deny'>>,
): string[] {
  const rules = Object.entries(filesystem).map(
    ([path, access]) => [path, JSON.stringify(access)] as const,
  );
  const profile = `permissions.${PROFILE}={extends=":read-only",network={enabled=false},filesystem=${inline(
    [...rules, [':workspace_roots', '{"."="read"}']],
  )}}`;
  return [
    'exec',
    '--ignore-rules',
    '--strict-config',
    '--skip-git-repo-check',
    '-C',
    cwd,
    '-m',
    model,
    '-c',
    `model_reasoning_effort="${effort}"`,
    '-c',
    `projects={${JSON.stringify(cwd)}={trust_level="untrusted"}}`,
    '-c',
    profile,
    '-c',
    `default_permissions="${PROFILE}"`,
    '-c',
    'approval_policy="never"',
    '-c',
    'web_search="disabled"',
    '--json',
    '-',
  ];
}

export function codexUsage(native: unknown): Usage | null {
  const input = count(field(native, 'input_tokens'));
  const output = count(field(native, 'output_tokens'));
  if (input === undefined || output === undefined) return null;
  const cached = count(field(native, 'cached_input_tokens'));
  return {
    input_tokens: input,
    output_tokens: output,
    ...(cached === undefined ? {} : { input_tokens_details: { cached_tokens: cached } }),
  };
}

interface Stream {
  readonly thread: string | null;
  readonly answer: string | null;
  readonly usage: Usage | null;
  readonly failed: boolean;
}

export function parseCodex(stdout: string): Stream | null {
  const events = jsonLines(stdout);
  if (events === null) return null;
  let thread: string | null = null;
  let answer: string | null = null;
  let usage: Usage | null = null;
  let failed = false;
  for (const event of events) {
    if (event.type === 'thread.started') thread = text(event.thread_id);
    if (event.type === 'item.completed' && field(event.item, 'type') === 'agent_message')
      answer = text(field(event.item, 'text'));
    if (event.type === 'turn.completed') usage = codexUsage(event.usage);
    if (event.type === 'turn.failed' || event.type === 'error') failed = true;
  }
  return { thread, answer, usage, failed };
}

// The CLI reports failures only as text; none of it is read as unavailability once a thread ran.
export function classifyCodex(run: ProcessOutcome): {
  report: AttemptReport;
  thread: string | null;
} {
  const none = { thread: null };
  if (run.aborted) return { ...none, report: report('interrupted', { detail: 'aborted' }) };
  if (run.expired) return { ...none, report: report('limit_exceeded', { detail: 'deadline' }) };
  // The CLI reports no structured error: nothing it ends with is evidence of unavailability.
  if (!run.started)
    return {
      ...none,
      report: report('invalid_response', { detail: 'the Codex CLI did not start' }),
    };
  const stream = parseCodex(run.stdout);
  if (stream === null)
    return { ...none, report: report('invalid_response', { detail: 'malformed stream output' }) };
  const usage = stream.usage;
  if (run.code !== 0 || stream.failed)
    return {
      ...none,
      report:
        stream.thread === null
          ? report('invalid_response', { usage, detail: 'no thread started' })
          : report('interrupted', { usage, detail: 'the thread failed' }),
    };
  if (stream.thread === null || !THREAD.test(stream.thread) || stream.answer === null)
    return { ...none, report: report('invalid_response', { usage, detail: 'no answer' }) };
  return { thread: stream.thread, report: report('completed', { usage, text: stream.answer }) };
}

// The Codex CLI on the subscription (ChatGPT login), started by the native launcher. It never
// receives an API key: the login must be the subscription, or nothing runs.
export function codexCliProvider(options: CodexCliOptions): ProviderAdapter {
  const invalid = (reason: string) => new TypeError(`codex-cli: ${reason}`);
  if (!isAbsolute(options.executable)) throw invalid('absolute paths');
  const binding = launcherBinding(options.launch);
  if (!binding) throw invalid('launcher binding required');
  if (binding.modelEvidence !== options.modelEvidence) throw invalid('launcher evidence binding');
  if (!isSupervised(options.launch)) throw invalid('supervisor launcher required');
  const attempt = async (request: AttemptRequest): Promise<AttemptReport> => {
    if (!MODEL_PATTERN.test(request.model) || !CODEX_EFFORTS.includes(request.effort))
      return report('invalid_response', { detail: 'model or effort outside the allowed form' });
    if (request.credential !== null)
      return report('authentication_failed', { detail: 'a subscription attempt takes no key' });
    // The reviewer reads the fresh checkout of the bound view under the generated profile only.
    const hostCheckout = request.release?.checkout;
    if (typeof hostCheckout !== 'string' || !isAbsolute(hostCheckout))
      return report('invalid_response', { detail: 'no released checkout' });
    const profile = request.release.profiles.codex;
    if (profile === null)
      return report('invalid_response', {
        detail: 'the read profile allows only some read tools, which the Codex CLI cannot enforce',
      });
    // Translate structured host paths before building argv or TOML; never rewrite rule text.
    let checkout: string;
    const filesystem: Record<string, 'deny'> = {};
    const resolve = async (path: string) => {
      checkPathControls(request);
      const resolved = await binding.resolvePath(path, request);
      checkPathControls(request);
      return resolved;
    };
    try {
      checkout = await resolve(hostCheckout);
      for (const [path, access] of Object.entries(profile.filesystem))
        filesystem[path === ':root' ? path : await resolve(path)] = access;
    } catch (error) {
      if (!(error instanceof PathResolutionStopped)) throw error;
      return report(error.reason === 'aborted' ? 'interrupted' : 'limit_exceeded', {
        detail: error.reason,
      });
    }
    const env = childEnvironment(options.environment);
    const common = { executable: options.executable, cwd: checkout, env };
    const login = await options.launch({
      ...common,
      args: ['login', 'status'],
      input: '',
      signal: request.signal,
      deadline: request.deadline,
    });
    if (!login.started)
      return report('invalid_response', { detail: 'the Codex CLI did not start' });
    // Only the outcome is kept: the status text may show part of a key.
    if (login.code !== 0 || !/^logged in using chatgpt\b/imu.test(login.stdout))
      return report('authentication_failed', {
        detail: 'the Codex CLI is not logged in with the subscription; no inference started',
      });
    const run = await options.launch({
      ...common,
      args: codexArgs(checkout, request.model, request.effort, filesystem),
      input: request.prompt,
      signal: request.signal,
      deadline: request.deadline,
    });
    const { report: classified, thread } = classifyCodex(run);
    if (thread === null) return classified;
    const evidence = await options.modelEvidence(thread);
    const mismatch =
      evidence === null ||
      evidence.model !== request.model ||
      (evidence.effort !== null && evidence.effort !== request.effort);
    return {
      ...classified,
      outcome: mismatch ? 'model_mismatch' : 'completed',
      evidencedModel: evidence?.model ?? null,
    };
  };
  return {
    execution: {
      read: true,
      write: false,
      workLocation: {
        kind: binding.location,
        path: null,
      },
      providerSession: 'codex-thread',
      confirmedEnd: isSupervised(options.launch),
    },
    id: 'codex-cli',
    provider: 'openai',
    billing: 'subscription',
    operations: ['review'],
    usageFormat: 'codex-exec-json',
    readsView: 'checkout',
    attempt,
  };
}
