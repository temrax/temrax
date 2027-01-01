import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import {
  clientRefreshProblem,
  lookupClientModels,
  type ClientCall,
} from '../src/agents/client-models.ts';
import { readComputer } from '../src/agents/computer.ts';
import { listModels } from '../src/agents/selection.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { handleModelsRefreshAction } from '../src/ui/models-refresh-action.ts';

function computer(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-locations-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repository = join(root, 'project');
  const home = join(root, 'private-name');
  const bin = join(home, 'version-manager');
  mkdirSync(join(repository, '.git'), { recursive: true });
  mkdirSync(bin, { recursive: true });
  const lines: string[] = [];
  const unexpected = () => assert.fail('unexpected external call');
  const host: Host = {
    home,
    node: process.execPath,
    platform: 'win32',
    programFolders: [],
    environment: { PATH: bin },
    write: (line) => lines.push(line),
    output: () => {},
    transport: unexpected,
    execution: unexpected,
    wslExecution: unexpected,
    wslShell: unexpected,
  };
  const calls: ClientCall[] = [];
  const runner = {
    async run(call: ClientCall) {
      calls.push(call);
      return { started: true, exitCode: 1, stdout: '', stderr: 'Not logged in', timedOut: false };
    },
    async runProtocol() {
      return assert.fail('unexpected model request');
    },
  };
  return { host, repository, bin, lines, calls, runner };
}

const pathNotice =
  'Codex found on PATH. Temrax could not read its model list. ' +
  'Temrax only asks clients in known installation folders outside the project. ' +
  'Install Codex in ~/AppData/Local/Programs/OpenAI/Codex/bin and try again.';

test('refresh explains a PATH-only client without running it or printing its location', async (t) => {
  const { host, repository, bin, lines, calls, runner } = computer(t);
  writeFileSync(join(bin, 'codex.cmd'), 'stub', { mode: 0o755 });
  assert.equal((await readComputer(host, [])).clients.codex, true);
  const result = await lookupClientModels(host, 'codex', { repository, runner });
  assert.equal(calls.length, 0);
  assert.deepEqual(result, { status: 'not_installed', detail: pathNotice });
  // The command reads a path of this machine, so it runs as the platform of this machine.
  writeFileSync(join(bin, 'codex'), 'stub', { mode: 0o755 });
  const here = { ...host, platform: process.platform };
  assert.equal(await listModels(['--refresh', '--repository', repository], here), EXIT.passed);
  assert.match(lines.join('\n'), /Codex found on PATH\. Temrax could not read its model list/u);
  assert.doesNotMatch(
    lines.join('\n'),
    /private-name|version-manager|Codex is not installed|--refresh/u,
  );
});

test('Look up again explains the same PATH-only client without exposing private paths', async (t) => {
  const { host, repository, bin } = computer(t);
  writeFileSync(join(bin, 'codex.cmd'), 'stub', { mode: 0o755 });
  const response = await handleModelsRefreshAction({ sources: ['codex'] }, { host, repository });
  assert.equal(response.status, 200);
  assert.doesNotMatch(JSON.stringify(response.body), /private-name|version-manager/u);
  const entry = response.body.results[0]!;
  assert.deepEqual(entry, {
    source: 'codex',
    label: pathNotice,
    status: 'not_installed',
    count: null,
    fetchedAt: null,
    needsKeySetup: false,
  });
  const script = readFileSync(new URL('../src/ui/page/agents.js', import.meta.url), 'utf8');
  const line = runInNewContext(script + '; agModelRefreshLine(entry).join("")', { entry });
  assert.equal(line, pathNotice);
});

test('refresh starts only the installer copy even with another Codex on PATH', async (t) => {
  const { host, repository, bin, runner, calls } = computer(t);
  writeFileSync(join(bin, 'codex.exe'), 'stub', { mode: 0o755 });
  const folder = join(host.home, 'AppData', 'Local', 'Programs', 'OpenAI', 'Codex', 'bin');
  mkdirSync(folder, { recursive: true });
  const executable = join(folder, 'codex.exe');
  writeFileSync(executable, 'stub', { mode: 0o755 });
  const result = await lookupClientModels(host, 'codex', { repository, runner });
  assert.equal(result.status, 'not_signed_in');
  assert.deepEqual(
    calls.map(({ executable, args }) => ({ executable, args })),
    [{ executable, args: ['login', 'status'] }],
  );
});

test('a missing client stays missing', async (t) => {
  const { host, repository, runner, calls } = computer(t);
  assert.equal((await readComputer(host, [])).clients.codex, false);
  assert.deepEqual(await lookupClientModels(host, 'codex', { repository, runner }), {
    status: 'not_installed',
    detail: 'Codex is not installed.',
  });
  assert.equal(calls.length, 0);
});

test('a missing override neither hides nor launches an installed client', async (t) => {
  const { host, repository, runner, calls, bin } = computer(t);
  writeFileSync(join(bin, 'codex'), 'stub', { mode: 0o755 });
  const linux = { ...host, platform: 'linux' as const, programFolders: [bin], environment: {} };
  const result = await lookupClientModels(linux, 'codex', {
    repository,
    runner,
    executables: { codex: join(bin, 'missing') },
  });
  assert.equal(calls.length, 0);
  assert.equal(result.status, 'not_installed');
  assert.match(result.detail!, /Codex found.*specified executable is missing/u);
});

test('a project program on PATH is visible but never started', async (t) => {
  const { host, repository, runner, calls } = computer(t);
  writeFileSync(join(repository, 'codex.exe'), 'stub', { mode: 0o755 });
  const local = { ...host, environment: { PATH: repository } };
  const result = await lookupClientModels(local, 'codex', { repository, runner });
  assert.equal(calls.length, 0);
  assert.equal(result.status, 'not_installed');
  assert.match(result.detail!, /Codex found inside the checkout.*--models/u);
  assert.doesNotMatch(result.detail!, /Install Codex|--refresh/u);
});

test('Antigravity on PATH has no trusted installation folder outside Windows', async (t) => {
  const { host, repository, runner, calls, bin } = computer(t);
  writeFileSync(join(bin, 'agy'), 'stub', { mode: 0o755 });
  const linux = { ...host, platform: 'linux' as const };
  const result = await lookupClientModels(linux, 'antigravity', { repository, runner });
  assert.equal(calls.length, 0);
  assert.equal(result.status, 'not_installed');
  assert.match(result.detail!, /^Antigravity found on PATH\..*no trusted.*--models/u);
  assert.doesNotMatch(result.detail!, /--refresh/u);
});

test('the page gives a manual alternative for a saved Antigravity list on macOS', (t) => {
  const { host, repository } = computer(t);
  assert.match(clientRefreshProblem(host, 'antigravity', repository)!, /not installed/u);
  const mac = { ...host, platform: 'darwin' as const };
  const refreshProblem = clientRefreshProblem(mac, 'antigravity', repository);
  const modelLists = { antigravity: { names: [], label: 'Antigravity', refreshProblem } };
  const skipped = [
    { agent: 'architect', client: 'antigravity', unavailable: 'gemini-4-neon:xhigh' },
  ];
  const script = readFileSync(new URL('../src/ui/page/agents.js', import.meta.url), 'utf8');
  const render = (...items: unknown[]) => items.join('');
  const lines = runInNewContext(
    script +
      `; [
    agChoiceProblem({modelLists}, 'antigravity', {model:'gemini-4-neon'}),
    agSkippedCells({skipped}, modelLists).join('')
  ]`,
    {
      modelLists,
      skipped,
      h: render,
      muted: render,
      code: render,
      AG_STARTER_LABEL: { antigravity: 'Antigravity' },
    },
  );
  for (const line of lines) {
    assert.match(line, /no trusted installation folder.*--unchecked/u);
    assert.doesNotMatch(line, /--refresh|look up again/iu);
  }
});

test('a known installation inside the checkout is explained and a later outside copy works', async (t) => {
  const { host, repository, runner, calls, bin } = computer(t);
  writeFileSync(join(repository, 'claude'), 'stub', { mode: 0o755 });
  const linux = { ...host, platform: 'linux' as const, programFolders: [repository, bin] };
  assert.equal((await readComputer(linux, [])).clients.claude, true);
  const result = await lookupClientModels(linux, 'claude-code', { repository, runner });
  assert.equal(calls.length, 0);
  assert.equal(result.status, 'not_installed');
  assert.match(result.detail!, /^Claude Code found.*inside the checkout.*--models/u);
  assert.doesNotMatch(result.detail!, /Install Claude Code|private-name|--refresh/u);
  const response = await handleModelsRefreshAction(
    { sources: ['claude-code'] },
    { host: linux, repository },
  );
  assert.equal(response.status, 200);
  assert.equal(response.body.results[0]!.label, result.detail);
  assert.ok(!result.detail!.includes(repository));
  const outside = join(bin, 'claude');
  writeFileSync(outside, 'stub', { mode: 0o755 });
  await lookupClientModels(linux, 'claude-code', { repository, runner });
  assert.deepEqual(
    calls.map((call) => call.executable),
    [outside],
  );
});
