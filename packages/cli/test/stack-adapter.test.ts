import { projectText } from '../../gate/test/support/world.ts';
import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import { git } from './support/gate-world.ts';
import { APPROVE, verifyWorld } from './support/verify.ts';
import { gitPath } from './support/world.ts';
import { run } from '../src/cli.ts';
// The installed `node` stack adapter run as its own process through the supervisor, and the test
// step it proposes run through the supervisor too: the path verify takes (record 0004 decisions
// 9 to 11). Invented project in the test's own folder; no network, no port.
import '../../supervisor/test/support/helper-store.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { identifyStep, stackAdapter, type StackAdapter } from '@temrax/core/evidence';
import { nativeExecution } from '@temrax/supervisor/execution';
import { createPrivateFolder } from '../src/places.ts';
import type { CheckKind } from '@temrax/stack-node';
import { supervisedStackTransport, type InstalledStack } from '../src/stacks.ts';
import { cures, withLeftRunning } from '../src/cures.ts';
import { deliverProject } from './support/deliver-command.ts';
import { EXIT } from '../src/outcome.ts';
import { setup as delivery } from './support/delivery.ts';
import { command, configuration, commitAll } from './support/test-command.ts';
import { lockfileOf } from '../../stack-node/test/support/lockfile.ts';

const tree = 'b'.repeat(40);
const passing =
  "import test from 'node:test';\ntest('adds', () => {});\ntest('later', { todo: true });\n";

function removeAll(folder: string): void {
  if (process.platform !== 'win32')
    for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true }))
      if (entry.isDirectory()) chmodSync(join(entry.parentPath, entry.name), 0o700);
  rmSync(folder, { recursive: true, force: true });
}

function world(t: TestContext, files: Readonly<Record<string, string>>) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-stack-adapter-')));
  t.after(() => removeAll(root));
  const project = join(root, 'project');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(project, path)), { recursive: true });
    writeFileSync(join(project, path), text);
  }
  const jobs = join(root, 'jobs');
  createPrivateFolder(jobs, process.platform, process.env);
  let lane = 0;
  const execution = () => nativeExecution(join(jobs, `lane-${(lane += 1)}`));
  // The names a Node process needs, each once as the environment spells it.
  const environment: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env))
    if (value !== undefined && ['systemroot', 'path', 'temp', 'tmp'].includes(name.toLowerCase()))
      environment[name] = value;
  const adapter = (name: string): StackAdapter =>
    stackAdapter(
      {
        exchange: (request) =>
          supervisedStackTransport({
            execution: execution(),
            node: process.execPath,
            adapter: name as InstalledStack,
            cwd: project,
            environment,
          }).exchange(request),
      },
      tree,
    );
  return { project, execution, environment, adapter };
}

const toyFiles = {
  'package.json': JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs"' } }),
  'test/a.test.mjs': passing,
  'test/b.test.mjs': passing,
};

test('the node adapter answers through the supervisor and its test step is read back', async (t) => {
  const { project, execution, environment, adapter } = world(t, toyFiles);
  const node = adapter('node');
  const described = await node.describe();
  assert.equal(described.outcome, 'answered');
  assert.deepEqual(described.outcome === 'answered' && described.output.runners, [
    { runner: 'node', runnerVersion: 1 },
    { runner: 'playwright', runnerVersion: 1 },
    { runner: 'vitest', runnerVersion: 1 },
  ]);
  const affected = await node.affected(['test/a.test.mjs']);
  assert.equal(affected.outcome, 'answered');
  if (affected.outcome !== 'answered') return;
  const proposed = await node.steps(affected.output.groups);
  assert.equal(proposed.outcome, 'answered');
  if (proposed.outcome !== 'answered') return;
  const [entry] = proposed.output.steps;
  assert.deepEqual(entry!.qualification, { outcome: 'qualified', reason: null });
  const step = identifyStep(entry!.step);
  const inventory = await node.inventory([step]);
  assert.deepEqual(
    inventory.outcome === 'answered' && inventory.output.steps[0]!.outcome,
    'not_listable',
  );
  // What the core does with the step: resolve the tool to the project's Node (here this host's
  // only Node), prepare the output folder and run the argument vector through the supervisor.
  assert.equal(step.command.tool, 'node');
  mkdirSync(join(project, '.temrax', 'reports'), { recursive: true });
  const ran = await execution()({
    executable: process.execPath,
    cwd: project,
    args: step.command.args,
    env: environment,
    input: '',
  });
  assert.equal(ran.confirmedEnd, true);
  const evidence = await node.evidence(step, step.outputs[0]!, ran.code);
  assert.deepEqual(evidence.outcome === 'answered' && evidence.output.cases, {
    total: 4,
    passed: 2,
    failed: 0,
    skipped: 2,
  });
});

test('a report that was never written is no result', async (t) => {
  const { adapter } = world(t, toyFiles);
  const node = adapter('node');
  const affected = await node.affected([]);
  assert.equal(affected.outcome, 'answered');
  if (affected.outcome !== 'answered') return;
  const proposed = await node.steps(affected.output.groups);
  if (proposed.outcome !== 'answered') return assert.fail('steps refused');
  const step = identifyStep(proposed.output.steps[0]!.step);
  assert.deepEqual(await node.evidence(step, step.outputs[0]!, 0), {
    outcome: 'refused',
    reason: 'tool_failed',
  });
});

test('an adapter the installation does not have gives no answer', async (t) => {
  const { project, execution, environment } = world(t, toyFiles);
  // Both calls share one lane: the installed adapter answering through the same supervisor is the
  // positive control, so a launcher the host blocks cannot make this test pass.
  const lane = execution();
  const through = (name: string) =>
    stackAdapter(
      {
        exchange: (request) =>
          supervisedStackTransport({
            execution: lane,
            node: process.execPath,
            adapter: name as InstalledStack,
            cwd: project,
            environment,
          }).exchange(request),
      },
      tree,
    );
  assert.deepEqual(await through('ruby').describe(), {
    outcome: 'invalid',
    reason: 'transport_failed',
  });
  assert.equal((await through('node').describe()).outcome, 'answered');
});

test('required check kinds reach the installed adapter in one fixed argument', async (t) => {
  const tools = {
    'node_modules/typescript/package.json': JSON.stringify({
      name: 'typescript',
      version: '7.0.2',
      bin: { tsc: './bin/tsc' },
    }),
    'node_modules/typescript/bin/tsc': '',
    'node_modules/prettier/package.json': JSON.stringify({
      name: 'prettier',
      version: '3.10.1',
      bin: './bin/prettier.cjs',
    }),
    'node_modules/prettier/bin/prettier.cjs': '',
  };
  // The tools by their identity in the lockfile (row M7.6n).
  const { project, execution, environment } = world(t, {
    ...toyFiles,
    'tsconfig.json': '{}',
    ...tools,
    'pnpm-lock.yaml': lockfileOf(tools),
  });
  // One lane: the positive control and the refusals share it, so a launcher the host blocks cannot
  // make a refusal pass.
  const lane = execution();
  const through = (name: InstalledStack, checks: readonly CheckKind[]) =>
    stackAdapter(
      {
        exchange: (request) =>
          supervisedStackTransport({
            execution: lane,
            node: process.execPath,
            adapter: name,
            checks,
            cwd: project,
            environment,
          }).exchange(request),
      },
      tree,
    );
  const formatted = await through('node', ['format']);
  const described = await formatted.describe();
  assert.deepEqual(
    described.outcome === 'answered' &&
      described.output.fixed.map((step) => [step.label, step.command.args]),
    [
      [
        'typecheck',
        [
          '--noEmit',
          '--incremental',
          'false',
          '--composite',
          'false',
          '--pretty',
          'false',
          '-p',
          'tsconfig.json',
        ],
      ],
      ['format', ['--check', '.']],
    ],
  );
  // A required kind the project cannot run is no plan, and an adapter without build and static
  // parts refuses to start with one.
  assert.deepEqual(await (await through('node', ['lint'])).describe(), {
    outcome: 'refused',
    reason: 'unavailable',
  });
  assert.deepEqual(await through('python', ['format']).describe(), {
    outcome: 'invalid',
    reason: 'transport_failed',
  });
});

// An invented Python project; its pytest step runs only where TEMRAX_PYTHON names a Python with
// pytest (the project's own Python, as the core resolves the tool `python` from trusted settings).
const pythonFiles = {
  'pyproject.toml': '[project]\nname = "invented-kettle"\nversion = "0.0.0"\n',
  'tests/test_cups.py':
    'def test_one():\n    assert True\n\n\ndef test_two():\n    assert 2 == 2\n',
  'tests/test_lid.py':
    'import pytest\n\n\n@pytest.mark.skip(reason="no lid")\ndef test_lid():\n    pass\n',
};
const projectPython = process.env['TEMRAX_PYTHON'];

function projectEnvironment(root: string) {
  // Use a separate environment with a regular interpreter. Only reuse the pinned
  // test dependencies of the suite. No install, network access or changes to its Python.
  const venv = join(root, 'project-python');
  execFileSync(
    projectPython!,
    [
      '-I',
      '-c',
      `
import pathlib, site, sys, sysconfig, venv
venv.create(sys.argv[1], symlinks=False, with_pip=False)
folder = next(pathlib.Path(p) for p in site.getsitepackages([sys.argv[1]]) if p.endswith("site-packages"))
(folder / "suite.pth").write_text(sysconfig.get_path("purelib") + "\\n", encoding="utf-8")
`,
      venv,
    ],
    { cwd: root },
  );
  return venv;
}

test(
  'delivery runs the real pytest suite with the project interpreter',
  {
    skip: projectPython === undefined ? 'TEMRAX_PYTHON names no Python with pytest' : false,
  },
  async (t) => {
    const { world, row, hostFor, service, target } = await delivery(t, 'python');
    const host = hostFor([row]);
    const venv = projectEnvironment(world.world.root);
    const exit = await deliverProject(
      {
        ...host,
        environment: { ...host.environment, TEMRAX_PYTHON: undefined, VIRTUAL_ENV: venv },
      },
      target,
    );
    assert.equal(exit, 0, world.world.lines.at(-1));
    assert.deepEqual(
      service.advances().map((x) => [x.variables.base, x.variables.head]),
      [[world.base, world.head]],
    );
  },
);

async function pythonPlan(adapter: StackAdapter) {
  const affected = await adapter.affected(['src/kettle.py']);
  if (affected.outcome !== 'answered') return assert.fail('affected refused');
  const proposed = await adapter.steps(affected.output.groups);
  if (proposed.outcome !== 'answered') return assert.fail('steps refused');
  return { affected: affected.output, entry: proposed.output.steps[0]! };
}

test('the python adapter answers through the supervisor', async (t) => {
  const { adapter } = world(t, pythonFiles);
  const python = adapter('python');
  const described = await python.describe();
  assert.deepEqual(described.outcome === 'answered' && described.output, {
    adapter: 'python',
    adapterVersion: 1,
    pathClasses: ['configuration', 'documentation', 'source', 'test'],
    testKinds: ['pytest'],
    runners: [{ runner: 'pytest', runnerVersion: 1 }],
    riskClasses: [],
    fixed: [],
  });
  const { affected, entry } = await pythonPlan(python);
  assert.deepEqual(affected.groups, [
    { group: 'pytest', members: ['tests/test_cups.py', 'tests/test_lid.py'] },
  ]);
  assert.deepEqual(entry.qualification, { outcome: 'qualified', reason: null });
  assert.equal(entry.step.command.tool, 'python');
  assert.deepEqual(entry.listing?.report, '.temrax/reports/pytest.list.txt');
  // Before the core ran the listing there is no inventory: the start blocks.
  const step = identifyStep(entry.step);
  const inventory = await python.inventory([step]);
  assert.deepEqual(
    inventory.outcome === 'answered' && inventory.output.steps[0]!.outcome,
    'failed',
  );
});

test(
  'the pytest listing and step run through the supervisor with the project Python',
  {
    skip: projectPython === undefined ? 'TEMRAX_PYTHON names no Python with pytest' : false,
  },
  async (t) => {
    const { project, execution, environment, adapter } = world(t, pythonFiles);
    const python = adapter('python');
    const { entry } = await pythonPlan(python);
    const step = identifyStep(entry.step);
    const listing = entry.listing!;
    // What the core does: run the listing with the project's Python and save its stdout.
    const listed = await execution()({
      executable: projectPython!,
      cwd: project,
      args: listing.args,
      env: environment,
      input: '',
    });
    assert.equal(listed.confirmedEnd, true);
    assert.equal(listed.code, 0);
    mkdirSync(join(project, '.temrax', 'reports'), { recursive: true });
    writeFileSync(join(project, listing.report), listed.stdout);
    const inventory = await python.inventory([step], [{ step: step.id, report: listing.report }]);
    assert.deepEqual(inventory.outcome === 'answered' && inventory.output.steps[0], {
      step: step.id,
      outcome: 'listed',
      files: [
        { path: 'tests/test_cups.py', testKind: 'pytest', cases: 2 },
        { path: 'tests/test_lid.py', testKind: 'pytest', cases: 1 },
      ],
    });
    const ran = await execution()({
      executable: projectPython!,
      cwd: project,
      args: step.command.args,
      env: environment,
      input: '',
    });
    assert.equal(ran.confirmedEnd, true);
    const evidence = await python.evidence(step, step.outputs[0]!, ran.code);
    assert.deepEqual(evidence.outcome === 'answered' && evidence.output.cases, {
      total: 3,
      passed: 2,
      failed: 0,
      skipped: 1,
    });
  },
);

test(
  'two first runs with real pytest leave only Python caches, and a red one names its test',
  { skip: projectPython === undefined ? 'TEMRAX_PYTHON names no Python with pytest' : false },
  async (t) => {
    const w = verifyWorld(
      t,
      {
        schemaVersion: 7,
        evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'python' } },
      },
      { ...pythonFiles, '.gitignore': '__pycache__/\n.pytest_cache/\n' },
    );
    const interpreter = join(
      projectEnvironment(w.root),
      process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python',
    );
    const options = ['--repository', w.repository, '--base', w.base, '--git', gitPath()];
    const verify = () => run(['verify', 'run', ...options, '--python', interpreter], w.host);
    for (let i = 0; i < 2; i++) {
      assert.equal(await verify(), 0, w.lines.at(-1));
      assert.equal(w.line().outcome, 'passed');
      assert.equal(w.line().counts.cases, 3);
      assert.match(w.line().green, /^[a-f0-9]{64}$/u);
      const state = execFileSync(
        gitPath(),
        ['-C', w.repository, 'status', '--porcelain', '--ignored'],
        { encoding: 'utf8' },
      );
      assert.doesNotMatch(state, /\?\?|\.temrax/u);
    }
    // A red one names its test, how its message starts and the file with the whole message.
    commitAll(w.repository, {
      'tests/test_spout.py': 'def test_pours():\n    assert 1 == 2, "the spout leaks"\n',
    });
    assert.equal(await verify(), EXIT.domainBlocked, w.lines.at(-1));
    assert.deepEqual(
      [w.line().reason, w.line().hint],
      ['red_evidence', withLeftRunning(cures.redTest)],
    );
    const [{ failed, reasons, details }, ...others] = w.line().failures;
    assert.deepEqual([failed, others], [['tests.test_spout test_pours'], []]);
    assert.deepEqual(
      reasons.map(({ index, name }: { index: number; name: string }) => [index, name]),
      [[0, 'tests.test_spout test_pours']],
    );
    assert.match(reasons[0].reason, /the spout leaks/u);
    assert.match(details, /report-pytest-1\.xml$/u);
    assert.match(readFileSync(details, 'utf8'), /the spout leaks/u);
  },
);

test(
  'V1.115 F4a: python stack sets PYTHONDONTWRITEBYTECODE=1 so child Python subprocesses leave no __pycache__',
  { skip: projectPython === undefined ? 'TEMRAX_PYTHON names no Python with pytest' : false },
  async (t) => {
    const w = verifyWorld(
      t,
      {
        schemaVersion: 7,
        evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'python' } },
      },
      {
        ...pythonFiles,
        '.gitignore': '*.pyc\n.pytest_cache/\n',
        'helper.py': 'VALUE = 42\n',
        'tests/test_subprocess.py': [
          'import os, subprocess, sys',
          'def test_child_does_not_write_pycache():',
          '    assert os.environ.get("PYTHONDONTWRITEBYTECODE") == "1"',
          '    subprocess.run([sys.executable, "-c", "import helper"], check=True)',
          '',
        ].join('\n'),
      },
    );
    const interpreter = join(
      projectEnvironment(w.root),
      process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python',
    );
    for (let i = 0; i < 2; i++) {
      assert.equal(
        await run(
          [
            'verify',
            'run',
            '--repository',
            w.repository,
            '--base',
            w.base,
            '--git',
            gitPath(),
            '--python',
            interpreter,
          ],
          w.host,
        ),
        0,
        w.lines.at(-1),
      );
      assert.equal(w.line().outcome, 'passed');
      assert.equal(w.line().counts.cases, 4);
      const state = execFileSync(
        gitPath(),
        ['-C', w.repository, 'status', '--porcelain', '--ignored'],
        { encoding: 'utf8' },
      );
      assert.doesNotMatch(state, /__pycache__|\?\?|\.temrax/u);
    }
  },
);

test(
  'delivery runs again when a different editable changes the Python path',
  { skip: projectPython === undefined ? 'TEMRAX_PYTHON names no Python with pytest' : false },
  async (t) => {
    const { world, row, hostFor, target } = await delivery(t, 'python', false, {
      configText: projectText({
        required: [],
        gateEffect: 'required',
        extra: { evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'python' } } },
      }),
      files: {
        ...pythonFiles,
        [moduleFile]: 'value = 1\n',
        'tests/test_local.py': readsLocal,
        '.gitignore': '.temrax/\n__pycache__/\n.pytest_cache/\n',
      },
    });
    const host = hostFor([row]);
    const prefix = projectEnvironment(world.world.root);
    const other = join(world.world.root, 'other');
    git(world.work, ['worktree', 'add', '--detach', other, 'HEAD']);
    pointEditable(prefix, other);
    const deliver = async () => {
      await deliverProject(
        {
          ...host,
          environment: { ...host.environment, TEMRAX_PYTHON: undefined, VIRTUAL_ENV: prefix },
        },
        target,
      );
      return JSON.parse(world.world.lines.at(-1)!);
    };
    const first = await deliver();
    assert.match(first.green, /^[a-f0-9]{64}$/u);
    assert.equal((await deliver()).green, first.green);
    writeFileSync(join(other, moduleFile), 'value = 0\n');
    const changed = await deliver();
    assert.match(changed.green, /^[a-f0-9]{64}$/u);
    assert.notEqual(changed.green, first.green);
  },
);

function pointEditable(prefix: string, checkout: string) {
  const lib = join(prefix, process.platform === 'win32' ? 'Lib' : 'lib');
  const version =
    process.platform === 'win32'
      ? ''
      : readdirSync(lib).find((name) => name.startsWith('python3.'))!;
  writeFileSync(join(lib, version, 'site-packages/kettle.pth'), join(checkout, 'src') + '\n');
}

const moduleFile = 'src/invented_kettle/__init__.py';
const readsLocal =
  'def test_value():\n    from invented_kettle import value\n    assert value == 1\n';

for (const temporary of [false, true])
  test(
    'pytest reads the changed source in ' +
      (temporary ? 'the temporary merge checkout' : 'the current checkout'),
    { skip: projectPython === undefined ? 'TEMRAX_PYTHON names no Python with pytest' : false },
    async (t) => {
      const w = verifyWorld(
        t,
        {
          schemaVersion: 7,
          ...(temporary ? teamProject : {}),
          evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'python' } },
        },
        {
          ...pythonFiles,
          [moduleFile]: 'value = 0\n',
          // Confirmation collects tests without running their bodies.
          'tests/test_local.py': temporary
            ? 'from invented_kettle import value\nassert value == 1\n' + readsLocal
            : readsLocal,
          '.gitignore': '__pycache__/\n.pytest_cache/\n',
        },
      );
      const prefix = projectEnvironment(w.root);
      const other = temporary ? w.repository : join(w.root, 'other');
      if (temporary) git(w.repository, ['config', '--local', 'temrax.account', 'toy-owner']);
      else git(w.repository, ['worktree', 'add', '--detach', other, 'HEAD']);
      writeFileSync(join(other, moduleFile), 'value = 1\n');
      pointEditable(prefix, other);
      const host = {
        ...w.host,
        environment: { ...w.host.environment, VIRTUAL_ENV: prefix, TEMRAX_PYTHON: undefined },
      };
      const verify = () =>
        run(
          temporary
            ? [
                'verify',
                'confirm',
                ...w.shared(),
                '--head',
                git(w.repository, ['rev-parse', 'HEAD']),
                ...APPROVE.slice(0, -1),
                'pyproject.toml:1',
              ]
            : ['verify', 'run', '--repository', w.repository, '--base', w.base, '--git', gitPath()],
          host,
        );
      assert.equal(await verify(), EXIT.domainBlocked, w.lines.at(-1));
      assert.equal(
        w.line().reason,
        temporary ? 'inventory_missing' : 'red_evidence',
        w.lines.at(-1),
      );
      assert.equal(w.line().approval, undefined);
      commitAll(w.repository, { [moduleFile]: 'value = 1\n' });
      assert.equal(await verify(), 0, w.lines.at(-1));
      assert.equal(w.line().outcome, temporary ? 'confirmed' : 'passed');
    },
  );

test(
  'generated files of an editable help only when tracked sources agree',
  { skip: projectPython === undefined ? 'TEMRAX_PYTHON names no Python with pytest' : false },
  async (t) => {
    const w = verifyWorld(
      t,
      {
        schemaVersion: 7,
        evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'python' } },
      },
      {
        ...pythonFiles,
        [moduleFile]: '',
        'tests/test_local.py':
          'def test_version():\n    from invented_kettle._version import version\n    assert version == 1\n',
        '.gitignore': '__pycache__/\n.pytest_cache/\n_version.py\n',
      },
    );
    const other = join(w.root, 'other');
    git(w.repository, ['worktree', 'add', '--detach', other, 'HEAD']);
    writeFileSync(join(other, 'src/invented_kettle/_version.py'), 'version = 1\n');
    const prefix = projectEnvironment(w.root);
    pointEditable(prefix, other);
    const host = {
      ...w.host,
      environment: { ...w.host.environment, VIRTUAL_ENV: prefix, TEMRAX_PYTHON: undefined },
    };
    const check = () =>
      run(['verify', 'check', '--repository', w.repository, '--git', gitPath()], host);
    assert.equal(await check(), 0, w.lines.at(-1));
    commitAll(w.repository, { [moduleFile]: 'value = 1\n' });
    assert.equal(await check(), EXIT.domainBlocked, w.lines.at(-1));
    assert.equal(w.line().commands[0].status, 'red', w.lines.at(-1));
  },
);

test(
  'a configured Python command keeps the project path before the local source',
  { skip: projectPython === undefined ? 'TEMRAX_PYTHON names no Python with pytest' : false },
  async (t) => {
    const cfg = configuration(
      [
        command({
          tool: 'python',
          args: ['-m', 'pytest', '--junitxml={reports}/result.xml'],
          reports: [{ files: '{reports}/result.xml' }],
        }),
      ],
      ['PYTHONPATH'],
    );
    const w = verifyWorld(t, cfg, {
      ...pythonFiles,
      [moduleFile]: 'value = 1\n',
      'tests/test_local.py':
        'def test_value():\n    import os, pathlib\n    from invented_kettle import value\n    paths = os.environ["PYTHONPATH"].split(os.pathsep)\n    assert paths[0] == "custom"\n    assert pathlib.Path(paths[1]).samefile("src")\n    assert value == 1\n',
      '.gitignore': '__pycache__/\n.pytest_cache/\n',
    });
    const other = join(w.root, 'other');
    git(w.repository, ['worktree', 'add', '--detach', other, 'HEAD']);
    writeFileSync(join(other, moduleFile), 'value = 0\n');
    const prefix = projectEnvironment(w.root);
    pointEditable(prefix, other);
    const host = {
      ...w.host,
      environment: {
        ...w.host.environment,
        VIRTUAL_ENV: prefix,
        TEMRAX_PYTHON: undefined,
        PYTHONPATH: 'custom',
      },
    };
    assert.equal(
      await run(['verify', 'check', '--repository', w.repository, '--git', gitPath()], host),
      0,
      w.lines.at(-1),
    );
  },
);

test(
  'a configured command keeps local sources for Python children in another working directory',
  { skip: projectPython === undefined ? 'TEMRAX_PYTHON names no Python with pytest' : false },
  async (t) => {
    const cfg = configuration([
      command({
        tool: 'python',
        args: ['-B', '-m', 'pytest', '--junitxml={reports}/result.xml'],
        reports: [{ files: '{reports}/result.xml' }],
      }),
    ]);
    const w = verifyWorld(t, cfg, {
      ...pythonFiles,
      [moduleFile]: 'value = 1\n',
      'src/invented_kettle/__main__.py': 'from . import value\nprint(value)\n',
      'tests/test_children.py': [
        'import subprocess, sys',
        'def test_child(tmp_path):',
        '    from invented_kettle import value',
        '    assert value == 1',
        '    got = subprocess.check_output([sys.executable, "-m", "invented_kettle"], cwd=tmp_path)',
        '    assert got.strip() == b"1"',
      ].join('\n'),
      '.gitignore': '__pycache__/\n.pytest_cache/\n',
    });
    const other = join(w.root, 'other');
    git(w.repository, ['worktree', 'add', '--detach', other, 'HEAD']);
    writeFileSync(join(other, moduleFile), 'value = 0\n');
    const prefix = projectEnvironment(w.root);
    pointEditable(prefix, other);
    const host = {
      ...w.host,
      environment: { ...w.host.environment, VIRTUAL_ENV: prefix, TEMRAX_PYTHON: undefined },
    };
    const args = [
      'verify',
      'run',
      '--repository',
      w.repository,
      '--base',
      w.base,
      '--git',
      gitPath(),
    ];
    assert.equal(await run(args, host), 0, w.lines.at(-1));
  },
);
