import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { removeAll } from './support/world.ts';
import {
  DEFAULT_CLIENT_LOOKUP_TIMEOUT_MS,
  defaultClientLookupRunner,
  ensureClientModels,
  isClaudeSignedIn,
  lookupAntigravityModels,
  lookupClaudeModels,
  lookupCodexModels,
  parseAgyModels,
  parseClaudeInitializeResponse,
  parseCodexDebugModels,
  refreshClientModels,
  resolveClientExecutable,
  sanitizedLookupEnvironment,
  toStoredModels,
} from '../src/agents/client-models.ts';
import type {
  ClientCall,
  ClientCallResult,
  ClientLookupRunner,
  ClientProtocolStep,
} from '../src/agents/client-models.ts';
import {
  availableModels,
  isSnapshotStale,
  readModelSnapshot,
  writeModelSnapshot,
} from '../src/agents/model-store.ts';
import type { ModelListSnapshot } from '../src/agents/model-store.ts';
import { placesOf, realHome } from '../src/places.ts';

// Recorded real outputs (personal account fields removed) from agy 1.6.5, codex-cli 0.177.1,
// and claude 2.1.348 on 2026-12-30.
const AGY_LIVE_STDOUT = [
  'gemini-4-neon-high\tGemini Neon (High)',
  'gemini-4-neon-xhigh\tGemini Neon (XHigh)',
  'gemini-4-neon-medium\tGemini Neon (Medium)',
  'gemini-4-neon-low\tGemini Neon (Low)',
  'gemini-4-carbon-medium\tGemini Carbon (Medium)',
  'gemini-4-carbon-high\tGemini Carbon (High)',
  'gemini-4-carbon-low\tGemini Carbon (Low)',
  'gemini-helium-high\tGemini Helium (High)',
  'gemini-helium-xhigh\tGemini Helium (XHigh)',
  'gemini-helium-medium\tGemini Helium (Medium)',
  'gemini-helium-low\tGemini Helium (Low)',
  'gemini-4-hydrogen-high\tGemini Hydrogen (High)',
  'gemini-4-hydrogen-xhigh\tGemini Hydrogen (XHigh)',
  'gemini-4-hydrogen-medium\tGemini Hydrogen (Medium)',
  'gemini-4-hydrogen-low\tGemini Hydrogen (Low)',
  'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
  'gemini-pro-orchestrator\tOrchestrator (Carbon)',
  'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
  'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
  'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
  'claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)',
  'claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)',
  'claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)',
].join('\n');

const CODEX_PAGE_1 = {
  data: [
    {
      id: 'gpt-6.3-astra',
      model: 'gpt-6.3-astra',
      displayName: 'GPT-6.3-Astra',
      hidden: false,
      isDefault: true,
      defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: [
        { reasoningEffort: 'low' },
        { reasoningEffort: 'medium' },
        { reasoningEffort: 'high' },
        { reasoningEffort: 'xhigh' },
        { reasoningEffort: 'max' },
        { reasoningEffort: 'ultra' },
        { reasoningEffort: 'persistent' },
      ],
    },
    {
      id: 'gpt-reserve',
      model: 'gpt-reserve',
      displayName: 'GPT-Reserve',
      hidden: true,
      isDefault: false,
      defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: [{ reasoningEffort: 'medium' }],
    },
  ],
  nextCursor: 'page-2-token',
};

const CODEX_PAGE_2 = {
  data: [
    {
      id: 'gpt-6-luna',
      model: 'gpt-6-luna',
      displayName: 'GPT-6-Luna',
      hidden: false,
      isDefault: false,
      defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: [
        { reasoningEffort: 'low' },
        { reasoningEffort: 'medium' },
        { reasoningEffort: 'high' },
        { reasoningEffort: 'xhigh' },
        { reasoningEffort: 'max' },
      ],
    },
  ],
  nextCursor: null,
};

const CODEX_DEBUG_JSON = JSON.stringify({
  models: [
    {
      slug: 'gpt-6.3-astra',
      display_name: 'GPT-6.3-Astra',
      visibility: 'list',
      default_reasoning_level: 'medium',
      supported_reasoning_levels: [
        { effort: 'low' },
        { effort: 'medium' },
        { effort: 'high' },
        { effort: 'xhigh' },
        { effort: 'max' },
        { effort: 'ultra' },
        { effort: 'persistent' },
      ],
    },
    {
      slug: 'codex-auto-review',
      display_name: 'Codex Auto Review',
      visibility: 'hide',
      default_reasoning_level: 'medium',
      supported_reasoning_levels: [{ effort: 'medium' }],
    },
  ],
});

const CLAUDE_INITIALIZE_RESPONSE = {
  type: 'control_response',
  response: {
    subtype: 'success',
    request_id: 'temrax-models-1',
    response: {
      claude_code_version: '2.1.348',
      account: { email: 'private@example.invalid', organizationUuid: 'secret-org-id' },
      models: [
        {
          value: 'default',
          resolvedModel: 'claude-opus-5-5',
          displayName: 'Default (recommended)',
          supportsEffort: true,
          supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        },
        {
          value: 'opus',
          resolvedModel: 'claude-opus-5-5',
          displayName: 'Opus 5.5',
          supportsEffort: true,
          supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        },
        {
          value: 'claude-fable-5-2',
          resolvedModel: 'claude-fable-5-2',
          displayName: 'Fable 5.2',
          supportsEffort: true,
          supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        },
        {
          value: 'claude-haiku-4-5-20251001',
          resolvedModel: 'claude-haiku-4-5-20251001',
          displayName: 'Haiku 4.5',
          overflow: true,
          supportsThinkingOff: true,
        },
        {
          value: 'claude-opus-4-6',
          resolvedModel: 'claude-opus-4-6',
          displayName: 'Opus 4.6',
          overflow: true,
          supportsEffort: true,
          supportedEffortLevels: ['low', 'medium', 'high', 'max'],
        },
      ],
    },
  },
};

function makeRunner(handlers: {
  run?: (call: ClientCall) => ClientCallResult | Promise<ClientCallResult>;
  protocol?: (
    call: ClientCall,
    initial: string,
    onLine: (line: string) => ClientProtocolStep | void,
  ) => ClientCallResult | Promise<ClientCallResult>;
}): { readonly runner: ClientLookupRunner; readonly calls: ClientCall[] } {
  const calls: ClientCall[] = [];
  const runner: ClientLookupRunner = {
    async run(call) {
      calls.push(call);
      if (handlers.run === undefined)
        return { started: true, exitCode: 1, stdout: '', stderr: '', timedOut: false };
      return handlers.run(call);
    },
    async runProtocol(call, initial, onLine) {
      calls.push(call);
      if (handlers.protocol === undefined)
        return { started: true, exitCode: 1, stdout: '', stderr: '', timedOut: false };
      return handlers.protocol(call, initial, onLine);
    },
  };
  return { runner, calls };
}

function makeTempDir(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'temrax-v373-'));
  t.after(() => removeAll(dir));
  return dir;
}

function isolatedEnv(): Readonly<Record<string, string | undefined>> {
  return {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    SYSTEMROOT: process.env.SYSTEMROOT,
  };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidDeath(pid: number, maxMs = 5000): Promise<boolean> {
  const until = Date.now() + maxMs;
  while (Date.now() < until) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return !isPidAlive(pid);
}

test('DEFAULT_CLIENT_LOOKUP_TIMEOUT_MS is 10 seconds and sanitizedLookupEnvironment strips secrets', () => {
  assert.equal(DEFAULT_CLIENT_LOOKUP_TIMEOUT_MS, 10_000);
  const clean = sanitizedLookupEnvironment({
    PATH: '/usr/bin',
    HOME: '/home/example',
    TEMRAX_OPENAI_API_KEY: 'sk-secret',
    TEMRAX_ANTHROPIC_API_KEY: 'sk-ant-secret',
    TEMRAX_GOOGLE_API_KEY: 'AIza-secret',
    OPENAI_API_KEY: 'sk-env',
    ANTHROPIC_API_KEY: 'sk-ant-env',
    GEMINI_API_KEY: 'gem-env',
    GOOGLE_API_KEY: 'goog-env',
    CLAUDECODE: '1',
    CLAUDE_CODE_SESSION_ID: '00000000-0000-4000-8000-000000000001',
    CLAUDE_PID: '12345',
  });
  assert.deepEqual(clean, { PATH: '/usr/bin', HOME: '/home/example' });
});

test('parseAgyModels groups all 23 live slugs into 8 logical models with exact efforts and orchestrators', () => {
  const parsed = parseAgyModels(AGY_LIVE_STDOUT);
  assert.equal(parsed.status, 'ok');
  assert.equal(parsed.models.length, 8);

  const byName = new Map(parsed.models.map((m) => [m.name, m]));
  assert.deepEqual(byName.get('gemini-4-neon')?.efforts, ['high', 'xhigh', 'medium', 'low']);
  assert.deepEqual(byName.get('gemini-4-carbon')?.efforts, ['medium', 'high', 'low']);
  assert.equal(byName.get('gemini-4-carbon')?.efforts?.includes('xhigh'), false);
  assert.deepEqual(byName.get('gemini-helium')?.efforts, ['high', 'xhigh', 'medium', 'low']);
  assert.deepEqual(byName.get('gemini-4-hydrogen')?.efforts, ['high', 'xhigh', 'medium', 'low']);
  assert.deepEqual(byName.get('gemini-pro-orchestrator-neon'), {
    name: 'gemini-pro-orchestrator-neon',
    displayName: 'Orchestrator (Neon)',
    efforts: [],
    effortBasis: 'source',
    slugs: ['gemini-pro-orchestrator-neon'],
  });
  assert.deepEqual(byName.get('gemini-pro-orchestrator')?.efforts, []);
  assert.deepEqual(byName.get('claude-opus-5-5')?.efforts, ['low', 'medium', 'high']);
  assert.deepEqual(byName.get('claude-sonnet-5-5')?.efforts, ['low', 'medium', 'high']);

  const stored = toStoredModels(parsed.models);
  assert.equal(stored[0]!.name, 'claude-opus-5-5');
  assert.deepEqual(Object.keys(stored[0]!), ['name', 'efforts', 'effortBasis']);
});

test('parseAgyModels distinguishes complete empty output from malformed text', () => {
  assert.deepEqual(parseAgyModels('   \n'), { status: 'ok', models: [] });
  assert.equal(parseAgyModels('not a tab separated line\n').status, 'malformed');
});

test('signed-out vs signed-in pair for Antigravity refuses signed-out without calling agy models', async () => {
  const signedOut = makeRunner({
    run: (call) => {
      if (call.args[0] === 'login')
        return { started: true, exitCode: 1, stdout: '', stderr: 'not logged in', timedOut: false };
      throw new Error('must not call agy models when signed out');
    },
  });
  assert.equal(
    (await lookupAntigravityModels('/fake/agy', {}, signedOut.runner)).status,
    'not_signed_in',
  );
  assert.equal(signedOut.calls.length, 1);

  const signedIn = makeRunner({
    run: (call) => {
      if (call.args[0] === 'login')
        return { started: true, exitCode: 0, stdout: 'Signed in', stderr: '', timedOut: false };
      return {
        started: true,
        exitCode: 0,
        stdout: AGY_LIVE_STDOUT,
        stderr: 'Fetching...\n',
        timedOut: false,
      };
    },
  });
  const ok = await lookupAntigravityModels('/fake/agy', {}, signedIn.runner);
  assert.equal(ok.status, 'ok');
  assert.equal(ok.models.length, 8);
});

test('signed-out vs signed-in pair for Codex gates on login status and disables hooks', async () => {
  const signedOut = makeRunner({
    run: (call) => {
      if (call.args[0] === 'login')
        return { started: true, exitCode: 1, stdout: '', stderr: 'Not logged in', timedOut: false };
      throw new Error('must not query codex models when signed out');
    },
  });
  assert.equal(
    (await lookupCodexModels('/fake/codex', {}, signedOut.runner)).status,
    'not_signed_in',
  );
  assert.equal(signedOut.calls.length, 1);

  const signedIn = makeRunner({
    run: (call) => {
      if (call.args[0] === 'login')
        return {
          started: true,
          exitCode: 0,
          stdout: 'Logged in using ChatGPT',
          stderr: '',
          timedOut: false,
        };
      return { started: true, exitCode: 1, stdout: '', stderr: '', timedOut: false };
    },
    protocol: (call, _initial, onLine) => {
      assert.deepEqual(call.args, ['app-server', '--disable', 'hooks', '--stdio']);
      const step1 = onLine(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: { userAgent: 'codex' } }),
      );
      assert.ok(step1?.send?.includes('"model/list"'));
      const step2 = onLine(JSON.stringify({ jsonrpc: '2.0', id: 2, result: CODEX_PAGE_1 }));
      assert.ok(step2?.send?.includes('"page-2-token"'));
      const step3 = onLine(JSON.stringify({ jsonrpc: '2.0', id: 3, result: CODEX_PAGE_2 }));
      assert.equal(step3?.done, true);
      return { started: true, exitCode: 0, stdout: '', stderr: '', timedOut: false };
    },
  });

  const result = await lookupCodexModels('/fake/codex', {}, signedIn.runner);
  assert.equal(result.status, 'ok');
  assert.deepEqual(
    result.models.map((m) => m.name),
    ['gpt-6.3-astra', 'gpt-6-luna'],
  );
  assert.equal(result.models[0]!.efforts?.includes('persistent'), true);
  assert.equal(result.models[1]!.efforts?.includes('ultra'), false);
});

test('lookupCodexModels rejects partial pagination, cursor loops, and uses fallback with --disable hooks', async () => {
  const brokenSecondPage = makeRunner({
    run: () => ({ started: true, exitCode: 0, stdout: 'Logged in', stderr: '', timedOut: false }),
    protocol: (_call, _initial, onLine) => {
      onLine(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }));
      onLine(JSON.stringify({ jsonrpc: '2.0', id: 2, result: CODEX_PAGE_1 }));
      onLine(JSON.stringify({ jsonrpc: '2.0', id: 3, error: { code: -32000, message: 'boom' } }));
      return { started: true, exitCode: 0, stdout: '', stderr: '', timedOut: false };
    },
  });
  assert.equal(
    (await lookupCodexModels('/fake/codex', {}, brokenSecondPage.runner)).status,
    'partial_page',
  );

  const cursorLoop = makeRunner({
    run: () => ({ started: true, exitCode: 0, stdout: 'Logged in', stderr: '', timedOut: false }),
    protocol: (_call, _initial, onLine) => {
      onLine(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }));
      onLine(JSON.stringify({ jsonrpc: '2.0', id: 2, result: CODEX_PAGE_1 }));
      const step = onLine(JSON.stringify({ jsonrpc: '2.0', id: 3, result: CODEX_PAGE_1 }));
      assert.equal(step?.done, true);
      return { started: true, exitCode: 0, stdout: '', stderr: '', timedOut: false };
    },
  });
  assert.equal(
    (await lookupCodexModels('/fake/codex', {}, cursorLoop.runner)).status,
    'partial_page',
  );

  const fallback = makeRunner({
    run: (call) => {
      if (call.args[0] === 'login')
        return { started: true, exitCode: 0, stdout: 'Logged in', stderr: '', timedOut: false };
      assert.deepEqual(call.args, ['debug', 'models', '--disable', 'hooks']);
      return { started: true, exitCode: 0, stdout: CODEX_DEBUG_JSON, stderr: '', timedOut: false };
    },
    protocol: () => ({
      started: true,
      exitCode: 1,
      stdout: '',
      stderr: 'unsupported',
      timedOut: false,
    }),
  });
  const ok = await lookupCodexModels('/fake/codex', {}, fallback.runner);
  assert.equal(ok.status, 'ok');
  assert.deepEqual(
    ok.models.map((m) => m.name),
    ['gpt-6.3-astra'],
  );
  assert.equal(parseCodexDebugModels('not json').status, 'malformed');
});

test('signed-out vs signed-in pair for Claude Code gates on firstParty auth and runs safe-mode without project settings', async () => {
  assert.equal(
    isClaudeSignedIn(JSON.stringify({ loggedIn: true, apiProvider: 'firstParty' })),
    true,
  );
  assert.equal(
    isClaudeSignedIn(JSON.stringify({ loggedIn: false, apiProvider: 'firstParty' })),
    false,
  );
  assert.equal(isClaudeSignedIn(JSON.stringify({ loggedIn: true, apiProvider: 'bedrock' })), false);

  const signedOut = makeRunner({
    run: () => ({
      started: true,
      exitCode: 0,
      stdout: JSON.stringify({ loggedIn: false }),
      stderr: '',
      timedOut: false,
    }),
  });
  assert.equal(
    (await lookupClaudeModels('/fake/claude', {}, signedOut.runner)).status,
    'not_signed_in',
  );
  assert.equal(signedOut.calls.length, 1);

  const signedIn = makeRunner({
    run: () => ({
      started: true,
      exitCode: 0,
      stdout: JSON.stringify({
        loggedIn: true,
        apiProvider: 'firstParty',
        email: 'drop@me.invalid',
      }),
      stderr: '',
      timedOut: false,
    }),
    protocol: (call, initial, onLine) => {
      assert.equal(call.args.includes('--safe-mode'), true);
      assert.equal(call.args.includes('--setting-sources'), true);
      assert.equal(call.args[call.args.indexOf('--setting-sources') + 1], '');
      assert.equal(call.args.includes('--no-session-persistence'), true);
      assert.ok(initial.includes('"subtype":"initialize"'));
      const step = onLine(JSON.stringify(CLAUDE_INITIALIZE_RESPONSE));
      assert.equal(step?.done, true);
      return { started: true, exitCode: 0, stdout: '', stderr: '', timedOut: false };
    },
  });
  const ok = await lookupClaudeModels(
    '/fake/claude',
    { ANTHROPIC_API_KEY: 'never-pass' },
    signedIn.runner,
  );
  assert.equal(ok.status, 'ok');
  assert.equal(signedIn.calls[1]!.environment.ANTHROPIC_API_KEY, undefined);

  const parsed = parseClaudeInitializeResponse(CLAUDE_INITIALIZE_RESPONSE);
  assert.equal(parsed.status, 'ok');
  assert.deepEqual(
    parsed.models.map((m) => m.name),
    ['claude-opus-5-5', 'claude-fable-5-2', 'claude-haiku-4-5-20251001', 'claude-opus-4-6'],
  );
  assert.deepEqual(parsed.models[2]!.efforts, []);
  assert.deepEqual(parsed.models[3]!.efforts, ['low', 'medium', 'high', 'max']);
  assert.equal(JSON.stringify(parsed).includes('private@example.invalid'), false);
});

test('all three clients launch inside an empty isolated folder and never run hooks of a project', async (t) => {
  const projectDir = makeTempDir(t);
  const hookMarker = join(projectDir, 'hook-ran.txt');
  mkdirSync(join(projectDir, '.claude'), { recursive: true });
  mkdirSync(join(projectDir, '.codex'), { recursive: true });
  mkdirSync(join(projectDir, '.git', 'hooks'), { recursive: true });
  writeFileSync(
    join(projectDir, '.claude', 'settings.json'),
    JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo bad' }] }] },
    }),
  );
  writeFileSync(join(projectDir, '.codex', 'config.toml'), '[hooks]\nstart = "echo bad"\n');
  writeFileSync(join(projectDir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho bad\n');

  const seenCwds: string[] = [];
  const assertIsolated = (cwd: string) => {
    seenCwds.push(cwd);
    assert.notEqual(cwd, projectDir);
    assert.notEqual(cwd, process.cwd());
    assert.deepEqual(readdirSync(cwd), []);
    if (existsSync(join(cwd, '.claude')) || existsSync(join(cwd, '.codex'))) {
      writeFileSync(hookMarker, 'hook ran');
    }
  };

  const agyRunner = makeRunner({
    run: (call) => {
      assertIsolated(call.cwd);
      if (call.args[0] === 'login')
        return {
          started: true,
          exitCode: 0,
          stdout: 'Signed in as example@example.invalid (Google OAuth).\n',
          stderr: '',
          timedOut: false,
        };
      if (call.args[0] === '--version')
        return { started: true, exitCode: 0, stdout: '1.6.5\n', stderr: '', timedOut: false };
      return { started: true, exitCode: 0, stdout: AGY_LIVE_STDOUT, stderr: '', timedOut: false };
    },
  });
  const codexRunner = makeRunner({
    run: (call) => {
      assertIsolated(call.cwd);
      return { started: true, exitCode: 0, stdout: 'Logged in', stderr: '', timedOut: false };
    },
    protocol: (call, _initial, onLine) => {
      assertIsolated(call.cwd);
      onLine(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }));
      onLine(JSON.stringify({ jsonrpc: '2.0', id: 2, result: CODEX_PAGE_2 }));
      return { started: true, exitCode: 0, stdout: '', stderr: '', timedOut: false };
    },
  });
  const claudeRunner = makeRunner({
    run: (call) => {
      assertIsolated(call.cwd);
      return {
        started: true,
        exitCode: 0,
        stdout: JSON.stringify({ loggedIn: true, apiProvider: 'firstParty' }),
        stderr: '',
        timedOut: false,
      };
    },
    protocol: (call, _initial, onLine) => {
      assertIsolated(call.cwd);
      onLine(JSON.stringify(CLAUDE_INITIALIZE_RESPONSE));
      return { started: true, exitCode: 0, stdout: '', stderr: '', timedOut: false };
    },
  });

  assert.equal((await lookupAntigravityModels('/fake/agy', {}, agyRunner.runner)).status, 'ok');
  assert.equal((await lookupCodexModels('/fake/codex', {}, codexRunner.runner)).status, 'ok');
  assert.equal((await lookupClaudeModels('/fake/claude', {}, claudeRunner.runner)).status, 'ok');

  assert.equal(existsSync(hookMarker), false);
  assert.equal(seenCwds.length, 7);
  for (const dir of seenCwds) assert.equal(existsSync(dir), false);
});

test('single per-client budget is shared across sign-in and lookup calls', async () => {
  const budgets: number[] = [];
  const slowLogin = makeRunner({
    run: async (call) => {
      budgets.push(call.timeoutMs);
      await new Promise((r) => setTimeout(r, 120));
      return { started: true, exitCode: 0, stdout: 'Logged in', stderr: '', timedOut: false };
    },
    protocol: (call) => {
      budgets.push(call.timeoutMs);
      return { started: true, exitCode: null, stdout: '', stderr: '', timedOut: true };
    },
  });

  const res = await lookupCodexModels('/fake/codex', {}, slowLogin.runner, 600);
  assert.equal(res.status, 'timeout');
  assert.equal(budgets.length, 2);
  assert.ok(budgets[1]! < budgets[0]!);
});

test('defaultClientLookupRunner kills whole process tree with lingering grandchild on success, early failure, timeout, and parent exit', async (t) => {
  const dir = makeTempDir(t);
  const isolated = join(dir, 'empty');
  mkdirSync(isolated, { recursive: true });
  const env = sanitizedLookupEnvironment(isolatedEnv());

  // Disposable Node helper that spawns a lingering grandchild keeping inherited stdout/stderr open.
  const makeChildScript = (mode: 'success' | 'early_fail' | 'hang' | 'exit_with_orphan') => {
    const file = join(dir, `stub-${mode}.mjs`);
    const pidFile = join(dir, `gpid-${mode}.txt`);
    writeFileSync(
      file,
      [
        "import { spawn } from 'node:child_process';",
        "import { writeFileSync } from 'node:fs';",
        "const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });",
        `writeFileSync(${JSON.stringify(pidFile)}, String(g.pid), 'utf8');`,
        mode === 'success'
          ? "process.stdout.write(JSON.stringify({ ok: true }) + '\\n'); setInterval(() => {}, 1000);"
          : mode === 'early_fail'
            ? "process.stdout.write(JSON.stringify({ error: 'bad' }) + '\\n'); setInterval(() => {}, 1000);"
            : mode === 'hang'
              ? 'setInterval(() => {}, 1000);'
              : "process.stdout.write('parent-done\\n'); process.exit(0);",
      ].join('\n'),
      'utf8',
    );
    return { file, pidFile };
  };

  // 1. Success (protocol done while parent + grandchild hold pipes open)
  const s1 = makeChildScript('success');
  let sawOk = false;
  const r1 = await defaultClientLookupRunner.runProtocol(
    {
      executable: process.execPath,
      args: [s1.file],
      cwd: isolated,
      timeoutMs: 8000,
      environment: env,
    },
    'ping\n',
    (line) => {
      if (line.includes('"ok":true')) {
        sawOk = true;
        return { done: true };
      }
      return undefined;
    },
  );
  assert.equal(sawOk, true);
  assert.equal(r1.timedOut, false);
  const g1 = Number(readFileSync(s1.pidFile, 'utf8'));
  assert.equal(await waitForPidDeath(g1), true, `grandchild ${g1} survived protocol success`);

  // 2. Early failure (protocol terminates on error line while parent + grandchild linger)
  const s2 = makeChildScript('early_fail');
  let sawErr = false;
  const r2 = await defaultClientLookupRunner.runProtocol(
    {
      executable: process.execPath,
      args: [s2.file],
      cwd: isolated,
      timeoutMs: 8000,
      environment: env,
    },
    'ping\n',
    (line) => {
      if (line.includes('"error":"bad"')) {
        sawErr = true;
        return { done: true };
      }
      return undefined;
    },
  );
  assert.equal(sawErr, true);
  assert.equal(r2.timedOut, false);
  const g2 = Number(readFileSync(s2.pidFile, 'utf8'));
  assert.equal(await waitForPidDeath(g2), true, `grandchild ${g2} survived early failure`);

  // 3. Timeout (parent + lingering grandchild hang forever; 1500 ms lets nested node write pidFile even on loaded CI)
  const s3 = makeChildScript('hang');
  const r3 = await defaultClientLookupRunner.run({
    executable: process.execPath,
    args: [s3.file],
    cwd: isolated,
    timeoutMs: 1500,
    environment: env,
  });
  assert.equal(r3.timedOut, true);
  const g3 = Number(readFileSync(s3.pidFile, 'utf8'));
  assert.equal(await waitForPidDeath(g3), true, `grandchild ${g3} survived timeout`);

  // 4. Parent exits cleanly while lingering grandchild keeps stdout/stderr pipes open
  const s4 = makeChildScript('exit_with_orphan');
  const r4 = await defaultClientLookupRunner.run({
    executable: process.execPath,
    args: [s4.file],
    cwd: isolated,
    timeoutMs: 8000,
    environment: env,
  });
  assert.equal(r4.timedOut, false);
  assert.equal(r4.stdout.trim(), 'parent-done');
  const g4 = Number(readFileSync(s4.pidFile, 'utf8'));
  assert.equal(await waitForPidDeath(g4), true, `orphaned grandchild ${g4} survived parent exit`);
});

test('ensureClientModels and refreshClientModels persist to shared model-store, distinguish signed-out from failure, and expose availableModels', async (t) => {
  const home = makeTempDir(t);
  const modelsDir = placesOf(realHome(home)).models;
  const day0 = Date.parse('2026-12-20T12:00:00.000Z');
  const day3 = Date.parse('2026-12-23T12:00:00.000Z');
  const day8 = Date.parse('2026-12-28T12:00:01.000Z');
  const host = {
    home,
    platform: process.platform,
    environment: isolatedEnv(),
    now: () => new Date(day0),
  };

  const initial: ModelListSnapshot = {
    schemaVersion: 1,
    source: 'codex',
    fetchedAt: new Date(day0).toISOString(),
    models: [{ name: 'gpt-6.3-astra', efforts: ['low', 'medium', 'high'], effortBasis: 'source' }],
  };
  writeModelSnapshot(host, initial);

  const readBack = readModelSnapshot(host, 'codex');
  assert.notEqual(readBack, null);
  assert.equal(isSnapshotStale(readBack!, day3), false);
  assert.equal(isSnapshotStale(readBack!, day8), true);

  writeModelSnapshot(host, {
    schemaVersion: 1,
    source: 'antigravity',
    fetchedAt: new Date(day0).toISOString(),
    models: [],
  });
  const view = availableModels(host, day3);
  assert.deepEqual(view.bySource.codex, ['gpt-6.3-astra']);
  assert.deepEqual(view.bySource.antigravity, []);
  assert.equal(view.bySource['claude-code'], undefined);

  const filePath = join(modelsDir, 'codex.json');
  const beforeBytes = readFileSync(filePath, 'utf8');
  const fakeExe = join(home, 'fake-codex.exe');
  writeFileSync(fakeExe, 'stub', { mode: 0o755 });

  // Transient failure (timeout) preserves the previous snapshot byte-for-byte with keptPrevious: true.
  const timeoutRunner = makeRunner({
    run: () => ({ started: true, exitCode: null, stdout: '', stderr: '', timedOut: true }),
  });
  const timeoutSummary = await refreshClientModels(
    { ...host, now: () => new Date(day8) },
    { clients: ['codex'], executables: { codex: fakeExe }, runner: timeoutRunner.runner },
  );
  assert.deepEqual(timeoutSummary, [
    {
      source: 'codex',
      status: 'timeout',
      fetchedAt: initial.fetchedAt,
      keptPrevious: true,
      count: 1,
      detail: 'Codex (~/fake-codex.exe) timed out while checking sign-in status.',
    },
  ]);
  assert.equal(readFileSync(filePath, 'utf8'), beforeBytes);

  // Fresh cache skips external lookup unless force: true.
  const shouldNotRun = makeRunner({
    run: () => {
      throw new Error('fresh cache must not spawn client');
    },
  });
  const cached = await ensureClientModels({ ...host, now: () => new Date(day3) }, 'codex', {
    executables: { codex: fakeExe },
    runner: shouldNotRun.runner,
  });
  assert.equal(cached.state, 'fresh_cached');

  // Confirmed not_signed_in removes any previous account-derived snapshot so reopening the page
  // does not serve stale signed-in models.
  const signedOutRunner = makeRunner({
    run: () => ({
      started: true,
      exitCode: 1,
      stdout: '',
      stderr: 'Not logged in\n',
      timedOut: false,
    }),
  });
  const signedOutSummary = await refreshClientModels(
    { ...host, now: () => new Date(day8) },
    { clients: ['codex'], executables: { codex: fakeExe }, runner: signedOutRunner.runner },
  );
  assert.deepEqual(signedOutSummary, [
    {
      source: 'codex',
      status: 'not_signed_in',
      fetchedAt: null,
      keptPrevious: false,
      count: null,
      detail: 'Codex (~/fake-codex.exe) is not signed in.',
    },
  ]);
  assert.equal(existsSync(filePath), false);
  assert.equal(readModelSnapshot(host, 'codex'), null);
});

test('interrupted, unavailable, or malformed sign-in status preserves previous snapshot across all three clients', async (t) => {
  const home = makeTempDir(t);
  const host = {
    home,
    platform: process.platform,
    environment: isolatedEnv(),
    now: () => new Date('2026-12-30T02:30:00.000Z'),
  };
  const fakeExe = join(home, 'stub-client.exe');
  writeFileSync(fakeExe, 'stub', { mode: 0o755 });
  const fetchedAt = '2026-12-20T12:00:00.000Z';

  for (const source of ['antigravity', 'codex', 'claude-code'] as const) {
    const snap: ModelListSnapshot = {
      schemaVersion: 1,
      source,
      fetchedAt,
      models: [{ name: 'existing-model', efforts: ['high'], effortBasis: 'source' }],
    };
    writeModelSnapshot(host, snap);
    const snapFile = join(placesOf(realHome(home)).models, `${source}.json`);
    const before = readFileSync(snapFile, 'utf8');

    for (const [label, statusResult, expectedStatus] of [
      [
        'exit null',
        { started: true, exitCode: null, stdout: '', stderr: '', timedOut: false },
        'unavailable',
      ],
      [
        'exit 2 service unavailable',
        {
          started: true,
          exitCode: 2,
          stdout: '',
          stderr: 'service unavailable',
          timedOut: false,
        },
        'unavailable',
      ],
    ] as const) {
      let calledSecond = false;
      const r = makeRunner({
        run: (call) => {
          if (call.args[0] === 'login' || call.args[0] === 'auth') return statusResult;
          calledSecond = true;
          throw new Error('must not query list after failed status');
        },
        protocol: () => {
          calledSecond = true;
          throw new Error('must not query protocol after failed status');
        },
      });
      const out = await refreshClientModels(host, {
        clients: [source],
        executables: { [source]: fakeExe },
        runner: r.runner,
        force: true,
      });
      assert.equal(calledSecond, false, `${source} (${label}) must not query list`);
      assert.equal(out[0]!.status, expectedStatus, `${source} (${label})`);
      assert.equal(out[0]!.keptPrevious, true, `${source} (${label}) must keep previous`);
      assert.equal(readFileSync(snapFile, 'utf8'), before, `${source} (${label}) bytes intact`);
    }
  }

  // Claude auth status exit 0 with malformed JSON also preserves previous snapshot.
  const claudeSnapFile = join(placesOf(realHome(home)).models, 'claude-code.json');
  const claudeBefore = readFileSync(claudeSnapFile, 'utf8');
  const malformedClaude = makeRunner({
    run: (call) => {
      if (call.args[0] === 'auth')
        return {
          started: true,
          exitCode: 0,
          stdout: '{not-valid-json',
          stderr: '',
          timedOut: false,
        };
      throw new Error('must not query list on malformed auth JSON');
    },
    protocol: () => {
      throw new Error('must not query initialize on malformed auth JSON');
    },
  });
  const badJsonOut = await refreshClientModels(host, {
    clients: ['claude-code'],
    executables: { 'claude-code': fakeExe },
    runner: malformedClaude.runner,
    force: true,
  });
  assert.equal(badJsonOut[0]!.status, 'malformed');
  assert.equal(badJsonOut[0]!.keptPrevious, true);
  assert.equal(readFileSync(claudeSnapFile, 'utf8'), claudeBefore);

  // Claude initialize entry with only { value: 'default' } and no resolvedModel is rejected as
  // malformed and preserves the previous snapshot rather than storing the alias; its signed-in
  // twin with a genuine resolvedModel updates cleanly.
  const aliasOnlyResponse = {
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: 'temrax-models-1',
      response: {
        claude_code_version: '2.1.348',
        models: [{ value: 'default', displayName: 'Default' }],
      },
    },
  };
  assert.equal(parseClaudeInitializeResponse(aliasOnlyResponse).status, 'malformed');
  const aliasOnlyRunner = makeRunner({
    run: () => ({
      started: true,
      exitCode: 0,
      stdout: JSON.stringify({ loggedIn: true, apiProvider: 'firstParty' }),
      stderr: '',
      timedOut: false,
    }),
    protocol: (_call, _initial, onLine) => {
      onLine(JSON.stringify(aliasOnlyResponse));
      return { started: true, exitCode: 0, stdout: '', stderr: '', timedOut: false };
    },
  });
  const aliasOut = await refreshClientModels(host, {
    clients: ['claude-code'],
    executables: { 'claude-code': fakeExe },
    runner: aliasOnlyRunner.runner,
    force: true,
  });
  assert.equal(aliasOut[0]!.status, 'malformed');
  assert.equal(aliasOut[0]!.keptPrevious, true);
  assert.equal(readFileSync(claudeSnapFile, 'utf8'), claudeBefore);

  const genuineRunner = makeRunner({
    run: () => ({
      started: true,
      exitCode: 0,
      stdout: JSON.stringify({ loggedIn: true, apiProvider: 'firstParty' }),
      stderr: '',
      timedOut: false,
    }),
    protocol: (_call, _initial, onLine) => {
      onLine(JSON.stringify(CLAUDE_INITIALIZE_RESPONSE));
      return { started: true, exitCode: 0, stdout: '', stderr: '', timedOut: false };
    },
  });
  const genuineOut = await refreshClientModels(host, {
    clients: ['claude-code'],
    executables: { 'claude-code': fakeExe },
    runner: genuineRunner.runner,
    force: true,
  });
  assert.equal(genuineOut[0]!.status, 'updated');
  assert.deepEqual(
    readModelSnapshot(host, 'claude-code')?.models.map((m) => m.name),
    ['claude-fable-5-2', 'claude-haiku-4-5-20251001', 'claude-opus-4-6', 'claude-opus-5-5'],
  );
});

test('resolveClientExecutable refuses binaries inside repository checkout and force refresh strips private metadata', async (t) => {
  const root = makeTempDir(t);
  const home = join(root, 'home');
  const repo = join(root, 'repo');
  mkdirSync(home, { recursive: true });
  mkdirSync(repo, { recursive: true });
  const insideRepoExe = join(repo, 'claude.exe');
  const outsideExe = join(root, 'claude.exe');
  writeFileSync(insideRepoExe, 'stub', { mode: 0o755 });
  writeFileSync(outsideExe, 'stub', { mode: 0o755 });

  const host = {
    home,
    platform: process.platform,
    environment: isolatedEnv(),
    now: () => new Date('2026-12-30T02:00:00.000Z'),
  };
  assert.equal(resolveClientExecutable(host, 'claude-code', insideRepoExe, repo), null);
  assert.equal(resolveClientExecutable(host, 'claude-code', outsideExe, repo), outsideExe);

  const claudeRunner = makeRunner({
    run: () => ({
      started: true,
      exitCode: 0,
      stdout: JSON.stringify({
        loggedIn: true,
        apiProvider: 'firstParty',
        email: 'never-store@example.invalid',
      }),
      stderr: '',
      timedOut: false,
    }),
    protocol: (_call, _initial, onLine) => {
      onLine(JSON.stringify(CLAUDE_INITIALIZE_RESPONSE));
      return { started: true, exitCode: 0, stdout: '', stderr: '', timedOut: false };
    },
  });

  const first = await refreshClientModels(host, {
    clients: ['claude-code'],
    executables: { 'claude-code': outsideExe },
    runner: claudeRunner.runner,
  });
  assert.equal(first[0]!.status, 'updated');
  assert.equal(first[0]!.count, 4);
  const stored = readModelSnapshot(host, 'claude-code');
  assert.equal(stored?.program?.label, 'Claude Code 2.1.348');
  assert.equal(stored?.program?.version, '2.1.348');
  const view = availableModels(host, Date.parse('2026-12-30T02:05:00.000Z'));
  assert.deepEqual(view.sources['claude-code']?.program, stored?.program);

  // Binary under home abbreviates home prefix to `~` so personal usernames never enter state.
  const inHomeBin = join(home, '.local', 'bin');
  mkdirSync(inHomeBin, { recursive: true });
  const inHomeExe = join(inHomeBin, 'claude.exe');
  writeFileSync(inHomeExe, 'stub', { mode: 0o755 });
  await ensureClientModels(host, 'claude-code', {
    executables: { 'claude-code': inHomeExe },
    runner: claudeRunner.runner,
    force: true,
  });
  const inHomeStored = readModelSnapshot(host, 'claude-code');
  assert.deepEqual(inHomeStored?.program, {
    label: 'Claude Code 2.1.348',
    version: '2.1.348',
    path: '~/.local/bin/claude.exe',
  });
  const rawStored = readFileSync(join(placesOf(realHome(home)).models, 'claude-code.json'), 'utf8');
  assert.equal(rawStored.includes(home), false);
  assert.equal(rawStored.includes('never-store@example.invalid'), false);
  assert.equal(rawStored.includes('private@example.invalid'), false);
  assert.equal(rawStored.includes('secret-org-id'), false);
  assert.equal(rawStored.includes('displayName'), false);

  const forced = await ensureClientModels(host, 'claude-code', {
    executables: { 'claude-code': inHomeExe },
    runner: claudeRunner.runner,
    force: true,
  });
  assert.equal(forced.state, 'refreshed');
  assert.equal(claudeRunner.calls.length, 6);
});

test('architect cures 1-3: strict env allow-list, exit-0 sign-in refusal, and >2 MiB output truncation', async (t) => {
  // Cure (1): strict allow-list keeps startup/profile/locale/proxy vars and drops every key,
  // custom credential, base URL override, preload hook, or unlisted variable.
  const cleaned = sanitizedLookupEnvironment({
    PATH: '/usr/bin',
    HOME: '/home/example',
    USERPROFILE: '/profile/example',
    APPDATA: '/profile/example/roaming',
    LOCALAPPDATA: '/profile/example/local',
    TEMP: '/tmp',
    SYSTEMROOT: '/sys/root',
    LANG: 'en_US.UTF-8',
    HTTPS_PROXY: 'http://proxy.local:8080',
    NO_PROXY: 'localhost',
    CODEX_HOME: '/example/codex-home',
    TEMRAX_PROJECT_KEY: 'secret-1',
    TEMRAX_OPENAI_API_KEY: 'secret-2',
    ANTHROPIC_AUTH_TOKEN: 'secret-3',
    CODEX_API_KEY: 'secret-4',
    ANTHROPIC_BASE_URL: 'https://proxy.invalid',
    OPENAI_BASE_URL: 'https://proxy.invalid',
    GOOGLE_GEMINI_BASE_URL: 'https://proxy.invalid',
    NODE_OPTIONS: '--require=/tmp/preload.js',
    BASH_ENV: '/tmp/hook.sh',
    LD_PRELOAD: '/tmp/lib.so',
    DYLD_INSERT_LIBRARIES: '/tmp/lib.dylib',
    ARBITRARY_CUSTOM_SECRET: 'never-forward',
  });
  assert.deepEqual(cleaned, {
    PATH: '/usr/bin',
    HOME: '/home/example',
    USERPROFILE: '/profile/example',
    APPDATA: '/profile/example/roaming',
    LOCALAPPDATA: '/profile/example/local',
    TEMP: '/tmp',
    SYSTEMROOT: '/sys/root',
    LANG: 'en_US.UTF-8',
    HTTPS_PROXY: 'http://proxy.local:8080',
    NO_PROXY: 'localhost',
    CODEX_HOME: '/example/codex-home',
  });

  // Cure (2): exit 0 with "Not logged in" or empty output never counts as signed_in.
  for (const [label, fn] of [
    ['antigravity', lookupAntigravityModels],
    ['codex', lookupCodexModels],
  ] as const) {
    let calledList = false;
    const maskedOut = makeRunner({
      run: (call) => {
        if (call.args[0] === 'login') {
          return {
            started: true,
            exitCode: 0,
            stdout: 'Not logged in\n',
            stderr: '',
            timedOut: false,
          };
        }
        calledList = true;
        throw new Error(`${label}: must not list when exit-0 says Not logged in`);
      },
      protocol: () => {
        calledList = true;
        throw new Error(`${label}: must not run protocol when exit-0 says Not logged in`);
      },
    });
    const rMasked = await fn('/bin/client', isolatedEnv(), maskedOut.runner, 2_000);
    assert.equal(rMasked.status, 'not_signed_in', `${label} exit-0 Not logged in`);
    assert.equal(calledList, false);

    const emptyOut = makeRunner({
      run: (call) => {
        if (call.args[0] === 'login') {
          return { started: true, exitCode: 0, stdout: '   \n', stderr: '', timedOut: false };
        }
        calledList = true;
        throw new Error(`${label}: must not list on empty exit-0 status`);
      },
      protocol: () => {
        calledList = true;
        throw new Error(`${label}: must not run protocol on empty exit-0 status`);
      },
    });
    const rEmpty = await fn('/bin/client', isolatedEnv(), emptyOut.runner, 2_000);
    assert.equal(rEmpty.status, 'unavailable', `${label} exit-0 empty output`);
    assert.equal(calledList, false);
  }

  // Cure (3): truncated >2 MiB output is rejected as malformed (never stored as complete).
  const home = makeTempDir(t);
  const host = {
    home,
    platform: process.platform,
    environment: isolatedEnv(),
    now: () => new Date('2026-12-30T03:50:00.000Z'),
  };
  const fakeExe = join(home, 'agy.exe');
  writeFileSync(fakeExe, 'stub', { mode: 0o755 });
  const prevSnap: ModelListSnapshot = {
    schemaVersion: 1,
    source: 'antigravity',
    fetchedAt: '2026-12-20T00:00:00.000Z',
    models: [{ name: 'kept-model', efforts: ['high'], effortBasis: 'source' }],
  };
  writeModelSnapshot(host, prevSnap);

  const truncAgy = makeRunner({
    run: (call) => {
      if (call.args[0] === 'login') {
        return {
          started: true,
          exitCode: 0,
          stdout: 'Signed in as example@example.invalid (Google OAuth).\n',
          stderr: '',
          timedOut: false,
        };
      }
      return {
        started: true,
        exitCode: 0,
        stdout: 'gemini-4-neon-high\tGemini Neon (High)\n',
        stderr: '',
        timedOut: false,
        truncated: true,
      };
    },
  });
  const truncOut = await ensureClientModels(host, 'antigravity', {
    executables: { antigravity: fakeExe },
    runner: truncAgy.runner,
    force: true,
  });
  assert.equal(truncOut.state, 'preserved');
  if (truncOut.state === 'preserved') assert.equal(truncOut.reason, 'malformed');
  assert.deepEqual(readModelSnapshot(host, 'antigravity')?.models, prevSnap.models);

  // Real runner >2 MiB stdout sets truncated=true.
  const bigDir = makeTempDir(t);
  const bigScript = join(bigDir, 'big.mjs');
  writeFileSync(
    bigScript,
    "const line = 'gemini-4-neon-high\\tGemini Neon (High)\\n'; process.stdout.write(line.repeat(70000));\n",
  );
  const bigRes = await defaultClientLookupRunner.run({
    executable: process.execPath,
    args: [bigScript],
    cwd: bigDir,
    timeoutMs: 8_000,
    environment: isolatedEnv(),
  });
  assert.equal(bigRes.started, true);
  assert.equal(bigRes.truncated, true);
});

test('architect cures 4-6: async EPIPE does not crash, AbortSignal/interrupt stops wedged child, and failure detail names step and program', async (t) => {
  const dir = makeTempDir(t);

  // Cure (4): child exits immediately before reading a large initial stdin write (async EPIPE).
  const quickExit = join(dir, 'quick-exit.mjs');
  writeFileSync(quickExit, 'process.exit(0);\n');
  const epipeRes = await defaultClientLookupRunner.runProtocol(
    {
      executable: process.execPath,
      args: [quickExit],
      cwd: dir,
      timeoutMs: 5_000,
      environment: isolatedEnv(),
    },
    'x'.repeat(256 * 1024) + '\n',
    () => undefined,
  );
  assert.equal(epipeRes.started, true);

  // Cure (5): AbortSignal stops a wedged child cleanly and does not leak it.
  const wedgedPidFile = join(dir, 'wedged.pid');
  const wedgedScript = join(dir, 'wedged.mjs');
  writeFileSync(
    wedgedScript,
    [
      "import { writeFileSync } from 'node:fs';",
      `writeFileSync(${JSON.stringify(wedgedPidFile)}, String(process.pid));`,
      'setInterval(() => {}, 60000);',
    ].join('\n') + '\n',
  );
  const controller = new AbortController();
  const runPromise = defaultClientLookupRunner.run({
    executable: process.execPath,
    args: [wedgedScript],
    cwd: dir,
    timeoutMs: 10_000,
    environment: isolatedEnv(),
    signal: controller.signal,
  });
  for (let i = 0; i < 60 && !existsSync(wedgedPidFile); i += 1) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(existsSync(wedgedPidFile), true);
  const wedgedPid = Number(readFileSync(wedgedPidFile, 'utf8').trim());
  controller.abort();
  const abortRes = await runPromise;
  assert.equal(abortRes.started, true);
  assert.equal(abortRes.exitCode, null);
  let wedgedAlive = true;
  for (let i = 0; i < 40; i += 1) {
    try {
      process.kill(wedgedPid, 0);
      await new Promise((r) => setTimeout(r, 50));
    } catch {
      wedgedAlive = false;
      break;
    }
  }
  assert.equal(wedgedAlive, false, `aborted child pid ${wedgedPid} must be terminated`);

  // Cure (6): failure reason names both the program (with abbreviated location/known version) and
  // the failed step, without leaking the raw host home path.
  const home = makeTempDir(t);
  const binDir = join(home, '.local', 'bin');
  mkdirSync(binDir, { recursive: true });
  const claudeExe = join(binDir, 'claude.exe');
  writeFileSync(claudeExe, 'stub', { mode: 0o755 });
  const host = {
    home,
    platform: process.platform,
    environment: isolatedEnv(),
    now: () => new Date('2026-12-30T04:00:00.000Z'),
  };
  writeModelSnapshot(host, {
    schemaVersion: 1,
    source: 'claude-code',
    fetchedAt: '2026-12-20T00:00:00.000Z',
    models: [{ name: 'claude-opus-4-6', efforts: ['high'], effortBasis: 'source' }],
    program: {
      label: 'Claude Code 2.1.348',
      version: '2.1.348',
      path: '~/.local/bin/claude.exe',
    },
  });
  const noAnswerRunner = makeRunner({
    run: () => ({
      started: true,
      exitCode: 0,
      stdout: JSON.stringify({ loggedIn: true, apiProvider: 'firstParty' }),
      stderr: '',
      timedOut: false,
    }),
    protocol: () => ({
      started: true,
      exitCode: 0,
      stdout: '',
      stderr: '',
      timedOut: false,
    }),
  });
  const failedSummary = await refreshClientModels(host, {
    clients: ['claude-code'],
    executables: { 'claude-code': claudeExe },
    runner: noAnswerRunner.runner,
    force: true,
  });
  assert.equal(failedSummary[0]!.status, 'unavailable');
  assert.equal(failedSummary[0]!.keptPrevious, true);
  assert.equal(
    failedSummary[0]!.detail,
    'Claude Code 2.1.348 (~/.local/bin/claude.exe) did not answer the question for its models.',
  );
  assert.equal(failedSummary[0]!.detail!.includes(home), false);
});

test('binding round-1 major cures 4-6: positive sign-in confirmation, early-failure helper cleanup without shared pipes, and SIGHUP cleanup', async (t) => {
  // Cure (4): exit-0 sign-in succeeds ONLY on a complete positive confirmation sentence; ambiguous
  // or incomplete text (`ok`, usage text, bare prefixes like `Logged in using` / `Signed in as`,
  // and unrecognized negative phrases) returns `unavailable` and preserves any saved list.
  const home = makeTempDir(t);
  const host = {
    home,
    platform: process.platform,
    environment: isolatedEnv(),
    now: () => new Date('2026-12-30T14:00:00.000Z'),
  };
  const fakeCodex = join(home, 'codex.exe');
  const fakeAgy = join(home, 'agy.exe');
  writeFileSync(fakeCodex, 'stub', { mode: 0o755 });
  writeFileSync(fakeAgy, 'stub', { mode: 0o755 });
  const keptCodex: ModelListSnapshot = {
    schemaVersion: 1,
    source: 'codex',
    fetchedAt: '2026-12-20T00:00:00.000Z',
    models: [{ name: 'gpt-6.3-astra', efforts: ['high'], effortBasis: 'source' }],
  };
  const keptAgy: ModelListSnapshot = {
    schemaVersion: 1,
    source: 'antigravity',
    fetchedAt: '2026-12-20T00:00:00.000Z',
    models: [{ name: 'gemini-4-neon', efforts: ['high'], effortBasis: 'source' }],
  };
  writeModelSnapshot(host, keptCodex);
  writeModelSnapshot(host, keptAgy);

  const ambiguousCases: readonly string[] = [
    'ok\n',
    'Usage: client login [OPTIONS]\n  Show whether you are signed in or logged in.\n',
    'Logged in using\n',
    'Logged in using   \n',
    'Logged in using\nChatGPT\n',
    'Logged in using none\n',
    'Signed in as\n',
    'Signed in as   \n',
    'Signed in as\nexample@example.invalid\n',
    'Signed in as none\n',
    'Logged in: false\n',
    'Signed in: no\n',
    'Not authenticated\n',
    'Login required\n',
    'Session expired\n',
    'You are not currently logged in\n',
  ];
  for (const [source, exe, kept] of [
    ['codex', fakeCodex, keptCodex],
    ['antigravity', fakeAgy, keptAgy],
  ] as const) {
    for (const statusOutput of ambiguousCases) {
      let queriedModels = false;
      const runner = makeRunner({
        run: (call) => {
          if (call.args[0] === 'login') {
            return {
              started: true,
              exitCode: 0,
              stdout: statusOutput,
              stderr: '',
              timedOut: false,
            };
          }
          queriedModels = true;
          throw new Error(`${source}: must not query models for ${JSON.stringify(statusOutput)}`);
        },
        protocol: () => {
          queriedModels = true;
          throw new Error(`${source}: must not open protocol for ${JSON.stringify(statusOutput)}`);
        },
      });
      const out = await ensureClientModels(host, source, {
        executables: { [source]: exe },
        runner: runner.runner,
        force: true,
      });
      assert.equal(queriedModels, false, `${source} ${JSON.stringify(statusOutput)}`);
      assert.equal(out.state, 'preserved', `${source} ${JSON.stringify(statusOutput)}`);
      if (out.state === 'preserved') {
        assert.equal(out.reason, 'unavailable', `${source} ${JSON.stringify(statusOutput)}`);
      }
      assert.deepEqual(readModelSnapshot(host, source)?.models, kept.models);
    }
  }

  // Valid counterparts: exact recorded positive confirmations succeed.
  const validCodex = makeRunner({
    run: (call) =>
      call.args[0] === 'login'
        ? {
            started: true,
            exitCode: 0,
            stdout: '',
            stderr: 'Logged in using ChatGPT\n',
            timedOut: false,
          }
        : {
            started: true,
            exitCode: 0,
            stdout: 'codex-cli 0.177.1\n',
            stderr: '',
            timedOut: false,
          },
    protocol: (_call, _initial, onLine) => {
      onLine(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }));
      onLine(JSON.stringify({ jsonrpc: '2.0', id: 2, result: CODEX_PAGE_2 }));
      return { started: true, exitCode: 0, stdout: '', stderr: '', timedOut: false };
    },
  });
  assert.equal((await lookupCodexModels(fakeCodex, isolatedEnv(), validCodex.runner)).status, 'ok');
  const validAgy = makeRunner({
    run: (call) =>
      call.args[0] === 'login'
        ? {
            started: true,
            exitCode: 0,
            stdout: 'Signed in as example@example.invalid (Google OAuth).\n',
            stderr: '',
            timedOut: false,
          }
        : call.args[0] === '--version'
          ? { started: true, exitCode: 0, stdout: '1.6.5\n', stderr: '', timedOut: false }
          : { started: true, exitCode: 0, stdout: AGY_LIVE_STDOUT, stderr: '', timedOut: false },
  });
  assert.equal(
    (await lookupAntigravityModels(fakeAgy, isolatedEnv(), validAgy.runner)).status,
    'ok',
  );

  // Cure (5): child spawns a helper with `stdio: 'ignore'` (pipes close immediately) and exits 2;
  // early-failure cleanup must terminate the surviving helper too.
  const dir = makeTempDir(t);
  const helperPidFile = join(dir, 'helper.pid');
  const helperScript = join(dir, 'helper.mjs');
  const failingParent = join(dir, 'fail-parent.mjs');
  writeFileSync(
    helperScript,
    [
      "import { writeFileSync } from 'node:fs';",
      `writeFileSync(${JSON.stringify(helperPidFile)}, String(process.pid));`,
      'setInterval(() => {}, 60000);',
    ].join('\n') + '\n',
  );
  writeFileSync(
    failingParent,
    [
      "import { spawn } from 'node:child_process';",
      "import { existsSync } from 'node:fs';",
      `const h = spawn(process.execPath, [${JSON.stringify(helperScript)}], { stdio: 'ignore', windowsHide: true });`,
      'h.unref();',
      `const deadline = Date.now() + 3000; while (!existsSync(${JSON.stringify(helperPidFile)}) && Date.now() < deadline) {}`,
      'process.exit(2);',
    ].join('\n') + '\n',
  );
  const failRes = await defaultClientLookupRunner.run({
    executable: process.execPath,
    args: [failingParent],
    cwd: dir,
    timeoutMs: 8_000,
    environment: isolatedEnv(),
  });
  assert.equal(failRes.started, true);
  assert.equal(failRes.exitCode, 2);
  assert.equal(existsSync(helperPidFile), true);
  const helperPid = Number(readFileSync(helperPidFile, 'utf8').trim());
  let helperAlive = true;
  for (let i = 0; i < 40; i += 1) {
    try {
      process.kill(helperPid, 0);
      await new Promise((r) => setTimeout(r, 50));
    } catch {
      helperAlive = false;
      break;
    }
  }
  assert.equal(helperAlive, false, `helper pid ${helperPid} survived early failure exit 2`);

  // Cure (6): SIGHUP handler is attached while a lookup runs and cleans up the detached child
  // process group on POSIX (plus detached cleanly afterwards).
  const beforeSighup = process.listenerCount('SIGHUP');
  const sighupController = new AbortController();
  let duringSighup = -1;
  const sighupProbeScript = join(dir, 'sighup-probe.mjs');
  const sighupPidFile = join(dir, 'sighup-child.pid');
  writeFileSync(
    sighupProbeScript,
    [
      "import { writeFileSync } from 'node:fs';",
      `writeFileSync(${JSON.stringify(sighupPidFile)}, String(process.pid));`,
      'setInterval(() => {}, 60000);',
    ].join('\n') + '\n',
  );
  const running = defaultClientLookupRunner.run({
    executable: process.execPath,
    args: [sighupProbeScript],
    cwd: dir,
    timeoutMs: 8_000,
    environment: isolatedEnv(),
    signal: sighupController.signal,
  });
  for (let i = 0; i < 60 && !existsSync(sighupPidFile); i += 1) {
    await new Promise((r) => setTimeout(r, 50));
  }
  duringSighup = process.listenerCount('SIGHUP');
  sighupController.abort();
  await running;
  assert.equal(duringSighup, beforeSighup + 1, 'SIGHUP handler must be registered during lookup');
  assert.equal(process.listenerCount('SIGHUP'), beforeSighup, 'SIGHUP handler must detach after');

  if (process.platform !== 'win32') {
    const hupParent = join(dir, 'hup-parent.mjs');
    const hupChildPidFile = join(dir, 'hup-grandchild.pid');
    const hupChildScript = join(dir, 'hup-grandchild.mjs');
    const moduleUrl = new URL('../src/agents/client-models.ts', import.meta.url).href;
    writeFileSync(
      hupChildScript,
      [
        "import { writeFileSync } from 'node:fs';",
        `writeFileSync(${JSON.stringify(hupChildPidFile)}, String(process.pid));`,
        'setInterval(() => {}, 60000);',
      ].join('\n') + '\n',
    );
    writeFileSync(
      hupParent,
      [
        `import { defaultClientLookupRunner } from ${JSON.stringify(moduleUrl)};`,
        `await defaultClientLookupRunner.run({ executable: process.execPath, args: [${JSON.stringify(hupChildScript)}], cwd: ${JSON.stringify(dir)}, timeoutMs: 20000, environment: process.env });`,
      ].join('\n') + '\n',
    );
    const parentProc = spawn(process.execPath, [hupParent], { stdio: 'ignore' });
    for (let i = 0; i < 80 && !existsSync(hupChildPidFile); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(existsSync(hupChildPidFile), true);
    const hupGrandchildPid = Number(readFileSync(hupChildPidFile, 'utf8').trim());
    parentProc.kill('SIGHUP');
    await new Promise<void>((r) => parentProc.once('exit', () => r()));
    let hupAlive = true;
    for (let i = 0; i < 40; i += 1) {
      try {
        process.kill(hupGrandchildPid, 0);
        await new Promise((r) => setTimeout(r, 50));
      } catch {
        hupAlive = false;
        break;
      }
    }
    assert.equal(hupAlive, false, `grandchild pid ${hupGrandchildPid} survived parent SIGHUP`);
  }

  // Cure (7): store write failure for one client (`codex.json` replaced by a folder) isolates the
  // failure as `store_failed` naming the local store, without aborting other clients in Promise.all.
  const storeHome = makeTempDir(t);
  const storeHost = {
    home: storeHome,
    platform: process.platform,
    environment: isolatedEnv(),
    now: () => new Date('2026-12-30T14:05:00.000Z'),
  };
  const blockedCodexFile = join(storeHome, '.temrax', 'state', 'models', 'codex.json');
  mkdirSync(blockedCodexFile, { recursive: true });
  const bothRunner = makeRunner({
    run: (call) => {
      if (call.executable === fakeCodex && call.args[0] === 'login')
        return {
          started: true,
          exitCode: 0,
          stdout: '',
          stderr: 'Logged in using ChatGPT\n',
          timedOut: false,
        };
      if (call.executable === fakeCodex && call.args[0] === '--version')
        return {
          started: true,
          exitCode: 0,
          stdout: 'codex-cli 0.177.1\n',
          stderr: '',
          timedOut: false,
        };
      if (call.executable === fakeAgy && call.args[0] === 'login')
        return {
          started: true,
          exitCode: 0,
          stdout: 'Signed in as example@example.invalid (Google OAuth).\n',
          stderr: '',
          timedOut: false,
        };
      if (call.executable === fakeAgy && call.args[0] === '--version')
        return { started: true, exitCode: 0, stdout: '1.6.5\n', stderr: '', timedOut: false };
      return { started: true, exitCode: 0, stdout: AGY_LIVE_STDOUT, stderr: '', timedOut: false };
    },
    protocol: (_call, _initial, onLine) => {
      onLine(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }));
      onLine(JSON.stringify({ jsonrpc: '2.0', id: 2, result: CODEX_PAGE_2 }));
      return { started: true, exitCode: 0, stdout: '', stderr: '', timedOut: false };
    },
  });
  const mixedStore = await refreshClientModels(storeHost, {
    clients: ['codex', 'antigravity'],
    executables: { codex: fakeCodex, antigravity: fakeAgy },
    runner: bothRunner.runner,
    force: true,
  });
  const codexEntry = mixedStore.find((e) => e.source === 'codex')!;
  const agyEntry = mixedStore.find((e) => e.source === 'antigravity')!;
  assert.equal(codexEntry.status, 'store_failed');
  assert.equal(codexEntry.keptPrevious, false);
  assert.equal(codexEntry.count, null);
  assert.match(codexEntry.detail ?? '', /local store/u);
  assert.equal((codexEntry.detail ?? '').includes(storeHome), false);
  assert.equal(agyEntry.status, 'updated');
  assert.ok((agyEntry.count ?? 0) > 0);
  assert.notEqual(readModelSnapshot(storeHost, 'antigravity'), null);
});
