// Tests for V1.372 Part 2 (`temrax agents set --standard`):
// - All 8 installed-client combinations (0/8/8/16/11/19/19/27 cells) using shared `standard.ts`.
// - Zero clients refuses with `client_missing` and writes nothing.
// - Never overwrites existing entries in `agents` or `router.assignments`.
// - Never adds `qa-engineer`, `image-checker`, `harness-architect`, or turns on any review.
// - Preserves router, review, QA, `operation.merge`, `observation.collectAfterDelivery`, and empty lists.
// - Rejects mixing `--standard` with other edit options and rejects stale `--expect`.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import { resolveConfig } from '@temrax/core/config';
import { defaultClientLookupRunner, type ClientLookupRunner } from '../src/agents/client-models.ts';
import { writeModelSnapshot } from '../src/agents/model-store.ts';
import { fingerprintOf } from '../src/agents/read.ts';
import { setAgents } from '../src/agents/set.ts';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { agentsModel } from '../src/ui/agents-model.ts';
import { example, makeProject, verifyOnly } from './support/agents-world.ts';
import { project as initProject } from './support/init-project.ts';
import { commitAll } from './support/test-command.ts';
import { gitPath, makeHost } from './support/world.ts';

type Project = ReturnType<typeof makeProject>;
const textOf = ({ folder }: Project) => readFileSync(join(folder, 'temrax.config.json'), 'utf8');
const fileOf = (project: Project) => JSON.parse(textOf(project));

function withInstalledClients(
  t: TestContext,
  project: Project,
  programs: readonly ('claude' | 'codex' | 'agy')[],
) {
  const bin = join(project.root, `clients-${programs.join('-') || 'none'}`);
  mkdirSync(bin, { recursive: true });
  for (const name of programs) {
    if (process.platform === 'win32') {
      writeFileSync(join(bin, `${name}.cmd`), '@echo off\r\nexit /b 0\r\n', 'utf8');
    } else {
      const target = join(bin, name);
      writeFileSync(target, '#!/bin/sh\nexit 0\n', 'utf8');
      chmodSync(target, 0o755);
    }
  }
  const lines: string[] = [];
  const host = {
    ...project.host,
    programFolders: [],
    environment: {
      ...project.host.environment,
      PATH: bin,
      ...(process.platform === 'win32' ? { PATHEXT: '.COM;.EXE;.BAT;.CMD' } : {}),
    },
    write: (line: string) => {
      lines.push(line);
    },
  };
  return { host, lines, bin };
}

function installedCodex(t: TestContext) {
  const project = makeProject(t, verifyOnly);
  const { host, lines } = withInstalledClients(t, project, []);
  const computer = { ...host, programFolders: [host.home] };
  const executable =
    host.platform === 'win32'
      ? join(host.home, 'AppData', 'Local', 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe')
      : join(host.home, 'codex');
  mkdirSync(dirname(executable), { recursive: true });
  writeFileSync(executable, 'stub', { mode: 0o755 });
  const args = ['--standard', '--repository', project.folder, '--git', gitPath()];
  return {
    project,
    lines,
    host: computer,
    executable,
    runStandard: () => setAgents(args, computer),
  };
}

test('first --standard asks Codex once and writes only the cells its list offers', async (t) => {
  const { project, lines, executable, runStandard } = installedCodex(t);
  const ok = { started: true, exitCode: 0, stdout: '', stderr: '', timedOut: false };
  const run: ClientLookupRunner['run'] = async (call) => {
    assert.equal(call.executable, executable);
    assert.deepEqual(call.args, ['login', 'status']);
    assert.ok(call.timeoutMs > 0 && call.timeoutMs <= 10_000);
    return { ...ok, stdout: 'Logged in using ChatGPT' };
  };
  const runProtocol: ClientLookupRunner['runProtocol'] = async (call, _initial, onLine) => {
    assert.equal(call.executable, executable);
    assert.deepEqual(call.args, ['app-server', '--disable', 'hooks', '--stdio']);
    assert.ok(call.timeoutMs > 0 && call.timeoutMs <= 10_000);
    const data = [{ model: 'gpt-6.1-sol', supportedReasoningEfforts: ['medium'] }];
    onLine(JSON.stringify({ id: 1, result: {} }));
    onLine(JSON.stringify({ id: 2, result: { data } }));
    return ok;
  };
  const login = t.mock.method(defaultClientLookupRunner, 'run', run);
  t.mock.method(defaultClientLookupRunner, 'runProtocol', runProtocol);
  assert.equal(await runStandard(), EXIT.passed);
  assert.match(
    lines.join('\n'),
    /Skipped architect in Codex.*The list does not offer gpt-6\.3-astra:xhigh/u,
  );
  assert.deepEqual(
    fileOf(project).agents.map(({ agent }: { agent: string }) => agent),
    ['helper', 'runner'],
  );
  assert.doesNotMatch(textOf(project), /gpt-6\.3-astra/u);
  assert.equal(await runStandard(), EXIT.passed);
  assert.equal(login.mock.callCount(), 1);
});

test('first --standard explains a failed sign-in check and the unchecked fallback', async (t) => {
  const { project, lines, runStandard } = installedCodex(t);
  t.mock.method(defaultClientLookupRunner, 'run', async () => ({
    started: true,
    exitCode: 1,
    stdout: '',
    stderr: 'Not logged in',
    timedOut: false,
  }));
  t.mock.method(defaultClientLookupRunner, 'runProtocol', () => assert.fail('signed out'));
  assert.equal(await runStandard(), EXIT.passed);
  const output = lines.join('\n');
  assert.match(output, /Codex found.*could not read.*model list/iu);
  assert.match(output, /is not signed in/u);
  assert.match(output, /Sign in.*temrax agents models --refresh/u);
  assert.match(output, /Model names are not checked/u);
  assert.doesNotMatch(output, /not installed/u);
  assert.equal(fileOf(project).agents.length, 8);
});

test('Antigravity on Unix accepts a manual model without directing either edit to refresh', async (t) => {
  if (process.platform === 'win32')
    return t.skip('The command needs Unix paths for the checkout and Git.');
  const project = makeProject(t, verifyOnly);
  const { host, lines } = withInstalledClients(t, project, ['agy']);
  const options = ['--repository', project.folder, '--git', gitPath()];
  for (const args of [
    ['--standard'],
    ['--agent', 'architect', '--client', 'antigravity', '--models', 'google/gemini-custom:high'],
  ]) {
    lines.length = 0;
    assert.equal(await setAgents([...args, ...options], host), EXIT.passed);
    const output = lines.join('\n');
    assert.match(output, /Antigravity found on PATH.*no trusted installation folder.*--models/u);
    assert.doesNotMatch(output, /--refresh|not installed/u);
  }
  assert.match(textOf(project), /"gemini-custom"/u);
});

test('a saved Antigravity list still limits Unix edits without offering a local refresh', async (t) => {
  if (process.platform === 'win32')
    return t.skip('Windows has an Antigravity installation folder.');
  const project = makeProject(t, verifyOnly);
  const { host, lines } = withInstalledClients(t, project, ['agy']);
  writeModelSnapshot(host, {
    schemaVersion: 1,
    source: 'antigravity',
    fetchedAt: '2026-12-01T00:00:00.000Z',
    models: [],
  });
  const options = ['--repository', project.folder, '--git', gitPath()];
  assert.equal(await setAgents(['--standard', ...options], host), EXIT.passed);
  assert.match(lines.join('\n'), /Skipped architect.*Antigravity/u);
  assert.doesNotMatch(lines.join('\n'), /--refresh/u);
  const edit = [
    '--agent',
    'architect',
    '--client',
    'antigravity',
    '--models',
    'gemini-4-neon:xhigh',
    ...options,
  ];
  await assert.rejects(() => setAgents(edit, host), /^(?!.*--refresh).*--unchecked/u);
  assert.equal(await setAgents([...edit, '--unchecked'], host), EXIT.passed);
});

for (const available of [true, false]) {
  test(
    'a saved list without a trusted installation keeps its checks, PATH=' + available,
    async (t) => {
      const project = makeProject(t, verifyOnly);
      const { host, lines } = withInstalledClients(t, project, available ? ['codex'] : []);
      writeModelSnapshot(host, {
        schemaVersion: 1,
        source: 'codex',
        fetchedAt: '2026-12-01T00:00:00.000Z',
        models: [],
      });
      const options = ['--repository', project.folder, '--git', gitPath()];
      const edit = ['--agent', 'architect', '--client', 'codex', '--models', 'gpt-6.1-sol:medium'];
      const reason = available ? /only on PATH/u : /not installed/u;
      if (available) {
        assert.equal(await setAgents(['--standard', ...options], host), EXIT.passed);
        const notice = lines.join('\n');
        assert.match(notice, /Skipped architect in Codex/u);
        assert.match(notice, reason);
        assert.match(
          notice,
          /temrax agents set --agent <name> --client codex --models <model>:<effort> --unchecked/u,
        );
        assert.doesNotMatch(notice, /--refresh/u);
      }
      const page = await agentsModel({ repository: project.folder, git: gitPath() }, host);
      const script = readFileSync(new URL('../src/ui/page/agents.js', import.meta.url), 'utf8');
      const hint = runInNewContext(
        script + "; agChoiceProblem(page, 'codex', {model:'gpt-6.1-sol'})",
        { page },
      );
      assert.match(hint, reason);
      assert.match(hint, /--unchecked/u);
      assert.doesNotMatch(hint, /--refresh/u);
      await assert.rejects(
        () => setAgents([...edit, ...options], host),
        /^(?!.*--refresh).*--unchecked/u,
      );
      assert.equal(await setAgents([...edit, '--unchecked', ...options], host), EXIT.passed);
      assert.match(textOf(project), /"gpt-6\.1-sol"/u);
    },
  );
}

test('a skipped standard cell calls for a refresh, never an add command the client would refuse', async (t) => {
  const { project, host, lines } = installedCodex(t);
  const offer = (efforts: string[]) =>
    writeModelSnapshot(host, {
      schemaVersion: 1,
      source: 'codex',
      fetchedAt: '2026-12-01T00:00:00.000Z',
      models: [{ name: 'gpt-6.3-astra', efforts, effortBasis: 'source' }],
    });
  const args = ['--standard', '--repository', project.folder, '--git', gitPath()];
  offer(['high']);
  assert.equal(await setAgents(args, host), EXIT.passed);
  const notice = lines.join('\n');
  assert.match(notice, /Skipped architect in Codex.*gpt-6\.3-astra:xhigh/u);
  assert.match(notice, /Update Codex.*temrax agents models --refresh/u);
  assert.doesNotMatch(
    notice,
    /temrax agents set --agent|--unchecked|not installed|No local model list/u,
  );
  const installed = () => fileOf(project).agents.map((entry: { agent: string }) => entry.agent);
  assert(!installed().includes('architect'));
  assert(installed().includes('implementer'));
  offer(['high', 'xhigh']);
  assert.equal(await setAgents(args, host), EXIT.passed);
  assert(installed().includes('architect'));
});

test('temrax agents set --standard writes exact client cells for all 8 installed-client combinations', async (t) => {
  const combinations: readonly {
    readonly programs: readonly ('claude' | 'codex' | 'agy')[];
    readonly expectedCells: number;
  }[] = [
    { programs: [], expectedCells: 0 },
    { programs: ['claude'], expectedCells: 8 },
    { programs: ['codex'], expectedCells: 8 },
    { programs: ['claude', 'codex'], expectedCells: 16 },
    { programs: ['agy'], expectedCells: 11 },
    { programs: ['claude', 'agy'], expectedCells: 19 },
    { programs: ['codex', 'agy'], expectedCells: 19 },
    { programs: ['claude', 'codex', 'agy'], expectedCells: 27 },
  ];

  for (const { programs, expectedCells } of combinations) {
    const project = makeProject(t, verifyOnly);
    const before = textOf(project);
    const { host, lines } = withInstalledClients(t, project, programs);
    const args = ['--standard', '--repository', project.folder, '--git', gitPath()];

    if (programs.length === 0) {
      await assert.rejects(
        () => setAgents(args, host),
        (err: unknown) =>
          typeof err === 'object' &&
          err !== null &&
          (err as { code?: string }).code === 'client_missing' &&
          err instanceof Error &&
          /Claude Code.*Codex.*Antigravity.*Install.*temrax agents set --agent .* --client .* --models /u.test(
            err.message,
          ),
      );
      assert.equal(textOf(project), before, '0 clients must write nothing');
      continue;
    }

    const labels = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity' };
    const clients = (['claude', 'codex', 'agy'] as const)
      .map((program) => `${labels[program]} ${programs.includes(program) ? 'found' : 'not found'}`)
      .join(', ');
    assert.equal(
      await run(['agents', '--repository', project.folder, '--git', gitPath()], host),
      EXIT.passed,
    );
    assert.ok(
      lines.join('\n').includes(`Clients: ${clients}. Whether you are signed in is not checked.`),
    );
    lines.length = 0;
    const exit = await setAgents(args, host);
    assert.equal(exit, EXIT.passed, lines.join('\n'));
    const output = lines.join('\n');
    assert.doesNotMatch(output, /is not installed/u);
    assert.doesNotMatch(output, /--refresh/u);
    for (const program of programs) {
      assert.ok(
        output.includes(`${labels[program]} found on PATH. Temrax could not read its model list.`),
      );
      assert.ok(output.includes(`Model names are not checked for ${labels[program]}.`));
    }
    const after = textOf(project);
    const resolved = resolveConfig({ project: after });
    const raw = fileOf(project);
    assert.equal(raw.schemaVersion, 10);
    assert.equal(raw.agents.length, expectedCells, `programs=${programs.join(',')}`);
    assert.equal(resolved.router.assignments.length, 0, 'must never turn on router agents');
    assert.equal(raw.review, undefined, 'must never turn on review');
    assert.equal(raw.qa, undefined, 'must never turn on QA');

    const names = new Set(raw.agents.map((e: { agent: string }) => e.agent));
    for (const forbidden of ['qa-engineer', 'image-checker', 'harness-architect']) {
      assert.ok(!names.has(forbidden), `must never add ${forbidden}`);
    }

    if (programs.length === 3) {
      // advisor-protective has no Codex cell (no Google model under Codex).
      assert.ok(
        !raw.agents.some(
          (e: { agent: string; client: string }) =>
            e.agent === 'advisor-protective' && e.client === 'codex',
        ),
      );
      // helper under Claude Code keeps callerModel: true plus Sonnet and Haiku fallbacks.
      const claudeHelper = raw.agents.find(
        (e: { agent: string; client: string }) =>
          e.agent === 'helper' && e.client === 'claude-code',
      );
      assert.equal(claudeHelper?.callerModel, true);
      assert.equal(claudeHelper?.profiles?.length, 2);
    }
  }
});

test('temrax agents set --standard preserves existing agents, routed roles, v11 fields, empty lists and supports undo', async (t) => {
  const v11WithExisting = {
    ...example(),
    schemaVersion: 11,
    operation: { mode: 'single-user', merge: 'owner' },
    observation: { collectAfterDelivery: false },
    qa: { required: [] },
    router: {
      ...example().router,
      assignments: [
        ...example().router.assignments,
        { role: 'implementer', profiles: ['sol-xhigh'] },
      ],
    },
    models: [
      ...example().models,
      { id: 'sol-xhigh', provider: 'openai', family: 'gpt', model: 'gpt-6.1-sol', effort: 'xhigh' },
      {
        id: 'custom-arch',
        provider: 'anthropic',
        family: 'claude',
        model: 'claude-sonnet-5-6',
        effort: 'medium',
      },
    ],
    agents: [{ agent: 'architect', client: 'claude-code', profiles: ['custom-arch'] }],
  };
  const project = makeProject(t, v11WithExisting);
  const before = textOf(project);
  const headBefore = execFileSync(gitPath(), ['-C', project.folder, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  const fp = fingerprintOf(before);
  const { host, lines } = withInstalledClients(t, project, ['claude', 'codex', 'agy']);

  const exit = await setAgents(
    ['--standard', '--expect', fp, '--repository', project.folder, '--git', gitPath()],
    host,
  );
  assert.equal(exit, EXIT.passed, lines.join('\n'));

  const raw = fileOf(project);
  assert.equal(raw.schemaVersion, 11, 'must not downgrade v11');
  assert.equal(raw.operation.merge, 'owner', 'must preserve operation.merge');
  assert.equal(raw.observation.collectAfterDelivery, false, 'must preserve collectAfterDelivery');
  assert.deepEqual(raw.qa, { required: [] }, 'must preserve untouched empty qa.required');
  assert.deepEqual(raw.router, v11WithExisting.router, 'must not alter router');
  assert.deepEqual(raw.review, v11WithExisting.review, 'must not alter review');

  // Existing `architect` entry is kept untouched and not expanded to Codex/Antigravity.
  const archEntries = raw.agents.filter((e: { agent: string }) => e.agent === 'architect');
  assert.deepEqual(archEntries, [
    { agent: 'architect', client: 'claude-code', profiles: ['custom-arch'] },
  ]);
  // Routed `implementer` role is skipped entirely.
  assert.ok(!raw.agents.some((e: { agent: string }) => e.agent === 'implementer'));
  // 27 total minus 3 (architect) minus 3 (implementer) + 1 existing architect = 22.
  assert.equal(raw.agents.length, 22);
  resolveConfig({ project: textOf(project) });

  // Running --standard a second time writes nothing and explains why.
  const secondBefore = textOf(project);
  const lines2: string[] = [];
  const host2 = { ...host, write: (line: string) => lines2.push(line) };
  const exit2 = await setAgents(
    ['--standard', '--repository', project.folder, '--git', gitPath()],
    host2,
  );
  assert.equal(exit2, EXIT.passed);
  assert.equal(textOf(project), secondBefore);
  assert.match(lines2.join('\n'), /Nothing was written\./u);
  assert.match(lines2.join('\n'), /No missing standard client agents apply/u);

  // Ordinary undo via git checkout restores the exact original file; no commit was created.
  assert.equal(
    execFileSync(gitPath(), ['-C', project.folder, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim(),
    headBefore,
  );
  execFileSync(gitPath(), ['-C', project.folder, 'checkout', '--', 'temrax.config.json']);
  assert.equal(textOf(project).replaceAll('\r\n', '\n'), before.replaceAll('\r\n', '\n'));
  assert.equal(fingerprintOf(textOf(project)), fp);
});

test('temrax agents set --standard refuses mixing with other options, duplicates, and stale --expect without writing', async (t) => {
  const project = makeProject(t, verifyOnly);
  const before = textOf(project);
  const { host } = withInstalledClients(t, project, ['claude', 'codex', 'agy']);

  for (const [args, code] of [
    [['--standard', '--standard'], 'invalid_option'],
    [
      ['--standard', '--agent', 'architect', '--client', 'codex', '--models', 'gpt-6.3-astra:high'],
      'invalid_option',
    ],
    [['--standard', '--pay', 'api'], 'invalid_option'],
    [['--standard', '--expect', '000000000000'], 'config_changed'],
  ] as const) {
    await assert.rejects(
      () => setAgents([...args, '--repository', project.folder, '--git', gitPath()], host),
      (err: unknown) =>
        typeof err === 'object' && err !== null && (err as { code?: string }).code === code,
      args.join(' '),
    );
    assert.equal(textOf(project), before);
  }

  // Help mentions --standard.
  const helpLines: string[] = [];
  const helpExit = await setAgents(['--help'], { ...host, write: (l) => helpLines.push(l) });
  assert.equal(helpExit, EXIT.passed);
  assert.match(helpLines.join('\n'), /--standard/u);
});

test('the agent command names a new data permission before changing the file', async (t) => {
  const project = makeProject(t, verifyOnly);
  const before = textOf(project);
  const permissions: string[] = [];
  const host = {
    ...project.host,
    write(line: string) {
      if (textOf(project) === before) permissions.push(line);
    },
  };
  const args = ['--repository', project.folder, '--image', 'gpt-6.1-terra:max'];
  assert.equal(await setAgents(args, host), EXIT.passed);
  assert.match(
    permissions.join('\n'),
    /security\.providerData.*OpenAI may receive project data: review, base, with attachments/u,
  );
  assert.deepEqual(fileOf(project).security.providerData, [
    { provider: 'openai', operations: ['review'], sides: ['base'], attachments: true },
  ]);
  permissions.length = 0;
  assert.equal(
    await setAgents(args, { ...host, write: (line) => permissions.push(line) }),
    EXIT.passed,
  );
  assert.doesNotMatch(permissions.join('\n'), /may receive project data/u);
});

test('a later client installation explains the missing cells and offers one working command', async (t) => {
  const project = makeProject(t, verifyOnly);
  const first = withInstalledClients(t, project, ['claude', 'agy']);
  const later = withInstalledClients(t, project, ['claude', 'agy', 'codex']);
  const args = ['--repository', project.folder];
  await setAgents([...args, '--standard'], first.host);
  const before = textOf(project);
  await setAgents([...args, '--standard'], later.host);
  assert.equal(textOf(project), before);
  const result = later.lines.join('\n');
  assert.match(result, /already configured.*architect.*implementer.*runner/u);
  const command =
    /temrax agents set --agent architect --client codex --models "gpt-6\.3-astra:xhigh"/u.exec(
      result,
    );
  assert.ok(command);
  await setAgents([...args, ...command[0].replaceAll('"', '').split(' ').slice(3)], later.host);
  const old = JSON.parse(before).agents;
  const now = fileOf(project).agents;
  assert.equal(now.length, old.length + 1);
  assert.deepEqual(
    now.filter((a: { client: string }) => a.client !== 'codex'),
    old,
  );
});

test('the offer needs a writable schema and explains data use before each optional action', async (t) => {
  const project = makeProject(t, { ...verifyOnly, schemaVersion: 6 });
  const repository = { repository: project.folder, git: gitPath() };
  const old = await agentsModel(repository, project.host);
  assert.equal(old.report.workingFolder.state, 'read');
  assert.equal(old.standard, undefined);
  project.write(verifyOnly);
  const page = await agentsModel(repository, project.host);
  assert.ok(page.standard);
  const scripts = ['overview', 'agents']
    .map((name) => readFileSync(new URL('../src/ui/page/' + name + '.js', import.meta.url), 'utf8'))
    .join('\n');
  const upgrade = runInNewContext(scripts + '; agEmptyPanel(old)', {
    old,
    note: (...parts: string[]) => parts.join(' '),
  });
  assert.match(
    upgrade,
    /schemaVersion 7.*temrax init.*update schemaVersion in temrax\.config\.json/u,
  );
  assert.doesNotMatch(upgrade, /agents apply/u);
  const rows = runInNewContext(scripts + '; agOptionalAgents(offer,"abc",page)', {
    offer: page.standard,
    page,
    h: (_tag: string, _props: unknown, ...children: unknown[]) => children,
    muted: String,
    code: String,
    command: String,
  })
    .flat(Infinity)
    .join(' ');
  assert.doesNotMatch(rows, /does not share data|--agent qa-engineer/u);
  assert.match(rows, /qa-engineer.*Anthropic.*security\.providerData.*review-and-qa/u);
  assert.match(
    rows,
    /base and candidate files.*OpenAI.*Anthropic.*waits for review and a plan.*temrax qa/u,
  );
  assert.match(rows, /image-checker.*OpenAI.*security\.providerData.*--image gpt-6\.1-terra:max/u);
  assert.match(
    rows,
    /harness-architect.*Anthropic.*security\.providerData.*--agent harness-architect/u,
  );
});

async function harnessCommand(folder: string, host: Project['host']) {
  const page = await agentsModel({ repository: folder, git: gitPath() }, host);
  const working = page.report.workingFolder;
  assert.ok(working.state === 'read' && page.standard);
  const scripts = ['overview', 'agents'].map((name) =>
    readFileSync(new URL('../src/ui/page/' + name + '.js', import.meta.url), 'utf8'),
  );
  const commands: string[] = [];
  runInNewContext(scripts.join('\n') + '; agOptionalAgents(offer, working.fingerprint, page)', {
    offer: page.standard,
    working,
    page,
    h: () => null,
    muted: String,
    code: String,
    command: (text: string) => commands.push(text),
  });
  const printed = commands.find((text) => text.includes('--agent harness-architect'));
  assert.ok(printed);
  assert.match(printed, / --share "anthropic:[^"]*review[^"]*:base,candidate(:attachments)?"/u);
  return [
    ...printed.replaceAll('"', '').split(' ').slice(1),
    '--repository',
    folder,
    '--git',
    gitPath(),
  ];
}

test('the printed harness command grants review on both sides only with explicit sharing after init', async (t) => {
  const { root, host, lines } = makeHost(t);
  const files = { 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) };
  const project = initProject(t, files);
  assert.equal((await project.init()).exit, EXIT.passed);
  const { folder } = project;
  const args = await harnessCommand(folder, host);
  const without = initProject(t, files);
  assert.equal((await without.init()).exit, EXIT.passed);
  const plain = await harnessCommand(without.folder, host);
  plain.splice(plain.indexOf('--share'), 2);
  assert.equal(await run(plain, host), EXIT.passed);
  assert.equal(
    JSON.parse(readFileSync(join(without.folder, 'temrax.config.json'), 'utf8')).security
      ?.providerData,
    undefined,
  );

  assert.equal(await run(args, host), EXIT.passed);
  assert.deepEqual(
    JSON.parse(readFileSync(join(folder, 'temrax.config.json'), 'utf8')).security.providerData,
    [
      {
        provider: 'anthropic',
        operations: ['review'],
        sides: ['base', 'candidate'],
        attachments: false,
      },
    ],
  );
  const base = commitAll(folder, {});
  const candidate = commitAll(folder, { 'example.js': 'export const value = 1;\n' });
  const prompt = join(root, 'prompt.txt');
  writeFileSync(prompt, 'Assess the proposed harness change.');
  // The job must reach the client probe. No real client or network is available.
  await run(
    [
      'route',
      '--role',
      'harness-architect',
      '--repository',
      folder,
      '--git',
      gitPath(),
      '--base',
      base,
      '--candidate',
      candidate,
      '--prompt-file',
      prompt,
      '--result',
      join(root, 'result.json'),
      '--route',
      'subscription-only',
      '--claude',
      join(root, 'missing-client'),
    ],
    host,
  );
  assert.equal(JSON.parse(lines.at(-1)!).cause, 'probe_failed');
});

test('the printed harness command keeps QA, attachments and excluded paths', async (t) => {
  const prior = {
    provider: 'anthropic',
    operations: ['qa'],
    sides: ['base'],
    attachments: true,
    exclude: ['private/**'],
  };
  const project = makeProject(t, {
    ...verifyOnly,
    schemaVersion: 10,
    security: { providerData: [prior] },
  });
  const args = await harnessCommand(project.folder, project.host);
  assert.equal(await run(args, project.host), EXIT.passed);
  assert.deepEqual(fileOf(project).security.providerData, [
    { ...prior, operations: ['qa', 'review'], sides: ['base', 'candidate'] },
  ]);
});

test('optional router commands prefix provider when existing profiles share the model name across vendors', async (t) => {
  const project = makeProject(t, {
    ...verifyOnly,
    schemaVersion: 10,
    models: [
      {
        id: 'other',
        provider: 'openai',
        family: 'gpt',
        model: 'claude-fable-5-2',
        effort: 'xhigh',
      },
      {
        id: 'chosen',
        provider: 'anthropic',
        family: 'claude',
        model: 'claude-fable-5-2',
        effort: 'xhigh',
      },
    ],
  });
  const page = await agentsModel({ repository: project.folder, git: gitPath() }, project.host);
  const working = page.report.workingFolder;
  assert.ok(working.state === 'read' && page.standard);
  const scripts = ['overview', 'agents'].map((name) =>
    readFileSync(new URL('../src/ui/page/' + name + '.js', import.meta.url), 'utf8'),
  );
  const actions: { commandText: string; savePayload: unknown }[] = [];
  runInNewContext(
    scripts.join('\n') +
      '; agActionBar = capture; agOptionalAgents(offer, working.fingerprint, page)',
    {
      offer: page.standard,
      working,
      page,
      h: () => null,
      muted: String,
      code: String,
      capture: (action: { commandText: string; savePayload: unknown }) =>
        actions.push(structuredClone(action)),
    },
  );
  const harness = actions.find((entry) => entry.commandText.includes('--agent harness-architect'));
  assert.ok(harness);
  assert.match(harness.commandText, /--models anthropic\/claude-fable-5-2:xhigh/u);
  assert.deepEqual((harness.savePayload as { edits: unknown[] }).edits, [
    { agent: 'harness-architect', models: ['anthropic/claude-fable-5-2:xhigh'] },
  ]);
  const args = [
    ...harness.commandText.replaceAll('"', '').split(' ').slice(1),
    '--repository',
    project.folder,
    '--git',
    gitPath(),
  ];
  assert.equal(await run(args, project.host), EXIT.passed);
  const assigned = fileOf(project).router.assignments.find(
    (entry: { role: string }) => entry.role === 'harness-architect',
  );
  assert.deepEqual(assigned?.profiles, ['chosen']);
});
