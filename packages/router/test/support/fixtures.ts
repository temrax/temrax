import '../../../supervisor/test/support/helper-store.ts';
import { registerLauncher, launcherBinding } from '../../src/launchers/index.ts';
import { codexCliProvider } from '../../src/providers/codex-cli.ts';
import { personalHost } from './personal-host.ts';
import type { CodexCliOptions } from '../../src/providers/codex-cli.ts';
import { issueExecution } from '../../../supervisor/src/execution.ts';
// Invented fixtures: model ids, key names and key values exist only in these tests.
import { randomUUID } from 'node:crypto';
import { parseCatalog } from '@temrax/pricing';
import type { ProcessCommand, ProcessOutcome, ProcessLauncher } from '../../src/index.ts';
import type { ModelProfile } from '../../src/index.ts';
import type { CommandRun } from '../../src/types.ts';

export const OPENAI_KEY_NAME = 'TEMRAX_EXAMPLE_OPENAI_KEY';
export const ANTHROPIC_KEY_NAME = 'TEMRAX_EXAMPLE_ANTHROPIC_KEY';
export const OPENAI_KEY = 'invented-openai-key-value-0001';
export const ANTHROPIC_KEY = 'invented-anthropic-key-value-0002';

// Every provider the tests name.
export const RELEASED_PROVIDERS = [
  'openai',
  'anthropic',
  'google',
  'invented',
  'alpha',
  'beta',
  'stub',
];

export const config = {
  credentials: {
    names: [
      { provider: 'openai', name: OPENAI_KEY_NAME },
      { provider: 'anthropic', name: ANTHROPIC_KEY_NAME },
    ],
  },
  security: {
    exclude: [] as string[],
    secretPatterns: [] as string[],
    readProfile: { denyPaths: [] as string[], allowedTools: [] as string[] },
    // The project's data release of the tests: every invented provider, every operation, both sides
    // and attachments, so a test sends what it always sent. Refusals have tests of their own.
    providerData: RELEASED_PROVIDERS.map((provider) => ({
      provider,
      operations: ['review', 'qa', 'role'] as ('review' | 'qa' | 'role')[],
      sides: ['base', 'candidate'] as ('base' | 'candidate')[],
      attachments: true,
    })),
  },
};

export const keys = { [OPENAI_KEY_NAME]: OPENAI_KEY, [ANTHROPIC_KEY_NAME]: ANTHROPIC_KEY };

export function profile(
  id: string,
  provider: string,
  model: string,
  effort = 'high',
): ModelProfile {
  return { id, provider, family: `${provider}-family`, model, effort };
}

export const openaiPrimary = profile('openai-primary', 'openai', 'example-gpt-large');
export const openaiFallback = profile('openai-fallback', 'openai', 'example-gpt-small');
export const anthropicPrimary = profile('anthropic-primary', 'anthropic', 'example-claude-large');
export const anthropicFallback = profile('anthropic-fallback', 'anthropic', 'example-claude-small');

// An invented catalog with one entry per invented model, so attempt costs can be checked by hand.
export const catalog = parseCatalog(
  JSON.stringify({
    schemaVersion: 1,
    models: Object.fromEntries(
      [
        ['example-gpt-large', 'openai'],
        ['example-gpt-small', 'openai'],
        ['example-claude-large', 'anthropic'],
        ['example-claude-small', 'anthropic'],
      ].map(([model, provider]) => [
        model,
        {
          provider,
          inputPerMillion: 2,
          outputPerMillion: 10,
          reasoningPerMillion: 10,
          ...(provider === 'openai' ? { containerSmallPerSession: 0.03 } : {}),
          source: 'https://prices.example.com/models',
          retrievedAt: '2026-11-30',
        },
      ]),
    ),
  }),
);

export const EXECUTABLE = process.platform === 'win32' ? 'C:\\tools\\cli.exe' : '/opt/tools/cli';
export const WORKDIR = process.platform === 'win32' ? 'C:\\work\\checkout' : '/work/checkout';

export const ran = (stdout: string, fields: Partial<ProcessOutcome> = {}): ProcessOutcome => ({
  started: true,
  code: 0,
  stdout,
  stderr: '',
  aborted: false,
  expired: false,
  ...fields,
});

export const lines = (events: readonly unknown[]) =>
  events.map((event) => JSON.stringify(event)).join('\n') + '\n';

// Test-only access to the internal issuer; it is absent from package exports.
export const supervisedFixture = (launch: ProcessLauncher): ProcessLauncher => {
  const execution = issueExecution(async (command) => ({
    ...(await launch(command)),
    confirmedEnd: true,
  }));
  registerLauncher({
    launch: execution,
    location: 'native',
    resolvePath: async (path) => path,
    modelEvidence: async () => null,
  });
  return execution;
};
// The Codex adapter of the tests, on a host marked personal unless the options say otherwise.
export function fixtureCodexProvider(options: CodexCliOptions) {
  const binding = launcherBinding(options.launch);
  if (binding) registerLauncher({ ...binding, modelEvidence: options.modelEvidence });
  return codexCliProvider({ personalHost: personalHost(), ...options });
}

// The commands of a reviewer that read its checkout: one that exited 0 in `cwd`, the folder the
// inference call ran in. Without it a completed Codex attempt is void (`view_unread`).
export const readIn = (cwd: string | undefined): CommandRun[] => [
  { exitCode: 0, cwd: cwd ?? null, output: '' },
];

// The same for the last command a fixture launcher was given.
export const readLast = (commands: readonly ProcessCommand[]): CommandRun[] =>
  readIn(commands.at(-1)?.cwd);

// A launcher that answers each command from a queue and records what it was given.
export function launcher(answers: ProcessOutcome[]) {
  const commands: ProcessCommand[] = [];
  return {
    commands,
    launch: supervisedFixture(async (command: ProcessCommand) => {
      commands.push(command);
      const answer = answers.shift();
      if (!answer) throw new Error('unexpected launch');
      return answer;
    }),
  };
}

export const claudeStatus = {
  api: {
    loggedIn: true,
    apiProvider: 'firstParty',
    authMethod: 'api_key',
    apiKeySource: 'ANTHROPIC_API_KEY',
  },
  subscription: {
    loggedIn: true,
    apiProvider: 'firstParty',
    authMethod: 'claude.ai',
    subscriptionType: 'example-plan',
  },
};

// Session and thread ids are drawn per run, so no id of a real run can appear here.
export const SESSION = randomUUID();
export const THREAD = randomUUID();

export function claudeStream(
  model: string,
  end: 'success' | 'credit' | 'server' | 'refusal' | 'rate' | 'auth' | 'invalid',
) {
  const init = { type: 'system', subtype: 'init', session_id: SESSION, model };
  const usage = {
    input_tokens: 100,
    output_tokens: 50,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };
  if (end === 'success')
    return lines([
      init,
      { type: 'assistant', session_id: SESSION, message: { model, content: [] } },
      {
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: SESSION,
        result: 'VERDICT: APPROVE',
        usage,
      },
    ]);
  if (end === 'refusal')
    return lines([
      init,
      { type: 'assistant', session_id: SESSION, message: { model, stop_reason: 'refusal' } },
      {
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: SESSION,
        result: '',
        stop_reason: 'refusal',
        usage,
      },
    ]);
  const code = {
    credit: 'billing_error',
    server: 'server_error',
    rate: 'rate_limit',
    auth: 'authentication_failed',
    invalid: 'invalid_request',
  }[end];
  return lines([
    init,
    {
      type: 'assistant',
      session_id: SESSION,
      error: code,
      message: { model: '<synthetic>', content: [{ type: 'text', text: 'any wording' }] },
    },
    {
      type: 'result',
      subtype: 'success',
      is_error: true,
      session_id: SESSION,
      result: 'any wording',
      usage,
    },
  ]);
}

export function codexStream(end: 'success' | 'failed' | 'no-thread') {
  if (end === 'no-thread') return lines([{ type: 'error', message: 'any wording' }]);
  const started = { type: 'thread.started', thread_id: THREAD };
  if (end === 'failed')
    return lines([started, { type: 'turn.failed', error: { message: 'any wording' } }]);
  return lines([
    started,
    { type: 'item.completed', item: { type: 'agent_message', text: 'VERDICT: APPROVE' } },
    {
      type: 'turn.completed',
      usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 50 },
    },
  ]);
}
