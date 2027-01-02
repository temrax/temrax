import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  unlinkSync,
  existsSync,
  chmodSync,
  renameSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, delimiter, join } from 'node:path';
import { test } from 'node:test';
import type { Execution } from '@temrax/supervisor/execution';
import { environmentProfileDigest } from '@temrax/verify';
import { run } from '../src/cli.ts';
import { commandTool } from '../src/commands/adapter.ts';
import { rspecJson } from '../src/commands/formats/rspec-json.ts';
import { UnreadableReport } from '../src/commands/formats/types.ts';
import { programOnPath } from '../src/commands/profile.ts';
import { EXIT } from '../src/outcome.ts';
import type { Preset, PresetAnswer, PresetProject } from '../src/presets/types.ts';
import { checkedPythonEnvironment, resolvePythonEnvironment } from '../src/python-env.ts';
import { installFixturePytest } from './support/conda.ts';
import { git } from './support/gate-world.ts';
import { adapter } from './support/queue-world.ts';
import { command, commandWorld, configuration, runOnce } from './support/test-command.ts';
import { verifyWorld } from './support/verify.ts';
import { gitPath, makeWorld } from './support/world.ts';
import { deliverProject } from './support/deliver-command.ts';
import { setup } from './support/delivery.ts';
import {
  pythonFixture,
  tool,
  bytes,
  setupCase,
  commandPython,
  posixOnly,
} from './support/plan-rows-542.ts';

test('G34 G35 G38–G40: second worktree selects only its own environment or an explicit external choice', async (t) => {
  for (const tool of ['python', 'python3']) {
    const { root, repository, select, bin, home } = await commandPython(t, [tool]);
    const second = join(root, 'second');
    git(repository, ['worktree', 'add', '--quiet', '--detach', second]);
    const missing = { code: 'missing_python' };
    for (const checkout of [repository, second]) {
      const repo = { repository: checkout, git: gitPath() };
      for (const platform of ['win32', 'linux'] as const) {
        assert.throws(
          () => resolvePythonEnvironment(repo, { PATH: bin }, platform, { allowFlagHint: false }),
          (e: Error) => {
            assert.ok('code' in e && e.code === 'missing_python');
            assert.match(
              e.message,
              platform === 'win32' ? /python -m venv \.venv/u : /python3 -m venv \.venv/u,
            );
            assert.doesNotMatch(e.message, /--python|--copies/u);
            return !e.message.includes(root);
          },
        );
      }
    }
    pythonFixture(repository, home, '.venv');
    await assert.rejects(select({}, second), missing);
    const selected = async (env: Record<string, string>) => {
      const profile = await select(env, second);
      const spec = profile.tools.get(commandTool('case0'))!;
      return JSON.parse(spec.args[1]!).start;
    };
    const windows = process.platform === 'win32';
    const activated = join(bin, windows ? tool + '.exe' : tool);
    assert.equal(await selected({ VIRTUAL_ENV: home }), activated);
    installFixturePytest(home);
    assert.equal(await selected({ CONDA_PREFIX: home }), activated);
    if (tool === 'python3') {
      unlinkSync(join(bin, windows ? 'python.exe' : 'python'));
      assert.equal(await selected({ VIRTUAL_ENV: home }), activated);
    }
    pythonFixture(second, home, '.venv');
    assert.deepEqual((await select({}, second)).pythonEnvironments, ['.venv/']);
    assert.equal(
      await selected({}),
      join(second, '.venv', windows ? 'Scripts/python.exe' : 'bin/python'),
    );
  }
});

test('G05–G08: personal, partial, staged and self-excluding ignore rules do not count', (t) => {
  for (const rule of [
    'none',
    'partial',
    'sibling',
    'untracked',
    'staged',
    'personal',
    'info',
    'self',
    'nested',
  ]) {
    const committed =
      rule === 'partial'
        ? '.venv/bin/\n.venv/Scripts/\n'
        : rule === 'sibling'
          ? '.venv-other/\n'
          : rule === 'nested'
            ? '.venv/\n'
            : '';
    const w = makeWorld(t, {
      candidateFiles: {
        'service/test.py': '',
        ...(committed ? { 'service/.gitignore': committed } : {}),
      },
    });
    const dir = join(w.repository, 'service/.venv');
    pythonFixture(w.repository, join(w.root, 'external'), 'service/.venv');
    const ignore = join(w.repository, 'service/.gitignore');
    if (rule === 'untracked' || rule === 'staged') writeFileSync(ignore, '.venv/\n');
    if (rule === 'staged') git(w.repository, ['add', 'service/.gitignore']);
    if (rule === 'personal')
      git(w.repository, ['config', '--local', 'core.excludesFile', w.file('ignores', '.venv/\n')]);
    if (rule === 'info') writeFileSync(join(w.repository, '.git/info/exclude'), '.venv/\n');
    if (rule === 'self' || rule === 'nested') writeFileSync(join(dir, '.gitignore'), '*\n');
    const read = () =>
      resolvePythonEnvironment(
        { repository: w.repository, git: gitPath() },
        { VIRTUAL_ENV: dir },
        process.platform,
      );
    if (rule === 'nested') assert.equal(read().projectEnvironment, 'service/.venv/');
    else assert.throws(read, { code: 'python_env_unignored' }, rule);
  }
});

test(
  'G09 G10 G14 G17: require ordinary folders and configuration and a working external launcher target',
  posixOnly,
  (t) => {
    const w = makeWorld(t, { candidateFiles: { '.gitignore': '.venv/\nservice/\n' } });
    const dir = join(w.repository, '.venv');
    const home = join(w.root, 'external');
    pythonFixture(w.repository, home, '.venv');
    const cfg = join(dir, 'pyvenv.cfg');
    const bin = join(dir, 'bin');
    const program = join(bin, 'python');
    const interpreter = join(home, 'python');
    const read = (folder = dir) =>
      resolvePythonEnvironment(
        { repository: w.repository, git: gitPath() },
        { VIRTUAL_ENV: folder },
        process.platform,
      );
    const invalid = { code: 'python_env_invalid' };
    const valid = () => assert.equal(read().projectEnvironment, '.venv/');
    valid();
    for (const path of [dir, bin, cfg]) {
      const original = path + '.original';
      renameSync(path, original);
      symlinkSync(original, path);
      assert.throws(() => read(), invalid);
      unlinkSync(path);
      renameSync(original, path);
      valid();
    }
    symlinkSync(w.repository, join(w.repository, 'service'), 'dir');
    assert.throws(() => read(join(w.repository, 'service/.venv')), invalid);
    renameSync(cfg, cfg + '.saved');
    symlinkSync(cfg + '.missing', cfg);
    assert.throws(() => read(), invalid);
    unlinkSync(cfg);
    renameSync(cfg + '.saved', cfg);
    unlinkSync(program);
    symlinkSync(interpreter, program);
    assert.throws(() => read(), invalid);
    writeFileSync(interpreter, 'test', { mode: 0o644 });
    assert.throws(() => read(), invalid);
    chmodSync(interpreter, 0o755);
    valid();
    unlinkSync(program);
    symlinkSync(program, program);
    assert.throws(() => read(), invalid);
    unlinkSync(program);
    const internal = join(w.repository, 'other-python');
    writeFileSync(internal, 'test', { mode: 0o755 });
    symlinkSync(internal, program);
    assert.throws(() => read(), { code: 'python_env_unsafe_home' });
  },
);

test('G42: select only an external path for Python, Node and ordinary programs', async (t) => {
  for (const toolName of ['python', 'python3', 'node', 'ordinary']) {
    const { root, repository, select } = await commandPython(t, [toolName]);
    const folder = join(repository, 'bin');
    const outside = join(root, 'outside');
    const name = process.platform === 'win32' ? toolName + '.exe' : toolName;
    for (const dir of [folder, outside]) {
      mkdirSync(dir);
      writeFileSync(join(dir, name), 'test', { mode: 0o755 });
    }
    const mixed = [folder, outside].join(delimiter);
    assert.equal(programOnPath(process.platform, folder, toolName, repository), null);
    assert.equal(
      programOnPath(process.platform, mixed, toolName, repository)?.found,
      join(outside, name),
    );
    const profile = await select({ PATH: mixed });
    assert.equal(
      JSON.parse(profile.tools.get(commandTool('case0'))!.args[1]!).start,
      join(outside, name),
    );
    if (toolName === 'ordinary')
      await assert.rejects(select({ PATH: folder }), { stop: 'tool_missing' });
  }
});

test('N01: the three optional preset fields have their declared types', () => {
  type Answer = Exclude<PresetAnswer, string>;
  const exact = <A, B>(ok: [A, B] extends [B, A] ? true : false) => assert.equal(ok, true);
  exact<Pick<Answer, 'notes' | 'testFiles'>, { notes?: readonly string[]; testFiles?: number }>(
    true,
  );
  exact<
    Pick<Preset, 'refusedTestFiles'>,
    { refusedTestFiles?: (project: PresetProject) => number }
  >(true);
  const bare: Preset = {
    title: 'plain',
    markers: [],
    commands: () => ({ commands: [], environment: [] }),
  };
  const extra: Preset = {
    ...bare,
    commands: () => ({ commands: [], environment: [], notes: ['note'] as const, testFiles: 0 }),
    refusedTestFiles: (p) => p.paths.length,
  };
  assert.equal(extra.refusedTestFiles?.({ paths: [], read: () => null }), 0);
});

test('RS01 RS03–RS05: exact small report counts through the adapter at exit zero', async (t) => {
  const sample = (file: string) =>
    JSON.parse(
      readFileSync(
        join(import.meta.dirname, 'fixtures', 'reports', 'ruby', 'rspec-' + file + '.json'),
        'utf8',
      ),
    ).examples;
  const [first, second] = sample('green');
  const [pending, other] = sample('all-pending');
  const failure = sample('red-failure').find((x: { status: string }) => x.status === 'failed');
  const [fixed] = sample('fixed-pending');
  const path = '{reports}/rspec.json';
  for (const [examples, passed, failed, skipped, outside] of [
    [[first, second], 2, 0, 0, 0],
    [[first, pending], 1, 0, 1, 0],
    [[failure], 0, 1, 0, 0],
    [[fixed], 0, 1, 0, 0],
    [[], 0, 0, 0, 1],
    [[first], 1, 0, 0, 1],
    [[], 0, 0, 0, 0],
    [[pending, other], 0, 0, 2, 0],
  ] as const) {
    const report = bytes({
      examples,
      summary: {
        example_count: examples.length,
        failure_count: failed,
        pending_count: skipped,
        errors_outside_of_examples_count: outside,
      },
    });
    assert.deepEqual(
      rspecJson(report).map((c) => c.id),
      [
        ...examples.map((e) => e.full_description),
        ...(outside ? ['(errors outside of examples)'] : []),
      ],
    );
    const result = await runOnce(t, command({ format: 'rspec-json', reports: [{ files: path }] }), {
      'plan.json': JSON.stringify({ write: { [path]: report.toString() } }),
    });
    assert.equal(result.exit, 0);
    assert.deepEqual(
      result.evidence,
      passed + failed + outside
        ? { total: examples.length + outside, passed, failed: failed + outside, skipped }
        : 'tool_failed',
    );
  }
});

test('RS11: initialize a reader and verify the resulting command configuration', async (t) => {
  const path = '{reports}/rspec.json';
  const w = setupCase(t, { 'README.md': 'example' });
  const start = (format: string) =>
    w.start(
      '--test-command',
      'node tool.mjs plan.json {reports}',
      '--test-reports',
      path,
      '--test-format',
      format,
    );
  for (const invalid of ['__proto__', 'constructor', 'toString', 'unknown'])
    assert.equal((await start(invalid)).refusal, 'invalid_option');
  assert.equal((await start('rspec-json')).exit, EXIT.passed);
  const report = readFileSync(
    join(import.meta.dirname, 'fixtures', 'reports', 'ruby', 'rspec-green.json'),
    'utf8',
  );
  const result = await commandWorld(
    t,
    { 'plan.json': JSON.stringify({ write: { [path]: report } }) },
    JSON.parse(w.config()),
  ).verify();
  assert.equal(result.exit, EXIT.passed, JSON.stringify(result.line));
  assert.ok(result.line.green);
});

test('G43: local Python refusals retain their code in verification and delivery', async (t) => {
  const { world, row, target, hostFor, service } = await setup(t, 'python');
  const root = world.work;
  const host = hostFor([row]);
  const check = async (code: string, folder?: string) => {
    const h = {
      ...host,
      environment: {
        ...host.environment,
        TEMRAX_PYTHON: undefined,
        VIRTUAL_ENV: folder ? join(root, folder) : undefined,
      },
    };
    const exit = await run(
      ['verify', 'plan', '--repository', root, '--base', row.base, '--git', gitPath()],
      h,
    );
    const result = world.last();
    assert.equal(exit, EXIT.refused, JSON.stringify(result));
    assert.equal(result.refusal, code, JSON.stringify(result));
    assert.ok(!result.message.includes(root));
    await assert.rejects(deliverProject(h, target), (error: unknown) => {
      assert.ok(error instanceof Error && 'code' in error);
      assert.equal(error.code, code, error.message);
      assert.doesNotMatch(error.message, /--python|--copies/u);
      assert.ok(!error.message.includes(root));
      return true;
    });
    assert.deepEqual(service.advances(), []);
  };
  await check('missing_python');
  await check('python_env_tracked', 'tests');
  const dir = '.pytest_cache';
  const home = join(world.world.root, 'external');
  pythonFixture(root, home, dir);
  const cfg = join(root, dir, 'pyvenv.cfg');
  writeFileSync(cfg, 'home = relative\n');
  await check('python_env_invalid');
  writeFileSync(cfg, 'home = ' + root + '\n');
  await check('python_env_unsafe_home');
  writeFileSync(cfg, 'home = ' + home + '\n');
  pythonFixture(root, home, '__pycache__');
  await check('python_env_ambiguous');
  pythonFixture(root, home, '.venv');
  await check('python_env_unignored', '.venv');
});
test('RS05: empty and pending-only reports block verification with no results', async (t) => {
  const path = '{reports}/rspec.json';
  for (const n of [0, 2]) {
    const report = JSON.stringify({
      examples: Array.from({ length: n }, (_, i) => ({ id: 'pending' + i, status: 'pending' })),
      summary: {
        example_count: n,
        failure_count: 0,
        pending_count: n,
        errors_outside_of_examples_count: 0,
      },
    });
    const cfg = configuration([command({ format: 'rspec-json', reports: [{ files: path }] })]);
    const result = await commandWorld(
      t,
      { 'plan.json': JSON.stringify({ write: { [path]: report } }) },
      cfg,
    ).verify();
    assert.equal(result.exit, EXIT.domainBlocked, JSON.stringify(result.line));
    assert.equal(result.line.reason, 'no_results');
    assert.equal(result.line.green, null);
  }
});
test(
  'G31: project launcher, configuration and resolved bytes bind both local profiles',
  posixOnly,
  async (t) => {
    const { repository, home, select, bin } = await commandPython(t, ['python', 'python3']);
    pythonFixture(repository, home, '.venv');
    const cfg = join(repository, '.venv', 'pyvenv.cfg');
    const program = join(repository, '.venv', 'bin', 'python');
    const external = join(bin, 'python');
    const alternate = join(bin, 'python3');
    unlinkSync(program);
    symlinkSync(external, program);
    const chosen = resolvePythonEnvironment({ repository, git: gitPath() }, {}, process.platform);
    const built = new Map([
      ['python', { executable: chosen.executable, args: [], files: chosen.files }],
    ]);
    const commands = (await select()).tools;
    for (const tools of [built, commands]) {
      const digest = () => environmentProfileDigest({}, tools);
      const original = digest();
      for (const file of [cfg, external]) {
        const initial = readFileSync(file);
        writeFileSync(file, Buffer.concat([initial, Buffer.from('\n')]));
        assert.notEqual(digest(), original);
        writeFileSync(file, initial);
        assert.equal(digest(), original);
      }
      unlinkSync(program);
      symlinkSync(alternate, program);
      assert.notEqual(digest(), original);
      unlinkSync(program);
      symlinkSync(external, program);
      assert.equal(digest(), original);
    }
  },
);

test('G32: a fresh verification imports changed code from an ignored environment', async (t) => {
  const runner = command({
    tool: 'python',
    args: ['-B', 'check.py', '{reports}'],
    reports: [{ files: '{reports}/r.xml' }],
  });
  const w = commandWorld(
    t,
    {
      '.gitignore': '.venv/\n.temrax/\n',
      'check.py': [
        'from pathlib import Path',
        'import sys, local_example',
        'error = "" if local_example.value == 1 else "<failure/>"',
        'report = f\'<testsuite name="sum"><testcase name="one">{error}</testcase></testsuite>\'',
        '(Path(sys.argv[1]) / "r.xml").write_text(report)',
      ].join('\n'),
    },
    configuration([runner]),
  );
  const python = resolveHostPython(w.repository);
  assert.ok(python !== null, 'G32 requires an external Python 3 executable');
  const root = join(w.repository, '.venv');
  execFileSync(python, ['-I', '-m', 'venv', '--without-pip', '--copies', root]);
  const program = join(root, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  const site = execFileSync(
    program,
    ['-I', '-c', 'import sysconfig; print(sysconfig.get_path("purelib"))'],
    { encoding: 'utf8' },
  ).trim();
  assert.ok(site.startsWith(root + (process.platform === 'win32' ? '\\' : '/')));
  const file = join(site, 'local_example.py');
  const before = [readFileSync(program), readFileSync(join(root, 'pyvenv.cfg'))];
  for (const value of [1, 2]) {
    writeFileSync(file, 'value = ' + value + '\n');
    const result = await w.verify({ TEMRAX_PYTHON: '', VIRTUAL_ENV: '', CONDA_PREFIX: '' });
    assert.equal(
      result.exit,
      value === 1 ? EXIT.passed : EXIT.domainBlocked,
      JSON.stringify(result.line),
    );
    assert.equal(result.line.reason, value === 1 ? null : 'red_evidence');
    assert.equal(result.line.pythonEnvironment, '.venv/');
    assert.deepEqual([readFileSync(program), readFileSync(join(root, 'pyvenv.cfg'))], before);
    assert.equal(git(w.repository, ['ls-files', '--', '.venv']), '');
  }
});

function resolveHostPython(repository: string): string | null {
  const pathEnv = process.env['PATH'] ?? '';
  const names =
    process.platform === 'win32' ? ['python3.exe', 'python.exe'] : ['python3', 'python'];
  const raw: string[] = [];
  if (process.env['TEMRAX_PYTHON']) raw.push(process.env['TEMRAX_PYTHON']);
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) raw.push(candidate);
    }
  }
  const tried = new Set<string>();
  for (const entry of raw) {
    if (process.platform === 'win32' && /\\WindowsApps\\/iu.test(entry)) continue;
    const forms = [entry];
    try {
      const real = realpathSync.native(entry);
      if (real !== entry) forms.push(real);
    } catch {
      continue;
    }
    for (const candidate of forms) {
      if (tried.has(candidate)) continue;
      tried.add(candidate);
      try {
        checkedPythonEnvironment(repository, candidate, process.platform);
        const probe = execFileSync(candidate, ['-B', '-c', 'print("ok")'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
        if (probe.trim() === 'ok') return candidate;
      } catch {
        // Try next interpreter candidate.
      }
    }
  }
  return null;
}

test('A07: verify run emits cures.foreignCase hint on unlisted pytest case and passes on matching twin', async (t) => {
  const makeFakePytest = (xml: string) =>
    [
      'import pathlib, sys',
      'if "--collect-only" in sys.argv:',
      '    print("tests/test_a.py::test_listed\\n\\n1 test collected in 0.01s")',
      '    sys.exit(0)',
      'for arg in sys.argv[1:]:',
      '    if arg.startswith("--junitxml="):',
      '        out = pathlib.Path(arg.split("=", 1)[1])',
      '        out.parent.mkdir(parents=True, exist_ok=True)',
      `        out.write_text(${JSON.stringify(xml)}, encoding="utf-8")`,
      '        sys.exit(0)',
      'sys.exit(1)',
      '',
    ].join('\n');

  const foreignXml =
    '<?xml version="1.0" encoding="utf-8"?><testsuites><testsuite name="pytest" tests="2" errors="0" failures="0" skipped="0">' +
    '<testcase classname="tests.test_a" name="test_unexpected[&lt;object object at 0x7f123456&gt;]" time="0.001" />' +
    '<testcase classname="tests.test_a" name="test_second" time="0.001" />' +
    '</testsuite></testsuites>';
  const matchingXml =
    '<?xml version="1.0" encoding="utf-8"?><testsuites><testsuite name="pytest" tests="1" errors="0" failures="0" skipped="0">' +
    '<testcase classname="tests.test_a" name="test_listed" time="0.001" />' +
    '</testsuite></testsuites>';

  const runCase = async (xml: string) => {
    const w = verifyWorld(
      t,
      {
        schemaVersion: 7,
        evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'python' } },
        mergeGovernance: { gate: { effectLevel: 'required' } },
      },
      {
        'tests/test_a.py': 'def test_listed():\n    assert True\n',
        'pytest/__init__.py': '',
        'pytest/__main__.py': makeFakePytest(xml),
      },
    );
    const pythonExe = resolveHostPython(w.repository);
    assert.ok(pythonExe !== null, 'A07 requires an external Python 3 executable');
    const host = {
      ...w.host,
      environment: {
        ...w.host.environment,
        TEMRAX_PYTHON: pythonExe,
        VIRTUAL_ENV: undefined,
        CONDA_PREFIX: undefined,
      },
    };
    const exit = await run(['verify', 'run', ...w.shared()], host);
    return { exit, line: w.line(), root: w.root, repository: w.repository };
  };

  // Refusal: pytest reports cases absent from the listing -> blocked with no_results and cures.foreignCase hint.
  const foreign = await runCase(foreignXml);
  assert.equal(foreign.exit, EXIT.domainBlocked, JSON.stringify(foreign.line));
  assert.equal(foreign.line.outcome, 'blocked');
  assert.equal(foreign.line.reason, 'no_results');
  assert.equal(foreign.line.green, null);
  assert.equal(
    foreign.line.hint,
    'Tests ran, but their names were not in the listing, starting with "tests.test_a test_unexpected[<object object>]". Containers or background services that the tests started may still be running; Temrax does not end them.',
  );
  assert.equal(foreign.line.hint.includes(foreign.root), false);
  assert.equal(foreign.line.hint.includes(foreign.repository), false);

  // Matching valid twin: listed case passes with green digest and no foreignCase hint.
  const valid = await runCase(matchingXml);
  assert.equal(valid.exit, EXIT.passed, JSON.stringify(valid.line));
  assert.equal(valid.line.outcome, 'passed');
  assert.equal(valid.line.reason, null);
  assert.match(valid.line.green, /^[a-f0-9]{64}$/u);
  assert.equal(valid.line.hint, undefined);
});

test('VE-3: local venv symlink chain wholly inside bin passes while a hop through another checkout folder refuses', (t) => {
  const w = makeWorld(t, { candidateFiles: { '.gitignore': '.venv/\nother/\n' } });
  const home = join(w.root, 'external-python-home');
  mkdirSync(home, { recursive: true });
  const baseExe = join(home, process.platform === 'win32' ? 'python.exe' : 'python3');
  writeFileSync(baseExe, '#!/bin/sh\necho base\n', { mode: 0o755 });

  const venvDir = join(w.repository, '.venv');
  const binDir = join(venvDir, process.platform === 'win32' ? 'Scripts' : 'bin');
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(venvDir, 'pyvenv.cfg'), `home = ${home}\n`);

  const linkMid = join(binDir, process.platform === 'win32' ? 'python3.exe' : 'python3');
  const linkEntry = join(binDir, process.platform === 'win32' ? 'python.exe' : 'python');
  try {
    symlinkSync(baseExe, linkMid, 'file');
    symlinkSync(linkMid, linkEntry, 'file');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') {
      t.skip('host does not allow creating file symlinks');
      return;
    }
    throw error;
  }

  // Valid twin: two-link chain wholly inside .venv/bin ending strictly outside the checkout passes.
  const ok = resolvePythonEnvironment(
    { repository: w.repository, git: gitPath() },
    { VIRTUAL_ENV: venvDir },
    process.platform,
  );
  assert.equal(ok.projectEnvironment, '.venv/');
  assert.equal(ok.executable, linkEntry);

  // Refusal: intermediate link hop leaves .venv/bin into another checkout folder before ending outside.
  const otherDir = join(w.repository, 'other');
  mkdirSync(otherDir, { recursive: true });
  const checkoutHop = join(otherDir, 'shim');
  symlinkSync(baseExe, checkoutHop, 'file');
  unlinkSync(linkEntry);
  symlinkSync(checkoutHop, linkEntry, 'file');
  assert.throws(
    () =>
      resolvePythonEnvironment(
        { repository: w.repository, git: gitPath() },
        { VIRTUAL_ENV: venvDir },
        process.platform,
      ),
    { code: 'python_env_unsafe_home' },
  );
});

test('PY-5: automatic verify run with a bad external Python link refuses missing_python and starts nothing', async (t) => {
  const w = verifyWorld(
    t,
    {
      schemaVersion: 7,
      evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'python' } },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    },
    { 'tests/test_a.py': 'def test_ok():\n    assert True\n' },
  );
  const extVenv = join(w.root, 'bad-ext-venv');
  const extBin = join(extVenv, process.platform === 'win32' ? 'Scripts' : 'bin');
  const extHome = join(w.root, 'ext-home');
  mkdirSync(extBin, { recursive: true });
  mkdirSync(extHome, { recursive: true });
  const extTarget = join(extHome, process.platform === 'win32' ? 'python.exe' : 'python3');
  writeFileSync(extTarget, '#!/bin/sh\necho base\n', { mode: 0o755 });
  const extLauncher = join(extBin, process.platform === 'win32' ? 'python.exe' : 'python');
  try {
    symlinkSync(extTarget, extLauncher, 'file');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') {
      writeFileSync(extLauncher, 'regular-launcher\n', { mode: 0o755 });
    } else {
      throw error;
    }
  }
  // Point pyvenv.cfg home inside the checkout so automatic selection must refuse fail-closed.
  writeFileSync(join(extVenv, 'pyvenv.cfg'), `home = ${w.repository}\n`);

  let dispatches = 0;
  const host = {
    ...w.host,
    environment: {
      ...w.host.environment,
      VIRTUAL_ENV: extVenv,
      TEMRAX_PYTHON: undefined,
      CONDA_PREFIX: undefined,
    },
    execution: (slot: string): Execution => {
      if (basename(slot) === 'adapter') return adapter;
      return async () => {
        dispatches += 1;
        assert.fail('automatic verify must not dispatch any command on a bad external Python');
      };
    },
  };
  const exit = await run(['verify', 'run', ...w.shared()], host);
  const line = w.line();
  assert.equal(dispatches, 0);
  assert.equal(exit, EXIT.refused, JSON.stringify(line));
  assert.equal(line.refusal, 'missing_python');
  assert.match(
    line.message,
    process.platform === 'win32' ? /python -m venv \.venv/u : /python3 -m venv \.venv/u,
  );
  assert.equal(line.message.includes(w.root), false);
  assert.equal(line.message.includes(w.repository), false);
});

test('TRX-5 + J-2: completed empty TRX and all-skipped Jest 30 reports block verify with no_results, never green', async (t) => {
  const emptyTrx =
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<TestRun xmlns="http://microsoft.com/schemas/VisualStudio/TeamTest/2010">' +
    '<ResultSummary outcome="Completed">' +
    '<Counters total="0" executed="0" passed="0" failed="0" error="0" timeout="0" aborted="0" inconclusive="0" notExecuted="0" />' +
    '</ResultSummary></TestRun>';
  const trxPath = '{reports}/empty.trx';
  const trxCfg = configuration([command({ format: 'trx', reports: [{ files: trxPath }] })]);
  const trxResult = await commandWorld(
    t,
    { 'plan.json': JSON.stringify({ write: { [trxPath]: emptyTrx } }) },
    trxCfg,
  ).verify();
  assert.equal(trxResult.exit, EXIT.domainBlocked, JSON.stringify(trxResult.line));
  assert.equal(trxResult.line.reason, 'no_results');
  assert.equal(trxResult.line.green, null);

  const allSkippedJest = JSON.stringify({
    success: true,
    numTotalTestSuites: 1,
    numPassedTestSuites: 0,
    numFailedTestSuites: 0,
    numPendingTestSuites: 1,
    numRuntimeErrorTestSuites: 0,
    numTotalTests: 0,
    numPassedTests: 0,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    wasInterrupted: false,
    testResults: [
      {
        name: 'only-skipped.test.js',
        status: 'skipped',
        assertionResults: [
          {
            ancestorTitles: [],
            title: 'pending-case',
            status: 'pending',
            invocations: 0,
            retryReasons: [],
            failureMessages: [],
          },
          {
            ancestorTitles: [],
            title: 'skipped-case',
            status: 'skipped',
            invocations: 0,
            retryReasons: [],
            failureMessages: [],
          },
        ],
      },
    ],
  });
  const jestPath = '{reports}/jest.json';
  const jestCfg = configuration([command({ format: 'jest-json', reports: [{ files: jestPath }] })]);
  const jestResult = await commandWorld(
    t,
    { 'plan.json': JSON.stringify({ write: { [jestPath]: allSkippedJest } }) },
    jestCfg,
  ).verify();
  assert.equal(jestResult.exit, EXIT.domainBlocked, JSON.stringify(jestResult.line));
  assert.equal(jestResult.line.reason, 'no_results');
  assert.equal(jestResult.line.green, null);
});

test('EA-5: real RSpec failed report refuses when any summary count disagrees with examples', () => {
  const realFailed = JSON.parse(
    readFileSync(
      join(import.meta.dirname, 'fixtures', 'reports', 'ruby', 'rspec-red-failure.json'),
      'utf8',
    ),
  ) as {
    examples: unknown[];
    summary: {
      example_count: number;
      failure_count: number;
      pending_count: number;
      errors_outside_of_examples_count: number;
    };
  };
  // Control: untouched real failed fixture parses 4 passed + 1 failed.
  const intact = rspecJson(Buffer.from(JSON.stringify(realFailed)));
  assert.equal(intact.filter((entry) => entry.outcome === 'passed').length, 4);
  assert.equal(intact.filter((entry) => entry.outcome === 'failed').length, 1);

  for (const patch of [
    { example_count: realFailed.summary.example_count + 1 },
    { example_count: realFailed.summary.example_count - 1 },
    { failure_count: 0 },
    { failure_count: 2 },
    { pending_count: 1 },
  ]) {
    const mutated = { ...realFailed, summary: { ...realFailed.summary, ...patch } };
    assert.throws(
      () => rspecJson(Buffer.from(JSON.stringify(mutated))),
      UnreadableReport,
      JSON.stringify(patch),
    );
  }
});
