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
  assert.deepEqual(full.answer.notRun, answer.notRun);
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

function savePlan(p: ReturnType<typeof project>, commands: unknown[]) {
  const plan = JSON.parse(p.config());
  plan.schemaVersion = 10;
  plan.evidence.stack = { adapter: 'command', commands };
  const text = JSON.stringify(plan, null, 4) + '\n';
  p.add('temrax.config.json', text);
  return text;
}

function check(name: string, tool: string, args: string[]) {
  return { name, tool, args, format: 'junit-xml', reports: [{ files: `{reports}/${name}.xml` }] };
}

for (const prefix of ['', 'packages/ui/']) {
  test(`a saved plan still names the separate script in ${prefix || 'the root'} until it runs there`, async (t) => {
    const p = project(t, {
      ...(prefix
        ? {
            'package.json': '{"private":true,"workspaces":["packages/*"]}',
            'packages/api/package.json': '{"name":"api","scripts":{"test":"node --test"}}',
            'packages/api/api.test.js': '',
          }
        : {}),
      [prefix + 'package.json']: JSON.stringify({
        name: 'ui',
        scripts: {
          test: 'node --test smoke.test.js',
          'test:unit': 'node --test unit.test.js',
          'test:e2e': 'npm run prepare-fixture && node --test e2e.test.js',
          'prepare-fixture': 'node fixture.js',
        },
      }),
      [prefix + 'smoke.test.js']: '',
      [prefix + 'unit.test.js']: '',
      [prefix + 'e2e.test.js']: '',
      [prefix + 'fixture.js']: '',
    });
    const first = await p.setup();
    assert.match(first.shown, /"test:e2e"/u);
    const commands = JSON.parse(p.config()).evidence.stack.commands;
    const script = [
      'run',
      'test:e2e',
      '--',
      '--test-reporter=junit',
      '--test-reporter-destination={reports}/checkout.xml',
    ];
    const custom = savePlan(p, [
      ...commands,
      check(
        'checkout',
        'npm',
        prefix ? ['--workspace=api', ...script] : ['run', 'test:unit', ...script.slice(2)],
      ),
    ]);
    const again = await p.setup();
    assert.deepEqual(again.answer.notRun, first.answer.notRun);
    assert.match(again.shown, /"test:e2e"/u);
    assert.equal(p.config(), custom);
    const complete = savePlan(p, [
      ...commands,
      check('checkout', 'npm', prefix ? ['--workspace=ui', ...script] : script),
    ]);
    assert.equal((await p.setup()).answer.notRun, undefined);
    assert.equal(p.config(), complete);
  });
}

test('a hand-written pytest plan repeats the omitted Makefile suite until explicitly selected', async (t) => {
  const p = project(t, {
    'pyproject.toml': '[tool.pytest.ini_options]\ntestpaths = ["tests"]\njunit_family = "xunit1"\n',
    Makefile:
      'test:\n\tpython -m pytest tests\ntest-integration:\n\tpython -m pytest integration\n',
    'tests/test_cart.py': 'def test_cart(): pass\n',
    'integration/test_pay.py': 'def test_pay(): pass\n',
  });
  const first = await p.setup();
  assert.equal(first.answer.notRun[0].folder, 'integration');
  const plan = (...paths: string[]) =>
    savePlan(p, [
      check('python', 'python', ['-m', 'pytest', ...paths, '--junitxml={reports}/python.xml']),
    ]);
  const custom = plan('tests');
  const again = await p.setup();
  assert.deepEqual(again.answer.notRun, first.answer.notRun);
  assert.match(again.shown, /integration/u);
  assert.equal(p.config(), custom);
  plan('tests', '-k', 'integration');
  assert.deepEqual((await p.setup()).answer.notRun, first.answer.notRun);
  const complete = plan('tests', 'integration');
  assert.equal((await p.setup()).answer.notRun, undefined);
  assert.equal(p.config(), complete);
});

test('covering part of a group leaves only the other script named', async (t) => {
  const p = project(t, {
    'package.json': JSON.stringify({
      scripts: {
        test: 'node --test smoke.test.js',
        'test:unit': 'node --test unit.test.js',
        'test:first': 'npm run prepare && node --test first.test.js',
        'test:second': 'npm run prepare && node --test second.test.js',
        prepare: 'node fixture.js',
      },
    }),
    'fixture.js': '',
    'smoke.test.js': '',
    'unit.test.js': '',
    'first.test.js': '',
    'second.test.js': '',
  });
  const first = await p.setup();
  assert.match(first.shown, /"test:first", "test:second" scripts/u);
  savePlan(p, [
    ...JSON.parse(p.config()).evidence.stack.commands,
    check('first', 'npm', [
      'run',
      'test:first',
      '--',
      '--test-reporter=junit',
      '--test-reporter-destination={reports}/first.xml',
    ]),
  ]);
  const again = await p.setup();
  assert.match(again.shown, /a separate "test:second" script/u);
  assert.doesNotMatch(again.shown, /"test:first"/u);
});

test('a Makefile limiting pytest to unit tests does not limit an unrestricted saved command', async (t) => {
  const p = project(t, {
    'pyproject.toml': '[tool.pytest.ini_options]\njunit_family = "xunit1"\n',
    Makefile: 'test:\n\tpython -m pytest tests/unit_tests\n',
    'tests/unit_tests/test_cart.py': 'def test_cart(): pass\n',
    'tests/integration_tests/test_pay.py': 'def test_pay(): pass\n',
  });
  const first = await p.setup();
  assert.equal(first.answer.notRun[0].file, 'Makefile');
  savePlan(p, [
    check('python', 'python', [
      '-m',
      'pytest',
      'tests/unit_tests',
      '--junitxml={reports}/python.xml',
    ]),
  ]);
  assert.deepEqual((await p.setup()).answer.notRun, first.answer.notRun);
  savePlan(p, [check('python', 'python', ['-m', 'pytest', '--junitxml={reports}/python.xml'])]);
  assert.equal((await p.setup()).answer.notRun, undefined);
});
