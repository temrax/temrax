import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { processHost } from '../src/host.ts';
import { localInitRead } from './support/init-origin.ts';
import { init } from '../src/init.ts';
import { pytestPathFilter } from '../src/presets/python.ts';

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

test('reruns name new omissions', async (t) => {
  const p = project(t, nodeProject);
  assert.equal((await p.setup()).answer.notRun, undefined);
  const before = p.config();
  p.add('tools/tests/test_export.py', '');
  const again = await p.setup();
  assert.match(again.shown, /tools\/tests\/test_export\.py/u);
  assert.deepEqual(again.answer.notRun, (await p.setup('--json')).answer.notRun);
  assert.deepEqual(again.answer.changed, []);
  assert.equal(p.config(), before);
  p.add('web/package.json', '{"scripts":{"test":"node --test home.test.mjs"}}');
  const custom = await p.setup();
  assert.equal(custom.answer.notRun, undefined);
  assert.equal(p.config(), before);
});

test('Node defaults distinguish spec files', async (t) => {
  const p = project(t, {
    ...nodeProject,
    'web/billing.spec.mjs': '',
    'web/test/deep/cart.spec.js': '',
    'web/src/order.test.tsx': '',
    'web/lib/math.test.cts': '',
    'web/test-export.mjs': '',
    'web/nested/cart-test.cjs': '',
    'web/other/home_test.mts': '',
    'api/package.json': '{"scripts":{"test":"node --test billing.spec.mjs"}}',
    'api/billing.spec.mjs': '',
  });
  const first = await p.setup();
  assert.deepEqual(
    first.answer.notRun?.map(({ file }: { file: string }) => file),
    ['web/billing.spec.mjs', 'web/src/order.test.tsx'],
  );
});

test('Jest reports excluded __tests__ files', async (t) => {
  const p = project(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'jest' },
      devDependencies: { jest: '29.7.0' },
      jest: { roots: ['<rootDir>/unit'] },
    }),
    'unit/__tests__/login.js': '',
    'src/__tests__/login.js': '',
    'src/__tests__/auth/access.tsx': '',
    'src/__tests__/__fixtures__/data.js': '',
    'src/__tests__/__snapshots__/login.js.snap': '',
  });
  const { answer } = await p.setup();
  assert.deepEqual(
    answer.notRun?.map(({ file }: { file: string }) => file),
    ['src/__tests__/auth/access.tsx', 'src/__tests__/login.js'],
  );
});

test('scriptless packages name Node tests', async (t) => {
  const p = project(t, {
    ...nodeProject,
    'empty/package.json': '{"name":"empty"}',
    'tools/package.json': '{"name":"tools"}',
    'tools/test/export.mjs': '',
    'lib/package.json': '{"name":"lib"}',
    'lib/test-import.cts': '',
    'app/package.json': '{"name":"app"}',
    'app/src/order-test.js': '',
    'service/package.json': '{"name":"service"}',
    'service/test.mts': '',
  });
  const { answer, shown } = await p.setup();
  assert.deepEqual(answer.notCovered, [{ technology: 'JavaScript', folder: 'empty' }]);
  assert.deepEqual(answer.notRun.map(({ file }: { file: string }) => file).sort(), [
    'app/src/order-test.js',
    'lib/test-import.cts',
    'service/test.mts',
    'tools/test/export.mjs',
  ]);
  assert.match(shown, /tools\/test\/export\.mjs.*test script/u);
  assert.deepEqual(
    answer.commands.map(({ cwd }: { cwd: string }) => cwd),
    ['web'],
  );
});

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
  const { answer } = await project(t, files).setup();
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
  assert.deepEqual(
    answer.notRun
      .map(({ folder, file, reason }: { folder: string; file: string; reason: string }) => [
        folder,
        file,
        reason,
      ])
      .sort(),
    [
      ['api/outside', 'api/pytest.ini', 'sets testpaths, which leaves out these tests'],
      [
        'api/tests/integration',
        'api/pytest.ini',
        'excludes this folder through --ignore in addopts',
      ],
      [
        'api/tests/slow cases',
        'api/pytest.ini',
        'excludes this folder through --ignore in addopts',
      ],
      ['api/tests/unit/generated2', 'api/pytest.ini', 'excludes this folder through norecursedirs'],
      ['cli/tests/integration', 'cli/setup.cfg', 'excludes this folder through norecursedirs'],
      ['lib/tests/external', 'lib/pyproject.toml', 'excludes this folder through norecursedirs'],
      [
        'lib/tests/old_api',
        'lib/pyproject.toml',
        'excludes test_fetch.py through --ignore-glob in addopts',
      ],
      ['lib/tests/slow', 'lib/pyproject.toml', 'excludes this folder through --ignore in addopts'],
    ],
  );
});

for (const wrapper of [false, true]) {
  test('skip copies, wrapper=' + wrapper, async (t) => {
    const copy = nodeProject['web/package.json'];
    const p = project(t, {
      ...nodeProject,
      ...(wrapper ? { 'package.json': '{"private":true}' } : {}),
      'src/__fixtures__/input/package.json': copy,
      'src/__fixtures__/input/sample.test.js': '',
      'dist/web/package.json': copy,
      'dist/web/sample.test.js': '',
      'dist/web/other.test.js': '',
      'web/dist/generated/package.json': copy,
      'distribution/package.json': '{"scripts":{"test":"node --test dist/real.test.js"}}',
      'distribution/src/real.ts': '',
      'distribution/dist/real.test.js': '',
    });
    const { answer } = await p.setup();
    assert.deepEqual(
      answer.commands.map(({ cwd }: { cwd: string }) => cwd),
      ['distribution', 'web'],
    );
    assert.equal(answer.notRun, undefined);
  });
}

test('nested workspaces own their members', async (t) => {
  const files: Record<string, string> = {
    'frontend/package.json': '{"private":true,"scripts":{"test":"pnpm -r test"}}',
    'frontend/pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
    'frontend/pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
    ...nodeProject,
  };
  for (let i = 0; i < 17; i++) {
    const name = 'core' + i;
    const dir = 'frontend/packages/' + name;
    files[dir + '/package.json'] = JSON.stringify({ name, scripts: { test: 'node --test' } });
    files[dir + '/sum.test.js'] = '';
  }
  const plain = project(t, files);
  const expected = (await plain.setup()).answer.commands;
  assert.equal(expected.length, 18);
  assert.equal(expected.filter(({ tool }: { tool: string }) => tool === 'pnpm').length, 17);
  const wrapper = project(t, { ...files, 'package.json': '{"private":true}' });
  const { answer } = await wrapper.setup();
  assert.deepEqual(answer.commands, expected);
  assert.equal(answer.notRun, undefined);
});

test('competing lockfiles share one line and leave room for excluded suites', async (t) => {
  const files: Record<string, string> = {
    'package.json': '{"private":true,"scripts":{"test":"pnpm -r test"}}',
    'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
    'tools/tests/test_export.py': 'def test_export(): assert True',
  };
  const locks = [];
  for (let i = 0; i < 22; i++) {
    const name = 'sdk-' + i;
    const dir = 'packages/' + name;
    files[dir + '/package.json'] = JSON.stringify({ name, scripts: { test: 'node --test' } });
    files[dir + '/sdk.test.mjs'] = '';
    locks.push(dir + '/package-lock.json');
    files[dir + '/package-lock.json'] = '{"lockfileVersion":3}';
  }
  const p = project(t, files);
  const { shown, answer } = await p.setup();
  assert.equal(answer.commands.length, 22);
  assert.match(shown, /tools\/tests\/test_export\.py/u);
  assert.equal(shown.split('\n').filter((line) => line.includes('lockfile')).length, 1);
  assert.match(shown, /Ignored 22 competing lockfiles.*--json/u);
  assert.doesNotMatch(shown, /do not run.*package-lock/u);
  const full = await p.setup('--json');
  assert.equal(full.shown, '');
  // The first run prints one line for every suite. Later the saved setup can hold more than that.
  const isPython = ({ technology }: { technology: string }) => technology === 'Python';
  assert.match(answer.notRun.find(isPython).reason, /run: temrax init --test-command "/u);
  const later = full.answer.notRun.find(isPython);
  assert.match(later.reason, /one command that runs all suites together/u);
  assert.doesNotMatch(later.reason, /--test-command/u);
  assert.deepEqual(
    full.answer.notRun,
    answer.notRun.map((item: { technology: string }) => (isPython(item) ? later : item)),
  );
  assert.deepEqual(
    full.answer.notRun.map(({ file }: { file: string }) => file).sort(),
    [...locks, 'tools/tests/test_export.py'].sort(),
  );
});

test('an uncovered folder names each language even when only one has a conventional test name', async (t) => {
  const p = project(t, {
    ...nodeProject,
    'tools/tests/check-orders-test.py': '',
    'tools/tests/check-output-test.py': '',
    'tools/tests/report-test.cjs': '',
    'tools/tests/verify-test.cjs': '',
  });
  const { answer, shown } = await p.setup();
  assert.deepEqual(
    answer.notRun
      .map(({ technology, file }: { technology: string; file: string }) => [technology, file])
      .sort(),
    [
      ['JavaScript', 'tools/tests/report-test.cjs'],
      ['Python', 'tools/tests/check-orders-test.py'],
    ],
  );
  assert.match(shown, /Python tests in "tools\/tests"/u);
  assert.match(shown, /JavaScript tests in "tools\/tests"/u);
});
