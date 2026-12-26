// Projects that test with the standard library in a uv or Poetry environment: which call init takes over, what
// it refuses, and what the script that runs it reports. Every project, name and line is invented.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { evidenceSettings } from '@temrax/core/evidence';
import { run } from '../src/cli.ts';
import { junitXml } from '../src/commands/formats/junit-xml.ts';
import { EXIT } from '../src/outcome.ts';
import { UNITTEST_SCRIPT, unittestScripts } from '../src/presets/python-unittest.ts';
import { git } from './support/gate-world.ts';
import { commitAll, type Files } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

const CASE =
  'import unittest\n\nclass Sum(unittest.TestCase):\n    def test_sum(self):\n        pass\n';
const uv: Files = {
  'pyproject.toml': '[project]\nname = "sums"\n',
  'uv.lock': 'version = 1\n',
  'tests/__init__.py': '',
  'tests/test_sum.py': CASE,
};
const poetry: Files = {
  'pyproject.toml': '[tool.poetry]\nname = "sums"\n',
  'poetry.lock': '# lock\n',
  'tests/test_sum.py': CASE,
};
const workflow = (...calls: string[]): Files => ({
  '.github/workflows/test.yml': `on: push\njobs:\n  test:\n    steps:\n${calls.map((call) => `      - run: ${call}\n`).join('')}`,
});

async function setUp(t: TestContext, files: Files) {
  const { root, host, lines } = makeHost(t);
  const folder = join(root, 'project');
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(folder, files);
  const exit = await run(['init', '--repository', folder], host);
  const answer = JSON.parse(lines.at(-1)!);
  const read = () => readFileSync(join(folder, 'temrax.config.json'), 'utf8');
  const stack =
    exit === EXIT.passed ? evidenceSettings(resolveConfig({ project: read() })).stack : null;
  return { folder, exit, answer, stack, args: stack?.commands?.[0]?.args ?? [] };
}

test('the call that the project names runs through a script that init adds', async (t) => {
  const own = await setUp(t, { ...uv, ...workflow('uv run --no-dev python -m unittest -v') });
  assert.equal(own.exit, EXIT.passed, own.answer.message);
  assert.deepEqual(own.stack!.commands, [
    {
      name: 'unittest',
      tool: 'uv',
      args: [
        'run',
        '--offline',
        '--no-sync',
        'python',
        '-B',
        UNITTEST_SCRIPT,
        '{reports}/unittest.xml',
      ],
      format: 'junit-xml',
      reports: [{ files: '{reports}/unittest.xml' }],
    },
  ]);
  const [script] = unittestScripts(own.stack!.commands!);
  assert.equal(
    readFileSync(join(own.folder, script!.name), 'utf8').replaceAll('\r\n', '\n'),
    script!.text,
  );
  assert.equal(own.answer.notRun, undefined);

  // What decides which tests run is kept, in every place where a project can say it.
  const wanted = ['discover', '-s', 'tests', '-p', 'test_*.py'];
  const line = 'poetry run python -m unittest discover -s tests -p "test_*.py"';
  for (const files of [
    { Makefile: `test:\n\t${line} -v\n` },
    {
      'tox.ini': `[testenv]\ncommands = python -m unittest discover -s tests -p "test_*.py" {posargs}\n`,
    },
    { 'README.md': `Run \`${line}\` first.\n` },
    { 'README.rst': `Tests\n\n    $ ${line}\n` },
  ] as Files[]) {
    const { exit, answer, args, stack } = await setUp(t, { ...poetry, ...files });
    assert.equal(exit, EXIT.passed, `${Object.keys(files)[0]}: ${answer.message}`);
    assert.equal(stack!.commands![0]!.tool, 'poetry');
    assert.deepEqual(args, [
      'run',
      'python',
      '-B',
      UNITTEST_SCRIPT,
      '{reports}/unittest.xml',
      ...wanted,
    ]);
  }

  // Without arguments of its own, tox runs the default that stands in the line.
  const two = { ...uv, 'tests/test_more.py': CASE };
  for (const [posargs, names] of [
    ['{posargs:tests.test_sum}', ['tests.test_sum']],
    ['{posargs}', []],
  ] as const) {
    const tox = `[testenv]\ncommands = python -m unittest ${posargs}\n`;
    const { args, answer } = await setUp(t, { ...two, 'tox.ini': tox });
    assert.deepEqual(args.slice(7), names);
    assert.equal(answer.notRun?.length ?? 0, names.length);
  }

  // A folder that the call does not enter is named, and a project in a folder keeps its own script.
  const more = { 'checks/test_more.py': CASE };
  // The call of another folder is not one of this project.
  const other = 'cd docs && uv run python -m unittest discover -s examples';
  const both = workflow('uv run python -m unittest', other);
  const left = await setUp(t, { ...uv, ...more, ...both });
  assert.deepEqual(left.answer.notRun, [
    {
      technology: 'Python',
      folder: 'checks',
      file: 'checks/test_more.py',
      reason: 'is not loaded by "uv run python -m unittest" in .github/workflows/test.yml',
    },
  ]);
  const below = Object.fromEntries(Object.entries(uv).map(([name, text]) => [`svc/${name}`, text]));
  const nested = await setUp(t, { ...below, ...workflow('cd svc && uv run python -m unittest') });
  assert.deepEqual([nested.exit, nested.stack?.commands?.[0]?.cwd], [EXIT.passed, 'svc']);
  assert.ok(existsSync(join(nested.folder, 'svc', UNITTEST_SCRIPT)));
});

test('init says what the script is for and never overwrites a file in its place', async (t) => {
  const { root, host, lines } = makeHost(t);
  const folder = join(root, 'project');
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(folder, { ...uv, ...workflow('uv run python -m unittest') });
  const shown: string[] = [];
  const terminal = () => ({ show: (text: string) => shown.push(text), ask: async () => '' });
  const init = async () => {
    const exit = await run(['init', '--repository', folder], { ...host, terminal });
    return { exit, changed: JSON.parse(lines.at(-1)!).changed };
  };
  const file = join(folder, UNITTEST_SCRIPT);
  assert.ok((await init()).changed.includes(UNITTEST_SCRIPT));
  assert.match(
    shown.join('\n'),
    /temrax-unittest\.py starts them and writes the report\. Commit it/u,
  );
  const own = readFileSync(file, 'utf8');
  // Again, after a change by the user, and after somebody deleted it.
  assert.deepEqual(await init(), { exit: EXIT.passed, changed: [] });
  writeFileSync(file, `${own}# ours\n`);
  assert.deepEqual(await init(), { exit: EXIT.passed, changed: [] });
  assert.equal(readFileSync(file, 'utf8'), `${own}# ours\n`);
  rmSync(file);
  assert.deepEqual(await init(), { exit: EXIT.passed, changed: [UNITTEST_SCRIPT] });
  assert.equal(readFileSync(file, 'utf8'), own);
  // A foreign file stops a first setup before anything is written.
  rmSync(join(folder, 'temrax.config.json'));
  writeFileSync(file, '# foreign\n');
  assert.equal((await init()).exit, EXIT.refused);
  assert.equal(readFileSync(file, 'utf8'), '# foreign\n');
  assert.ok(!existsSync(join(folder, 'temrax.config.json')));
});

test('without one plain call of its own the project is refused, and pytest stays where it was', async (t) => {
  const line = async (files: Files) => {
    const { exit, answer } = await setUp(t, files);
    assert.equal(exit, EXIT.refused, JSON.stringify(answer));
    assert.match(answer.message, /without pytest declared/u);
    return /Project command in ([^:]*): "([^"]*)/u.exec(answer.message)?.slice(1) ?? null;
  };
  assert.equal(await line(uv), null);
  const source = '.github/workflows/test.yml';
  for (const [first, ...calls] of [
    ['uv run python -m unittest tests.test_sum', 'uv run python -m unittest tests.test_more'],
    ['uv run python -m unittest $SUITE'],
    ['uv run python -m unittest discover -s elsewhere'],
    ['uv run python -m unittest tests'],
    ['uv run python -m unittest discover -s docs -t .'],
    ['uv run python -m unittest discover -s tests -t elsewhere'],
  ] as [string, ...string[]][])
    assert.deepEqual(
      await line({ ...uv, 'tests/test_more.py': CASE, ...workflow(first, ...calls) }),
      [source, first],
    );
  // With a top folder named, a start without __init__.py cannot be imported.
  const top = 'poetry run python -m unittest discover -s tests -t .';
  assert.deepEqual(await line({ ...poetry, ...workflow(top) }), [source, top]);
  const importable = { ...poetry, 'tests/__init__.py': '', ...workflow(top) };
  assert.deepEqual((await setUp(t, importable)).args.slice(-4), ['-s', 'tests', '-t', '.']);
  // The same call in prose is no command.
  assert.equal(await line({ ...uv, 'README.md': 'Never run python -m unittest by hand.\n' }), null);

  const call = workflow('uv run python -m unittest');
  const declared = '[project]\nname = "sums"\n[dependency-groups]\ndev = ["pytest"]\n';
  const pytest = await setUp(t, { ...uv, ...call, 'pyproject.toml': declared });
  assert.ok(pytest.args.includes('pytest') && !pytest.args.includes(UNITTEST_SCRIPT));
  const plain = await setUp(t, { 'requirements.txt': '', 'tests/test_sum.py': CASE, ...call });
  assert.deepEqual(
    [plain.answer.stack, existsSync(join(plain.folder, UNITTEST_SCRIPT))],
    ['python', false],
  );
});

const python = ['python3', 'python'].find(
  (name) => spawnSync(name, ['--version'], { windowsHide: true }).status === 0,
);
test('the script writes one case for every test that ran', { skip: !python }, (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'temrax-unittest-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const [script] = unittestScripts([
    {
      name: 'unittest',
      tool: 'uv',
      args: [UNITTEST_SCRIPT],
      format: 'junit-xml',
      reports: 'stdout',
    },
  ]);
  const put = (name: string, text: string) => {
    mkdirSync(dirname(join(folder, name)), { recursive: true });
    writeFileSync(join(folder, name), text);
  };
  put(script!.name, script!.text);
  const report = join(folder, 'unittest.xml');
  const outcomes = (...args: string[]) => {
    const ran = spawnSync(python!, ['-B', UNITTEST_SCRIPT, report, ...args], {
      cwd: folder,
      encoding: 'utf8',
      windowsHide: true,
    });
    const cases = junitXml(readFileSync(report)).map(({ id, outcome }) => [
      id.split(/[ .]/u).at(-1),
      outcome,
    ]);
    return {
      status: ran.status,
      cases: Object.fromEntries(cases),
      count: cases.length,
      stderr: ran.stderr,
    };
  };
  put('sums.py', 'def add(a, b):\n    return a + b\n');
  put(
    'tests/test_sums.py',
    [
      'import unittest',
      'from sums import add',
      'class Sums(unittest.TestCase):',
      '    def test_right(self):',
      '        self.assertEqual(add(1, 2), 3)',
      '    @unittest.skip("not today \\x07 \\ud800")',
      '    def test_skipped(self):',
      '        pass',
      '    @unittest.expectedFailure',
      '    def test_known(self):',
      '        self.assertEqual(add(1, 2), 4)',
    ].join('\n'),
  );
  put('tests/__init__.py', '');
  const right = { test_right: 'passed', test_skipped: 'skipped', test_known: 'skipped' };
  const green = outcomes();
  assert.deepEqual([green.status, green.cases, green.count], [0, right, 3], green.stderr);

  put(
    'tests/test_wrong.py',
    [
      'import unittest',
      'class Wrong(unittest.TestCase):',
      '    def test_fails(self):',
      '        self.assertEqual("<a & b>", "]]>")',
      '    def test_raises(self):',
      '        raise ValueError("x")',
      '    def test_parts(self):',
      '        for part in range(3):',
      '            with self.subTest(part=part):',
      '                self.assertLess(part, 1)',
      '    @unittest.expectedFailure',
      '    def test_surprise(self):',
      '        pass',
      'class NoStart(unittest.TestCase):',
      '    @classmethod',
      '    def setUpClass(cls):',
      '        raise OSError("no server")',
      '    def test_never(self):',
      '        pass',
    ].join('\n'),
  );
  put('tests/test_gone.py', 'import not_there_at_all\n');
  const red = outcomes();
  assert.equal(red.status, 1);
  const wrong = ['test_fails', 'test_raises', 'test_parts', 'test_surprise'];
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(red.cases).filter(([name]) => name in right || wrong.includes(name)),
    ),
    { ...right, ...Object.fromEntries(wrong.map((name) => [name, 'failed'])) },
    red.stderr,
  );
  assert.match(readFileSync(report, 'utf8'), /\(part=1\)/u);
  // The class without a start and the module that does not load are cases of their own.
  assert.equal(red.count, 3 + wrong.length + 2);
  assert.equal(
    Object.values(red.cases).filter((outcome) => outcome === 'failed').length,
    wrong.length + 2,
  );

  // The arguments are those of unittest itself, and a run without a test does not pass.
  assert.deepEqual(outcomes('tests.test_sums.Sums.test_right').cases, { test_right: 'passed' });
  const nothing = outcomes('discover', '-p', 'nothing*.py');
  assert.deepEqual([nothing.status, nothing.count], [5, 0]);
});
