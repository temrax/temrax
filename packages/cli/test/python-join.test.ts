import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { findPytestFiles } from '@temrax/runner-pytest';
import { recognizedCommands } from '../src/commands/setup.ts';
import { processHost } from '../src/host.ts';
import { localInitRead } from './support/init-origin.ts';
import { pytestPathFilter } from '../src/presets/python.ts';
import { init } from '../src/init.ts';

function project(t: TestContext, files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'temrax-discovery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.git'));
  const paths = new Set<string>();
  function add(name: string, text: string) {
    const file = join(root, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    paths.add(name);
  }
  for (const [name, text] of Object.entries(files)) add(name, text);
  t.mock.method(
    childProcess,
    'execFile',
    (
      _file: string,
      args: string[],
      _options: unknown,
      done: (error: null | { code: number }, out: Buffer) => void,
    ) => {
      if (localInitRead(args, done)) return {};
      if (args.includes('rev-parse')) done(null, Buffer.from('1'.repeat(40)));
      else if (args.includes('--name-only')) done(null, Buffer.from([...paths].join('\0') + '\0'));
      else assert.fail(args.join(' '));
      return {};
    },
  );
  t.mock.method(childProcess, 'execFileSync', () => '');
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return {
    add,
    config: () => readFileSync(join(root, 'temrax.config.json'), 'utf8'),
    async setup(...options: string[]) {
      const lines: string[] = [];
      const shown: string[] = [];
      await init(['--repository', root, ...options], {
        ...processHost(),
        home: root,
        environment: {},
        write: (line) => lines.push(line),
        terminal: () => ({ show: (line) => shown.push(line), ask: async () => '' }),
      });
      return { answer: JSON.parse(lines[0]!), shown: shown.join('\n') };
    },
  };
}

const nodeProject = {
  'web/package.json': '{"scripts":{"test":"node --test"}}',
  'web/home.test.mjs': '',
};

test('pytest exclusions respect project boundaries', async (t) => {
  const files: Record<string, string> = {
    ...nodeProject,
    'api/pytest.ini':
      '[pytest]\ntestpaths = tests\naddopts = -q --ignore=./tests/integration/\n    --ignore "tests/slow cases"\nnorecursedirs = generated*\n',
    'api/pyproject.toml': '[tool.pytest.ini_options]\naddopts = "--ignore tests/integration2"\n',
    'api/tests/integration/test_pay.py': '',
    'api/tests/slow cases/test_retry.py': '',
    'api/tests/unit/generated2/test_codegen.py': '',
    'api/tests/integration2/test_pay.py': '',
    'api/outside/test_more.py': '',
    'lib/pyproject.toml':
      '[tool.pytest.ini_options]\naddopts = "--ignore tests/slow --ignore-glob=tests/old*"\nnorecursedirs = ["external", "tmp*"]\n',
    'lib/tests/slow/test_cart.py': '',
    'lib/tests/old_api/test_fetch.py': '',
    'lib/tests/external/test_fetch.py': '',
    'lib/tests/integration/test_real.py': '',
    'cli/requirements.txt': 'pytest\n',
    'cli/setup.cfg': '[tool:pytest]\nnorecursedirs =\n    integration\n',
    'cli/tests/integration/test_list.py': '',
    'cli/tests/test_main.py': '',
  };
  const p = project(t, files);
  const { answer } = await p.setup();
  const paths = new Set(Object.keys(files));
  const excluded = [...paths].filter(
    (path) =>
      path.endsWith('.py') &&
      !pytestPathFilter(paths, (name) => files[name] ?? null, path.split('/')[0]!)(path),
  );
  assert.deepEqual(excluded.sort(), [
    'api/outside/test_more.py',
    'api/tests/integration/test_pay.py',
    'api/tests/slow cases/test_retry.py',
    'api/tests/unit/generated2/test_codegen.py',
    'cli/tests/integration/test_list.py',
    'lib/tests/external/test_fetch.py',
    'lib/tests/old_api/test_fetch.py',
    'lib/tests/slow/test_cart.py',
  ]);
  const listed = answer.notRun
    .map(({ folder, file }: { folder: string; file: string }) => [folder, file].join(' '))
    .sort();
  const config: Record<string, string> = {
    api: 'api/pytest.ini',
    cli: 'cli/setup.cfg',
    lib: 'lib/pyproject.toml',
  };
  assert.deepEqual(
    listed,
    excluded
      .map((file) => file.slice(0, file.lastIndexOf('/')) + ' ' + config[file.split('/')[0]!])
      .sort(),
  );
});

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

test('a local pytest TOML configuration owns the filenames and directory exclusions', () => {
  const files: Record<string, string> = {
    'lib/pytest.toml': '[pytest]\npython_files = ["check_*.py"]\nnorecursedirs = ["cache*"]\n',
    'lib/pytest.ini': '[pytest]\nnorecursedirs = tests\n',
    'lib/tests/check_sum.py': 'def test_sum(): pass',
    'lib/tests/cache2/check_sum.py': 'def test_sum(): pass',
    'lib/tests/test_old.py': 'def test_old(): pass',
  };
  const includes = pytestPathFilter(
    new Set(Object.keys(files)),
    (name) => files[name] ?? null,
    'lib',
  );
  assert.equal(includes('lib/tests/check_sum.py'), true);
  assert.equal(includes('lib/tests/cache2/check_sum.py'), false);
  assert.equal(includes('lib/tests/test_old.py'), false);
});
