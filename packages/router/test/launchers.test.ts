import { routerJob } from './support/supervised-job.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  existsSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import {
  nativeLauncher,
  codexCliProvider,
  claudeCliProvider,
  dispatch,
  ProviderRegistry,
} from '../src/index.ts';
import { nativeExecution, wslExecution, UnconfirmedEnd } from '@temrax/supervisor/execution';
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

const environment = (): Record<string, string> =>
  process.platform === 'win32'
    ? { SystemRoot: process.env.SystemRoot!, PATH: process.env.PATH! }
    : { PATH: '/usr/bin:/bin' };
function scratch() {
  const folder = mkdtempSync(join(tmpdir(), 'temrax-launcher-'));
  if (process.platform === 'win32') {
    const sid = /"(S-1-[0-9-]+)"\s*$/i.exec(
      execFileSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }),
    )![1]!;
    execFileSync('icacls.exe', [folder, '/inheritance:r', '/grant:r', '*' + sid + ':(OI)(CI)F'], {
      stdio: 'ignore',
    });
  }
  const slot = join(folder, 'slot');
  mkdirSync(slot);
  return { folder, slot, binding: nativeLauncher({ slot, codexHome: join(folder, 'codex') }) };
}
async function until(check: () => boolean) {
  const end = Date.now() + 15000;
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
  deadline: Date.now() + 20000,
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
    });
    writeFileSync(record, rows(randomUUID(), ['example-model']));
    assert.equal(await env.binding.modelEvidence(thread), null);
    writeFileSync(record, rows(thread, ['example-model', 'other-model']));
    assert.equal(await env.binding.modelEvidence(thread), null);
    assert.throws(
      () =>
        codexCliProvider({
          executable: process.execPath,
          cwd: env.folder,
          environment: {},
          launch: env.binding.launch,
          modelEvidence: async () => null,
          filesystem: {},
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
    prompt: 'fixture',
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
        executable: EXECUTABLE,
        cwd: WORKDIR,
        environment: {},
        launch: async () => ran(''),
        tools: [],
        deny: [],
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
          nativeExecution(env.slot)(command(env.folder, ['-e', ''])),
          /unconfirmed/,
        );
        abort.abort();
        const result = await pending;
        assert.equal(result.confirmedEnd, true);
        assert.equal(result.aborted, true);
        if (process.platform === 'win32') assert.equal(observe(run).size, 0);
        else assert.equal(survives(witness(env.folder, 'leaf')), false);
        assert.equal(
          (
            await env.binding.launch(
              command(env.folder, ['-e', 'process.stdout.write("replacement")']),
            )
          ).stdout,
          'replacement',
        );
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
        executable: EXECUTABLE,
        cwd: WORKDIR,
        environment: {},
        launch: raw,
        filesystem: {},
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
        executable: EXECUTABLE,
        cwd: WORKDIR,
        environment: {},
        launch: wsl,
        tools: [],
        deny: [],
        maxBudgetUsd: 1,
      }),
    /launcher binding required/,
  );
});
