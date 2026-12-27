import assert from 'node:assert/strict';
import fs, {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { findPytestFiles } from '@temrax/runner-pytest';
import { run } from '../src/cli.ts';
import { commandWords } from '../src/commands/command-line.ts';
import { COMMAND_OPTIONS, namedCommands, recognizedCommands } from '../src/commands/setup.ts';
import { processHost } from '../src/host.ts';
import { parseOptions } from '../src/options.ts';
import { EXIT } from '../src/outcome.ts';
import { commands as dotnet } from '../src/presets/dotnet.ts';
import { inFolder } from '../src/presets/index.ts';
import { commands as javascript } from '../src/presets/javascript.ts';
import { readManifest } from '../src/presets/javascript-project.ts';
import { followScriptHop } from '../src/presets/javascript-scripts.ts';
import { commands as python } from '../src/presets/python.ts';
import { pythonInProjectVenvNote } from '../src/python-init-note.ts';

function directory(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-init-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('mixed setup includes mixed-case pytest modules', (t) => {
  const root = directory(t);
  const files = {
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'sum.test.js': '',
    'pytest.ini': '[pytest]\n',
  };
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
  mkdirSync(join(root, 'suite'));
  const paths = Object.keys(files);
  const commands = (file: string) =>
    recognizedCommands(root, [...paths, file].sort(), null).setup?.commands;
  const expected = commands('suite/test_sum.py');
  assert.deepEqual(
    expected?.map((cmd) => cmd.tool),
    ['npm', 'python'],
  );
  for (const file of ['suite/Test_sum.py', 'suite/Sum_TEST.PY']) {
    writeFileSync(join(root, file), '');
    const found = findPytestFiles(root);
    assert.ok(found.outcome === 'found' && found.files.includes(file));
    assert.deepEqual(commands(file), expected, file);
  }
  assert.deepEqual(
    commands('suite/contest_sum.py')?.map((cmd) => cmd.tool),
    ['npm'],
  );
});

test('Windows venv advice uses py.exe when python is absent', (t) => {
  const bin = directory(t);
  const root = join(bin, 'project');
  mkdirSync(root);
  const note = (environment: Record<string, string> = { PATH: [root, bin].join(delimiter) }) =>
    pythonInProjectVenvNote(
      {
        platform: 'win32',
        environment: { ...environment, VIRTUAL_ENV: join(root, '.venv') },
      },
      root,
      'python',
      [],
    ) ?? '';
  writeFileSync(join(root, 'python.exe'), '', { mode: 0o755 });
  writeFileSync(join(bin, 'py.exe'), '', { mode: 0o755 });
  const launcher = note();
  assert.match(launcher, /"py -m venv --copies \.\.\\venv"/u);
  assert.doesNotMatch(launcher, /python -m/iu);
  assert.equal(note({ Path: bin }), launcher);
  assert.doesNotMatch(note({ PATH: bin, Path: root }), / -m venv/u);
  assert.match(note({}), /python is on PATH/u);
  writeFileSync(join(bin, 'python.exe'), '', { mode: 0o755 });
  assert.match(note(), /"python -m venv --copies \.\.\\venv"/u);
  rmSync(join(bin, 'py.exe'));
  rmSync(join(bin, 'python.exe'));
  assert.match(note(), /outside this checkout/u);
  assert.doesNotMatch(note(), / -m venv/u);
});

function project(files: Readonly<Record<string, string>>) {
  return { paths: Object.keys(files).sort(), read: (path: string) => files[path] ?? null };
}

test('setup selects only configured pytest filename patterns and explains the selection', () => {
  for (const [file, text] of [
    ['pytest.ini', '[pytest]\npython_files = check_*.py'],
    ['pyproject.toml', '[tool.pytest.ini_options]\npython_files = ["check_*.py"]'],
    ['setup.cfg', '[tool:pytest]\npython_files = check_*.py'],
  ] as const) {
    const answer = python(project({ [file]: text, 'check_sum.py': '' }));
    assert.ok(typeof answer !== 'string');
    assert.deepEqual(answer.commands, [
      {
        name: 'python',
        tool: 'python',
        args: [
          '-B',
          '-m',
          'pytest',
          '-o',
          'cache_dir={reports}/pytest-cache',
          '--junitxml={reports}/pytest.xml',
        ],
        format: 'junit-xml',
        reports: [{ files: '{reports}/pytest.xml' }],
      },
    ]);
    assert.equal(answer.testFiles, 1);
    assert.equal(answer.keepAdapter, false);
    assert.equal(answer.notRun, undefined);
    assert.deepEqual(answer.notes, [
      'Pytest selects tests using the configured python_files patterns. Run Temrax with an external Python virtual environment activated (outside the checkout) so "python" resolves to it on PATH.',
    ]);
    const excluded = python(project({ [file]: text, 'test_sum.py': '' }));
    assert.ok(typeof excluded !== 'string');
    assert.deepEqual(excluded.commands, []);
    assert.equal(excluded.testFiles, 0);
  }
  const unrelated = '[tool.other]\npython_files = ["*.py"]\n[tool.pytest]\n# python_files = []';
  const answer = python(project({ 'pyproject.toml': unrelated, 'sum.py': '' }));
  assert.ok(typeof answer !== 'string' && !answer.notRun);
});

test('quoted Windows paths select only the CI project', () => {
  const sdk = readFileSync(
    new URL('./fixtures/reports/dotnet/xunit.csproj', import.meta.url),
    'utf8',
  );
  const plan = (target: string) =>
    dotnet(
      project({
        'src/Unit Tests/Unit.csproj': sdk,
        'src/Integration/Other.csproj': sdk,
        '.github/workflows/tests.yml': [
          'jobs:',
          '  test:',
          '    runs-on: windows-latest',
          '    steps:',
          '      - shell: pwsh',
          `        run: dotnet test ${target} --no-restore`,
        ].join('\n'),
      }),
    );
  const expected = plan('"./src/Unit Tests/Unit.csproj"');
  assert.ok(typeof expected !== 'string');
  assert.deepEqual(
    expected.commands.map((cmd) => cmd.args?.[1]),
    ['./src/Unit Tests/Unit.csproj'],
  );
  assert.equal(expected.notRun?.[0]?.folder, 'src/Integration');
  assert.deepEqual(plan(String.raw`".\src\Unit Tests\Unit.csproj"`), expected);
  assert.deepEqual(plan(String.raw`--project="src\Unit Tests"`), expected);
  assert.deepEqual(plan(String.raw`".\src\Unit Tests\"`), expected);
  assert.deepEqual(plan(String.raw`".\src\$project"`), plan(''));
});

test('classic .NET wrapper advice matches the test folder', () => {
  const classic =
    '<Project><PropertyGroup><TargetFrameworkVersion>v4.8</TargetFrameworkVersion></PropertyGroup>' +
    '<ItemGroup><Reference Include="nunit.framework" /></ItemGroup></Project>';
  const refusal = dotnet(project({ 'Old.csproj': classic }));
  assert.ok(typeof refusal === 'string');
  for (const folder of ['My Tests', '.']) {
    const message = inFolder(refusal, folder);
    assert.match(message, /Commit test-framework\.cmd in the test folder.*root if none/u);
    const example = message.split('temrax init ')[1]!;
    const options = parseOptions(commandWords(example)!, COMMAND_OPTIONS);
    const wrapper = folder === '.' ? 'test-framework.cmd' : folder + '/test-framework.cmd';
    const projectFile = folder === '.' ? 'Old.csproj' : folder + '/Old.csproj';
    const replay = (path: string) =>
      namedCommands(options, { committed: true, paths: [projectFile, path] });
    assert.deepEqual(replay(wrapper)?.commands[0]?.wrapper, [wrapper]);
    if (folder !== '.') assert.throws(() => replay('test-framework.cmd'), /test-framework.cmd/u);
  }
});

test('the JavaScript preset can parse one leading BOM in package.json', () => {
  const text = JSON.stringify({ scripts: { test: 'node --test' } });
  const plan = (manifest: string) =>
    javascript(project({ 'package.json': manifest, 'sum.test.js': '' }));
  const plain = plan(text);
  assert.ok(typeof plain !== 'string' && plain.commands.length > 0);
  assert.deepEqual(plan('\uFEFF' + text), plain);
  assert.deepEqual(
    readManifest(() => '\uFEFF' + text, 'ui/package.json'),
    JSON.parse(text),
  );
  for (const invalid of ['\uFEFF{', '\uFEFF\uFEFF' + text, ' \uFEFF' + text]) {
    assert.match(String(plan(invalid)), /unreadable/u);
  }
  assert.equal(
    readManifest(() => '\uFEFF' + text, 'turbo.json'),
    null,
  );
});

for (const manager of ['npm', 'pnpm']) {
  test(`${manager}.cmd follows the same Jest script`, () => {
    const plan = (tool: string) =>
      javascript(
        project({
          'package.json': JSON.stringify({
            scripts: { test: `${tool} run test:unit`, 'test:unit': 'jest' },
            devDependencies: { jest: '30.5.2' },
          }),
          ...(manager === 'npm'
            ? { 'package-lock.json': '{"lockfileVersion":3}' }
            : { 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n" }),
          'sum.test.js': '',
        }),
      );
    const plain = plan(manager);
    assert.ok(typeof plain !== 'string' && plain.commands[0]?.format === 'jest-json');
    assert.deepEqual(plan(manager + '.cmd'), plain);
    assert.deepEqual(plan(manager.toUpperCase() + '.CMD'), plain);
    const hop = (tool: string) =>
      followScriptHop(`${tool} run npm.cmd -- pnpm.cmd`, 'test', { 'npm.cmd': 'jest' });
    assert.deepEqual(hop(manager + '.cmd'), hop(manager));
    assert.equal(hop('./' + manager + '.cmd'), null);
    assert.equal(hop(manager + '.cmd.bak'), null);
  });
}

async function init(root: string) {
  const lines: string[] = [];
  const exit = await run(['init', '--repository', root], {
    ...processHost(),
    home: root,
    environment: {},
    terminal: () => null,
    write: (line) => lines.push(line),
  });
  return { exit, answer: JSON.parse(lines.at(-1)!) };
}

test('init refuses non-UTF-8 instructions before writing', async (t) => {
  const utf16 = Buffer.from('\uFEFF# Règles\r\n', 'utf16le');
  for (const [name, bytes] of [
    ['AGENTS.md', utf16],
    ['CLAUDE.md', Buffer.from(utf16).swap16()],
    ['GEMINI.md', Buffer.from('Rules', 'utf16le')],
    ['AGENTS.md', Buffer.from([0x80])],
  ] as const) {
    const root = directory(t);
    const file = join(root, name);
    writeFileSync(file, bytes);
    const { exit, answer } = await init(root);
    assert.equal(exit, EXIT.refused, name);
    assert.equal(answer.refusal, 'init_conflict');
    assert.ok(answer.message.includes(name));
    assert.match(answer.message, /UTF-8/u);
    assert.deepEqual(readdirSync(root), [name]);
    assert.deepEqual(readFileSync(file), bytes);
  }
  const root = directory(t);
  const file = join(root, 'AGENTS.md');
  const own = '\uFEFF# Règles\r\n';
  writeFileSync(file, own);
  assert.equal((await init(root)).exit, EXIT.passed);
  const written = readFileSync(file, 'utf8');
  assert.ok(written.startsWith(own + '\r\n<!-- temrax:start -->'));
  assert.equal((await init(root)).exit, EXIT.passed);
  assert.equal(readFileSync(file, 'utf8'), written);
});

test('init names a locked instruction file and retries cleanly', async (t) => {
  for (const [name, content] of [
    ['AGENTS.md', '# Rules\n'],
    ['AGENTS.md', '# Instructions for contributors\n'],
    ['CLAUDE.md', '# Instructions for contributors\n'],
  ] as const) {
    const root = directory(t);
    const file = join(root, name);
    writeFileSync(file, content);
    const read = fs.readFileSync;
    fs.readFileSync = new Proxy(read, {
      apply(fn, self, args) {
        if (args[0] === file) throw Object.assign(new Error(file), { code: 'EBUSY' });
        return Reflect.apply(fn, self, args);
      },
    });
    try {
      syncBuiltinESMExports();
      const { exit, answer } = await init(root);
      assert.equal(exit, EXIT.refused);
      assert.equal(answer.refusal, 'init_unwritten');
      assert.ok(answer.message.includes(name));
      assert.match(answer.message, /EBUSY/u);
      assert.match(answer.message, /close|release|unlock/iu);
      assert.ok(!answer.message.includes(root));
      assert.deepEqual(readdirSync(root), [name]);
    } finally {
      fs.readFileSync = read;
      syncBuiltinESMExports();
    }
    assert.equal(readFileSync(file, 'utf8'), content);
    assert.equal((await init(root)).exit, EXIT.passed);
  }
});
