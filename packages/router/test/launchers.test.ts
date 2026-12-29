import '../../supervisor/test/support/helper-store.ts';
import { personalHost } from './support/personal-host.ts';
import { bound } from './support/view.ts';
import { routerJob } from './support/supervised-job.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  mkdtempSync,
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  existsSync,
  rmSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { sessionToolCalls } from '../src/launchers/evidence.ts';
import { temporaryFolder } from '../src/view/checkout.ts';
import {
  nativeLauncher,
  codexCliProvider,
  claudeCliProvider,
  dispatch,
  ProviderRegistry,
} from '../src/index.ts';
import {
  nativeExecution,
  SlotOccupied,
  wslExecution,
  UnconfirmedEnd,
} from '@temrax/supervisor/execution';
import { start as startWindows } from '@temrax/supervisor/windows';
import { start as startPosix } from '@temrax/supervisor/posix';
import {
  observe,
  fixture as windowsFixture,
} from '../../../scripts/windows-proof/process-table.ts';
import { witness, survives, holdsOutput } from '../../supervisor/test/posix-oracle.ts';
import {
  catalog,
  config,
  anthropicPrimary,
  WORKDIR,
  EXECUTABLE,
  launcher,
  ran,
} from './support/fixtures.ts';
import { temporary } from '../../supervisor/test/support/temporary.ts';

const environment = (): Record<string, string> =>
  process.platform === 'win32'
    ? { SystemRoot: process.env.SystemRoot!, PATH: process.env.PATH! }
    : { PATH: '/usr/bin:/bin' };
// The system tools by absolute path: a bare name finds Git's own `whoami` first on a Git Bash PATH.
const system = (tool: string) => join(process.env.SystemRoot!, 'System32', tool);
function scratch() {
  const folder = mkdtempSync(join(temporary(), 'temrax-launcher-'));
  if (process.platform === 'win32') {
    const sid = /"(S-1-[0-9-]+)"\s*$/i.exec(
      execFileSync(system('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }),
    )![1]!;
    execFileSync(
      system('icacls.exe'),
      [folder, '/inheritance:r', '/grant:r', '*' + sid + ':(OI)(CI)F'],
      {
        stdio: 'ignore',
      },
    );
  }
  const slot = join(folder, 'slot');
  mkdirSync(slot);
  return { folder, slot, binding: nativeLauncher({ slot, codexHome: join(folder, 'codex') }) };
}
async function until(check: () => boolean) {
  const end = Date.now() + 60_000;
  while (!check()) {
    if (Date.now() >= end) throw new Error('fixture-timeout');
    await delay(20);
  }
}
const command = (folder: string, args: string[]) => ({
  executable: process.execPath,
  cwd: folder,
  args,
  env: environment(),
  input: '',
  deadline: Date.now() + 120_000,
});
function files(folder: string): Buffer[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? files(join(folder, entry.name))
      : [readFileSync(join(folder, entry.name))],
  );
}
test('native supervisor passes input/environment, separates output and never persists key values', async () => {
  const env = scratch(),
    canary = 'invented-launcher-key-' + randomUUID();
  try {
    const result = await env.binding.launch({
      ...command(env.folder, [
        '-e',
        `process.stdin.on('data',b=>process.stdout.write(b)); const k=process.env.GITHUB_PAT; process.stderr.write(k.slice(0,9)); setTimeout(()=>process.stderr.write(k.slice(9)),10);`,
      ]),
      input: 'invented prompt',
      env: { ...environment(), GITHUB_PAT: canary },
      sensitiveValues: [canary],
    });
    assert.equal(result.stdout, 'invented prompt');
    assert.equal(result.stderr, '[redacted]');
    assert.equal(result.confirmedEnd, true);
    assert.ok(files(env.slot).every((bytes) => !bytes.includes(Buffer.from(canary))));
    const start = process.platform === 'win32' ? startWindows : startPosix;
    await assert.rejects(
      start(env.slot, {
        executable: process.execPath,
        cwd: env.folder,
        args: [],
        env: { FIXTURE_KEY: canary },
      }),
      /stream-required/,
    );
  } finally {
    rmSync(env.folder, { recursive: true, force: true });
  }
});

test('the tool calls of a session record: each call with its output, a command only in a form whose command line is exact', () => {
  const item = (payload: Record<string, unknown>) => ({ type: 'response_item', payload });
  const script = (cmd: string, more = '') =>
    `text(await tools.exec_command({cmd:${JSON.stringify(cmd)},"max_output_tokens":1000${more}}));\n`;
  const calls = sessionToolCalls(
    [
      { type: 'session_meta', payload: { id: 'any' } },
      item({
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'hi' }],
      }),
      // Code mode, as the client records it: one nested command, its result as JSON text.
      item({ type: 'custom_tool_call', name: 'exec', call_id: 'c1', input: script('cat a.txt') }),
      item({
        type: 'custom_tool_call_output',
        call_id: 'c1',
        output: [
          { type: 'input_text', text: 'Script completed' },
          { type: 'input_text', text: '{"exit_code":0,"output":"text a\\n"}' },
        ],
      }),
      // A refused read of a Windows path (the record holds it; the event stream leaves it out).
      item({
        type: 'custom_tool_call',
        name: 'exec',
        call_id: 'c2',
        input: script(String.raw`Get-Content 'C:\x\b\n2.txt'`),
      }),
      item({
        type: 'custom_tool_call_output',
        call_id: 'c2',
        output: [{ type: 'input_text', text: '{"exit_code":1,"output":"Access denied"}' }],
      }),
      // A direct command tool with a text result.
      item({
        type: 'function_call',
        name: 'exec_command',
        call_id: 'c3',
        arguments: '{"cmd":"ls"}',
      }),
      item({
        type: 'function_call_output',
        call_id: 'c3',
        output: 'Process exited with code 2\n',
      }),
      // A command without any output, and one result with two different exit codes: no exit code.
      item({
        type: 'function_call',
        name: 'exec_command',
        call_id: 'c4',
        arguments: '{"cmd":"x"}',
      }),
      item({ type: 'custom_tool_call', name: 'exec', call_id: 'c5', input: script('y') }),
      item({
        type: 'custom_tool_call_output',
        call_id: 'c5',
        output: '{"exit_code":0} {"exit_code":1}',
      }),
      // Scripts whose command line cannot be read off exactly: several commands, a list of paths,
      // another tool, an escaped or computed name; command arguments that are no JSON.
      item({
        type: 'custom_tool_call',
        name: 'exec',
        call_id: 'c6',
        input: `${script('cat a')}${script('cat b')}`,
      }),
      item({
        type: 'custom_tool_call',
        name: 'exec',
        call_id: 'c7',
        input:
          'const p = ["/x/b/n2.txt", "/x/c/n3.txt"]; text(await tools.exec_command({cmd:"cat " + p[0]}));',
      }),
      item({
        type: 'custom_tool_call',
        name: 'exec',
        call_id: 'c8',
        input: 'await tools.view_image({path:"/x"})',
      }),
      item({
        type: 'custom_tool_call',
        name: 'exec',
        call_id: 'c9',
        input: String.raw`text(await t\u006fols.exec_command({cmd:"ls"}));`,
      }),
      item({ type: 'function_call', name: 'exec_command', call_id: 'c10', arguments: 'cat x' }),
      // Another tool keeps its own name.
      item({ type: 'function_call', name: 'spawn_agent', call_id: 'c11', arguments: '{}' }),
      item({ type: 'web_search_call', action: { query: 'any' } }),
    ],
    'windows',
  );
  assert.deepEqual(
    calls.map(({ tool, input, exitCode }) => [tool, tool === 'command' ? input : '', exitCode]),
    [
      ['command', 'cat a.txt', 0],
      ['command', String.raw`Get-Content 'C:\x\b\n2.txt'`, 1],
      ['command', 'ls', 2],
      ['command', 'x', null],
      ['command', 'y', null],
      ['exec:unaudited', '', null],
      ['exec:unaudited', '', null],
      ['exec:unaudited', '', null],
      ['exec:unaudited', '', null],
      ['exec_command:unaudited', '', null],
      ['spawn_agent', '', null],
      ['web_search_call', '', null],
    ],
  );
  assert.equal(calls[0]!.output, 'Script completed\n{"exit_code":0,"output":"text a\\n"}');
  assert.equal(calls[3]!.output, '');
});

test('native model evidence follows the bound Codex home and refuses wrong identity or conflicting turns', async () => {
  const env = scratch(),
    thread = randomUUID(),
    sessions = join(env.folder, 'codex', 'sessions');
  mkdirSync(sessions, { recursive: true });
  const record = join(sessions, 'rollout-' + thread + '.jsonl');
  const rows = (id: string, models: string[]) =>
    [
      { type: 'session_meta', payload: { id } },
      ...models.map((model) => ({ type: 'turn_context', payload: { model, effort: 'high' } })),
    ]
      .map((row) => JSON.stringify(row))
      .join('\n');
  try {
    writeFileSync(record, rows(thread, ['example-model']));
    assert.deepEqual(await env.binding.modelEvidence(thread), {
      model: 'example-model',
      effort: 'high',
      toolCalls: [],
      commands: [],
      inputImages: 0,
    });
    writeFileSync(record, rows(randomUUID(), ['example-model']));
    assert.equal(await env.binding.modelEvidence(thread), null);
    writeFileSync(record, rows(thread, ['example-model', 'other-model']));
    assert.equal(await env.binding.modelEvidence(thread), null);
    assert.throws(
      () =>
        codexCliProvider({
          personalHost: personalHost(),
          executable: process.execPath,

          environment: {},
          launch: env.binding.launch,
          modelEvidence: async () => null,
        }),
      /binding/,
    );
  } finally {
    rmSync(env.folder, { recursive: true, force: true });
  }
});

test('writing admission refuses an unconfirmed adapter and admits its confirmed twin before calls', async () => {
  let calls = 0,
    saves = 0;
  const request = {
    operation: 'qa' as const,
    configuredRoute: 'subscription-only' as const,
    callerProvider: null,
    profiles: [anthropicPrimary],
    bound: bound('qa', 'fixture'),
    guard: {
      save() {
        saves++;
      },
      restore() {
        throw new Error('unexpected restore');
      },
    },
  };
  const adapter = (confirmedEnd: boolean) => ({
    id: 'fixture',
    provider: 'anthropic',
    billing: 'subscription' as const,
    operations: ['qa' as const],
    usageFormat: 'fixture',
    readsView: 'functions' as const,
    execution: {
      read: true,
      write: true,
      workLocation: { kind: 'native' as const, path: WORKDIR },
      providerSession: 'custom' as const,
      confirmedEnd,
    },
    async attempt() {
      calls++;
      return {
        outcome: 'completed' as const,
        evidencedModel: anthropicPrimary.model,
        usage: null,
        text: 'fixture',
        detail: null,
      };
    },
  });
  const context = (confirmed: boolean) => ({
    registry: new ProviderRegistry([adapter(confirmed)]),
    credentials: { read: () => undefined },
    config,
    catalog,
    personalHost: personalHost(),
  });
  await assert.rejects(dispatch(request, context(false)), /confirmed end/);
  assert.equal(calls, 0);
  assert.equal(saves, 0);
  assert.equal((await dispatch(request, context(true))).status, 'finished');
  assert.equal(calls, 1);
  assert.throws(
    () =>
      claudeCliProvider({
        billing: 'subscription',
        personalHost: personalHost(),
        executable: EXECUTABLE,

        environment: {},
        launch: async () => ran(''),

        maxBudgetUsd: 1,
      }),
    /supervisor launcher required/,
  );
  const unknown = {
    ...adapter(true),
    async attempt() {
      throw new UnconfirmedEnd();
    },
  };
  assert.equal(
    (await dispatch(request, { ...context(true), registry: new ProviderRegistry([unknown]) }))
      .cause,
    'end_unconfirmed',
  );
});

for (const scenario of ['grandchild', 'orphan'])
  test(
    'router native claim 9: ' + scenario + ' remains live until cancellation confirms the tree end',
    {
      skip:
        process.platform === 'darwin' &&
        'The witness reads /proc. scripts/macos-product measures this on macOS.',
    },
    async () => {
      const env = scratch(),
        abort = new AbortController(),
        run = randomUUID();
      const fixture = fileURLToPath(
        new URL('../../supervisor/test/fixtures/process-tree.mjs', import.meta.url),
      );
      const args =
        process.platform === 'win32'
          ? [windowsFixture, env.folder, run, 'root']
          : [fixture, env.folder, scenario];
      let finished = false;
      const pending = routerJob(env.binding, {
        ...command(env.folder, args),
        signal: abort.signal,
      }).finally(() => {
        finished = true;
      });
      try {
        if (process.platform === 'win32') {
          await until(() => observe(run).has('orphan') && observe(run).has('grandchild'));
          if (scenario === 'orphan') {
            writeFileSync(join(env.folder, 'orphanize'), '');
            await until(() => !observe(run).has('bridge'));
          }
          writeFileSync(join(env.folder, 'probe-writer'), '');
        } else {
          await until(() => existsSync(join(env.folder, 'leaf.json')));
          assert.equal(survives(witness(env.folder, 'leaf')), true);
          assert.equal(holdsOutput(witness(env.folder, 'leaf')), true);
        }
        assert.equal(finished, false);
        // Another launcher instance must hit persisted occupancy, not just an in-memory busy bit.
        await assert.rejects(
          nativeExecution(env.slot)({
            ...command(env.folder, ['-e', '']),
            deadline: Date.now() + 1500,
          }),
          (error) =>
            error instanceof SlotOccupied && error.active && error.occupation.generation === 1,
        );
        abort.abort();
        const result = await pending;
        assert.equal(result.confirmedEnd, true);
        assert.equal(result.aborted, true);
        if (process.platform === 'win32') assert.equal(observe(run).size, 0);
        else assert.equal(survives(witness(env.folder, 'leaf')), false);
        const next = await env.binding.launch(
          command(env.folder, ['-e', 'process.stdout.write("replacement")']),
        );
        // One host run once saw empty output here; name the end state if it ever recurs.
        const { code, stderr, confirmedEnd } = next;
        assert.equal(next.stdout, 'replacement', JSON.stringify({ code, stderr, confirmedEnd }));
      } finally {
        abort.abort();
        await pending.catch(() => {});
        rmSync(env.folder, { recursive: true, force: true });
      }
    },
  );

test('raw supervisor handles cannot bypass the provider launcher or evidence binding', () => {
  const raw = nativeExecution(WORKDIR);
  assert.throws(
    () =>
      codexCliProvider({
        personalHost: personalHost(),
        executable: EXECUTABLE,

        environment: {},
        launch: raw,

        modelEvidence: async () => ({ model: 'wrong-home', effort: null }),
      }),
    /launcher binding required/,
  );
  const wsl = wslExecution({
    executable: EXECUTABLE,
    distribution: 'fixture',
    node: '/fixture/node',
    bridge: '/fixture/bridge',
    slot: '/fixture/slot',
  });
  assert.throws(
    () =>
      claudeCliProvider({
        billing: 'subscription',
        personalHost: personalHost(),
        executable: EXECUTABLE,

        environment: {},
        launch: wsl,

        maxBudgetUsd: 1,
      }),
    /launcher binding required/,
  );
});

for (const unconfirmed of [true, false]) {
  test(
    'released checkout is ' +
      (unconfirmed ? 'retained without confirmed end' : 'removed after confirmed completion'),
    async () => {
      const env = scratch(),
        checkoutRoot = join(env.folder, 'checkouts');
      mkdirSync(checkoutRoot);
      let allow = false,
        calls = 0,
        checkout = '';
      const adapter = {
        id: 'fixture-checkout',
        provider: 'anthropic',
        billing: 'subscription' as const,
        operations: ['review' as const],
        usageFormat: 'fixture',
        readsView: 'checkout' as const,
        async attempt(request: import('../src/index.ts').AttemptRequest) {
          calls++;
          checkout = request.release.checkout!;
          assert.equal(existsSync(checkout), true);
          if (unconfirmed) throw new UnconfirmedEnd();
          return {
            outcome: 'completed' as const,
            evidencedModel: anthropicPrimary.model,
            usage: null,
            text: 'VERDICT: APPROVE',
            detail: null,
          };
        },
      };
      const registry = new ProviderRegistry([adapter]);
      const request = {
        operation: 'review' as const,
        configuredRoute: 'subscription-only' as const,
        callerProvider: null,
        profiles: [anthropicPrimary],
        bound: bound('review'),
      };
      const context = {
        registry,
        credentials: { read: () => undefined },
        config,
        catalog,
        cli: { checkoutRoot, probe: async () => allow },
        personalHost: personalHost(),
      };
      try {
        assert.equal((await dispatch(request, context)).cause, 'probe_failed');
        assert.equal(calls, 0);
        allow = true;
        const result = await dispatch(request, context);
        assert.equal(calls, 1);
        assert.equal(result.cause, unconfirmed ? 'end_unconfirmed' : null);
        assert.equal(existsSync(checkout), unconfirmed);
        assert.equal(existsSync(temporaryFolder(checkout)), unconfirmed);
      } finally {
        // This retained fixture has no live workload; restore its directory modes for cleanup.
        const writable = (path: string) => {
          if (lstatSync(path).isDirectory()) {
            chmodSync(path, 0o755);
            for (const name of readdirSync(path)) writable(join(path, name));
          } else chmodSync(path, 0o644);
        };
        writable(env.folder);
        rmSync(env.folder, { recursive: true, force: true });
      }
    },
  );
}
