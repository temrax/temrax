// V1.39c Python preset (`docs/technologies/python.md`): uv, Poetry, plain pip/venv byte-for-byte
// compatibility, unittest setup notes, exact pytest collection patterns (`test_*.py`, `*_test.py`,
// and evaluated `python_files`), `testpaths`/`addopts`/`examples/` `notRun` reporting, and
// verdicts on real pytest JUnit reports.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { evidenceSettings } from '@temrax/core/evidence';
import { run } from '../src/cli.ts';
import { commandWords } from '../src/commands/command-line.ts';
import { junitXml } from '../src/commands/formats/junit-xml.ts';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import { decideProject } from './support/setup-decision.ts';
import {
  command,
  commandWorld,
  commitAll,
  configuration,
  type Files,
} from './support/test-command.ts';
import { makeHost } from './support/world.ts';

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/reports/python/${name}`, import.meta.url));

const PYTHON_BEFORE = `{
  "schemaVersion": 7,
  "operation": {
    "mode": "single-user"
  },
  "evidence": {
    "verify": {
      "effectLevel": "required"
    },
    "stack": {
      "adapter": "python"
    }
  },
  "mergeGovernance": {
    "gate": {
      "effectLevel": "required"
    }
  }
}
`;

function project(t: TestContext, files: Files) {
  const { root, host, lines } = makeHost(t);
  const folder = join(root, 'project');
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(folder, files);
  const shown: string[] = [];
  const terminalHost = {
    ...host,
    terminal: () => ({
      show: (text: string) => shown.push(text),
      ask: async () => assert.fail('setup never prompts'),
    }),
  };
  const read = () => readFileSync(join(folder, 'temrax.config.json'), 'utf8');
  return {
    folder,
    shown,
    read,
    stack: () => evidenceSettings(resolveConfig({ project: read() })).stack,
    async init(...options: string[]) {
      const exit = await run(['init', '--repository', folder, ...options], terminalHost);
      return { exit, answer: JSON.parse(lines.at(-1)!) };
    },
    untouched: () =>
      ['temrax.config.json', 'AGENTS.md', 'CLAUDE.md', '.claude'].every(
        (name) => !existsSync(join(folder, name)),
      ),
  };
}

const UV_COMMAND = {
  name: 'pytest',
  tool: 'uv',
  args: [
    'run',
    '--offline',
    '--no-sync',
    'python',
    '-B',
    '-m',
    'pytest',
    '-o',
    'cache_dir={reports}/pytest-cache',
    '--junitxml={reports}/pytest.xml',
  ],
  format: 'junit-xml',
  reports: [{ files: '{reports}/pytest.xml' }],
};

const UV_ENV = ['UV_PROJECT_ENVIRONMENT', 'UV_PYTHON_INSTALL_DIR', 'APPDATA'];

const POETRY_COMMAND = {
  name: 'pytest',
  tool: 'poetry',
  args: [
    'run',
    'python',
    '-B',
    '-m',
    'pytest',
    '-o',
    'cache_dir={reports}/pytest-cache',
    '--junitxml={reports}/pytest.xml',
  ],
  format: 'junit-xml',
  reports: [{ files: '{reports}/pytest.xml' }],
};

const POETRY_ENV = [
  'POETRY_VIRTUALENVS_PATH',
  'POETRY_VIRTUALENVS_IN_PROJECT',
  'VIRTUAL_ENV',
  'APPDATA',
];

test('plain pip runs module doctests and filtered tests through the project pytest command', async (t) => {
  const ini =
    '[pytest]\naddopts = -m "not hypothesis" --doctest-modules -p pytest_cov --cov=example\n';
  const one = project(t, {
    'pyproject.toml': '[project]\nname = "example"\n',
    'pytest.ini': ini,
    'example.py': '"""\n>>> 1 + 1\n2\n"""\n',
    'tests/test_sum.py': 'def test_sum():\n    assert 1 + 1 == 2\n',
  });
  const { exit, answer } = await one.init();
  assert.equal(exit, EXIT.passed, JSON.stringify(answer));
  assert.equal(one.stack().adapter, 'command');
  assert.deepEqual(one.stack().commands, [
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
  assert.match(JSON.stringify(answer.notRun), /not hypothesis/u);
  assert.equal(readFileSync(join(one.folder, 'pytest.ini'), 'utf8'), ini);
  assert.deepEqual((await one.init()).answer.changed, []);
});

test('init configures uv projects, uv workspaces, and uv projects with poetry-core build backend', async (t) => {
  const uvProject: Files = {
    'pyproject.toml':
      '[project]\nname = "acme"\nversion = "0.1.0"\n[dependency-groups]\ndev = ["pytest==9.2.0"]\n',
    'uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    'src/tax/calc.py': 'def vat(n: int) -> int:\n    return n // 5\n',
    'tests/test_tax.py': 'def test_vat():\n    assert True\n',
  };
  const uvWorkspace: Files = {
    'pyproject.toml':
      '[project]\nname = "acme-ws"\nversion = "0.1.0"\n[dependency-groups]\ndev = ["pytest==9.2.0"]\n[tool.uv.workspace]\nmembers = ["packages/*"]\n',
    'uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    'packages/tax/pyproject.toml': '[project]\nname = "tax"\nversion = "0.1.0"\n',
    'packages/tax/tests/test_tax.py': 'def test_tax():\n    assert True\n',
    'packages/billing/pyproject.toml': '[project]\nname = "billing"\nversion = "0.1.0"\n',
    'packages/billing/tests/test_billing.py': 'def test_billing():\n    assert True\n',
  };
  const uvConfigOnly: Files = {
    'pyproject.toml': '[project]\nname = "acme"\n[tool.uv]\ndev-dependencies = ["pytest==9.2.0"]\n',
    'tests/test_app.py': 'def test_ok():\n    assert True\n',
  };
  // Projects migrated to uv often keep poetry-core as their PEP 517 build backend.
  const uvWithPoetryCoreBackend: Files = {
    'pyproject.toml':
      '[project]\nname = "migrated"\n[build-system]\nrequires = ["poetry-core>=2.0.0"]\nbuild-backend = "poetry.core.masonry.api"\n',
    'uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    'tests/test_app.py': 'def test_ok():\n    assert True\n',
  };

  for (const files of [uvProject, uvWorkspace, uvConfigOnly, uvWithPoetryCoreBackend]) {
    const world = project(t, files);
    const { exit, answer } = await world.init();
    assert.equal(exit, EXIT.passed, JSON.stringify(answer));
    assert.equal(JSON.parse(world.read()).schemaVersion, 10);
    assert.deepEqual(world.stack(), {
      adapter: 'command',
      commands: [UV_COMMAND],
      environment: UV_ENV,
    });
    assert.equal(answer.stack, 'command');
    assert.equal(answer.notRun, undefined);
    assert.doesNotMatch(world.shown.join('\n'), /unittest/u);
    // Repeated init is a no-op.
    assert.deepEqual((await world.init()).answer.changed, []);
  }
});

test('init configures Poetry only with poetry.lock and never from poetry-core build-backend alone', async (t) => {
  const poetryLock: Files = {
    'pyproject.toml':
      '[project]\nname = "acme-poetry"\nversion = "0.1.0"\n[tool.poetry.group.dev.dependencies]\npytest = "9.2.0"\n',
    'poetry.lock': '[[package]]\nname = "pytest"\n',
    'tests/test_billing.py': 'def test_ok():\n    assert True\n',
  };
  const world = project(t, poetryLock);
  const { exit, answer } = await world.init();
  assert.equal(exit, EXIT.passed, JSON.stringify(answer));
  assert.equal(JSON.parse(world.read()).schemaVersion, 10);
  assert.deepEqual(world.stack(), {
    adapter: 'command',
    commands: [POETRY_COMMAND],
    environment: POETRY_ENV,
  });
  assert.doesNotMatch(world.shown.join('\n'), /unittest/u);

  // V1.114 N5 (lincolnloop/python-qrcode shape): poetry-core build-backend without poetry.lock
  // stays on the plain Python adapter instead of emitting a broken `poetry run` command.
  const poetryBackendOnly: Files = {
    'pyproject.toml':
      '[project]\nname = "qrcode"\n[build-system]\nrequires = ["poetry-core>=2.0.0"]\nbuild-backend = "poetry.core.masonry.api"\n',
    'tests/test_billing.py': 'import pytest\ndef test_ok():\n    assert True\n',
  };
  const plainWorld = project(t, poetryBackendOnly);
  const plainRes = await plainWorld.init();
  assert.equal(plainRes.exit, EXIT.passed, JSON.stringify(plainRes.answer));
  assert.equal(plainWorld.read(), PYTHON_BEFORE);
});

test('plain pip/venv, helper modules, pdm.lock/Pipfile-with-pytest.ini, and unittest suites keep version 7', async (t) => {
  // Helper files importing pytest or unittest.mock never trigger false refusals or notRun entries.
  const plainWithHelpers: Files = {
    'pyproject.toml': '[project]\nname = "plain"\n',
    'requirements.txt': 'pytest==9.2.0\n',
    'tests/test_sum.py': 'def test_sum():\n    assert 1 + 1 == 2\n',
    'tests/helpers.py': 'import pytest\ndef make_fixture():\n    return pytest.param(1)\n',
    'tests/utils.py': 'from unittest import mock\ndef fake_clock():\n    return mock.MagicMock()\n',
  };
  const plain = project(t, plainWithHelpers);
  const plainInit = await plain.init();
  assert.equal(plainInit.exit, EXIT.passed, JSON.stringify(plainInit.answer));
  assert.equal(plain.read(), PYTHON_BEFORE);
  assert.equal(plainInit.answer.notRun, undefined);
  assert.doesNotMatch(plain.shown.join('\n'), /unittest/u);
  // Second init stays green and quiet.
  assert.deepEqual((await plain.init()).answer.changed, []);

  // Whatever main sets up today stays set up (pdm.lock with pyproject.toml; Pipfile with pytest.ini).
  for (const [label, files] of [
    [
      'pdm.lock beside pyproject.toml',
      {
        'pyproject.toml': '[project]\nname = "pdm-app"\n',
        'pdm.lock': 'metadata = {}\n',
        'tests/test_app.py': 'def test_ok():\n    assert True\n',
      },
    ],
    [
      'Pipfile beside pytest.ini',
      {
        Pipfile: '[dev-packages]\npytest = "*"\n',
        'pytest.ini': '[pytest]\n',
        'tests/test_app.py': 'def test_ok():\n    assert True\n',
      },
    ],
  ] as const) {
    const world = project(t, files);
    const res = await world.init();
    assert.equal(res.exit, EXIT.passed, `${label}: ${JSON.stringify(res.answer)}`);
    assert.equal(world.read(), PYTHON_BEFORE, label);
    assert.equal(res.answer.notRun, undefined, label);
  }

  // unittest without pytest in manifests: keeps exact version 7 config byte for byte and prints one sentence.
  const unittestPlain: Files = {
    'pyproject.toml': '[project]\nname = "legacy-ut"\n',
    'tests/test_tax.py':
      'import unittest\nclass TestTax(unittest.TestCase):\n    def test_one(self):\n        self.assertEqual(1, 1)\n',
  };
  const ut = project(t, unittestPlain);
  const utInit = await ut.init();
  assert.equal(utInit.exit, EXIT.passed, JSON.stringify(utInit.answer));
  assert.equal(ut.read(), PYTHON_BEFORE);
  assert.match(ut.shown.join('\n'), /pytest.*installed/u);

  // unittest with pytest already declared prints no extra unittest note.
  const unittestWithPytest: Files = {
    'pyproject.toml':
      '[project]\nname = "ut-pytest"\n[dependency-groups]\ndev = ["pytest==9.2.0"]\n',
    'tests/test_tax.py':
      'import unittest\nclass TestTax(unittest.TestCase):\n    def test_one(self):\n        self.assertEqual(1, 1)\n',
  };
  const utDeclared = project(t, unittestWithPytest);
  assert.equal((await utDeclared.init()).exit, EXIT.passed);
  assert.equal(utDeclared.read(), PYTHON_BEFORE);
  assert.doesNotMatch(utDeclared.shown.join('\n'), /unittest/u);

  // V1.114 N5: locked uv project without pytest declared refuses instead of emitting a broken
  // `uv run --offline --no-sync ... -m pytest` command.
  const uvUnittest: Files = {
    'pyproject.toml': '[project]\nname = "uv-ut"\n',
    'uv.lock': 'version = 1\n',
    'tests/test_tax.py':
      'from unittest import TestCase\nclass T(TestCase):\n    def test_a(self):\n        self.assertTrue(True)\n',
  };
  const uvUt = project(t, uvUnittest);
  const uvUtInit = await uvUt.init();
  assert.equal(uvUtInit.exit, EXIT.refused, JSON.stringify(uvUtInit.answer));
  assert.equal(uvUtInit.answer.refusal, 'stack_unsupported');
  assert.match(String(uvUtInit.answer.message), /without pytest declared/u);
});

test('pytest default naming collects only test_*.py and *_test.py and evaluates configured python_files', async (t) => {
  // Major 2: tests/testmodels.py is NOT collected by pytest by default (even with TestCase).
  // Alone in a uv project -> stops cleanly naming tests/testmodels.py.
  const onlyTestmodels = project(t, {
    'pyproject.toml': '[project]\nname = "uv-models"\n',
    'uv.lock': 'version = 1\n',
    'tests/testmodels.py':
      'from unittest import TestCase\nclass ModelTests(TestCase):\n    def test_fail(self):\n        self.assertEqual(1, 2)\n',
  });
  const stopped = await onlyTestmodels.init();
  assert.equal(stopped.exit, EXIT.refused);
  assert.equal(stopped.answer.refusal, 'stack_unknown');
  assert.match(String(stopped.answer.message), /tests\/testmodels\.py/u);
  assert.doesNotMatch(String(stopped.answer.message), /Configure python_files/u);
  assert.ok(onlyTestmodels.untouched());

  // Beside a real test_*.py -> sets up uv AND names tests/testmodels.py in notRun.
  const alongside = project(t, {
    'pyproject.toml': '[project]\nname = "uv-models"\n',
    'uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    'tests/test_ok.py': 'def test_ok():\n    assert True\n',
    'tests/testmodels.py':
      'from unittest import TestCase\nclass ModelTests(TestCase):\n    def test_fail(self):\n        self.assertEqual(1, 2)\n',
  });
  const partial = await alongside.init();
  assert.equal(partial.exit, EXIT.passed, JSON.stringify(partial.answer));
  assert.equal(partial.answer.stack, 'command');
  assert.ok(
    partial.answer.notRun.some((entry: { file: string }) => entry.file === 'tests/testmodels.py'),
    JSON.stringify(partial.answer.notRun),
  );
  assert.match(alongside.shown.join('\n'), /tests\/testmodels\.py/u);

  // Minor 3: python_files patterns are actually evaluated (matching files run; non-matching files go to notRun).
  const customPatterns = project(t, {
    'pyproject.toml':
      '[project]\nname = "custom"\n[tool.pytest.ini_options]\npython_files = ["tests.py", "test_*.py"]\n',
    'uv.lock': 'version = 1\n',
    'billing/tests.py': 'def test_billing():\n    assert True\n',
    'tests/check_other.py': 'def test_other():\n    assert True\n',
  });
  const customRes = await customPatterns.init();
  assert.equal(customRes.exit, EXIT.passed, JSON.stringify(customRes.answer));
  assert.equal(customRes.answer.stack, 'command');
  // billing/tests.py matched python_files (NOT in notRun), while tests/check_other.py did NOT match (IN notRun).
  assert.ok(
    !customRes.answer.notRun.some((entry: { file: string }) => entry.file === 'billing/tests.py'),
    JSON.stringify(customRes.answer.notRun),
  );
  assert.ok(
    customRes.answer.notRun.some(
      (entry: { file: string }) => entry.file === 'tests/check_other.py',
    ),
    JSON.stringify(customRes.answer.notRun),
  );

  // Without python_files covering billing/tests.py, billing/tests.py alone stops.
  const withoutCustom = project(t, {
    'pyproject.toml': '[project]\nname = "django-no-cfg"\n',
    'uv.lock': 'version = 1\n',
    'billing/tests.py':
      'from django.test import TestCase\nclass BillingTests(TestCase):\n    def test_ok(self):\n        self.assertTrue(True)\n',
  });
  const withoutRes = await withoutCustom.init();
  assert.equal(withoutRes.exit, EXIT.refused);
  assert.equal(withoutRes.answer.refusal, 'stack_unknown');
  assert.match(String(withoutRes.answer.message), /billing\/tests\.py/u);
});

test('testpaths, addopts deselections, examples/-only tests, and ignored folders behave accurately', async (t) => {
  // Minor 4: testpaths leaving out a folder with tests + addopts = -m "not slow" both named under notRun.
  const filtered = decideProject(t, {
    'pyproject.toml':
      '[project]\nname = "filtered"\n[tool.pytest.ini_options]\ntestpaths = ["tests/unit"]\naddopts = "-m \'not slow\' --ignore=tests/unit/quarantine"\n',
    'uv.lock': 'version = 1\n',
    'tests/unit/test_fast.py': 'def test_fast():\n    assert True\n',
    'tests/unit/quarantine/test_flaky.py': 'def test_flaky():\n    assert True\n',
    'tests/integration/test_api.py': 'def test_api():\n    assert True\n',
  });
  const filteredRes = await filtered.init();
  assert.equal(filteredRes.exit, EXIT.passed, JSON.stringify(filteredRes.answer));
  const notRun: { folder: string; file: string; reason: string }[] = filteredRes.answer.notRun;
  assert.ok(
    notRun.some((e) => e.folder === 'tests/integration' && /testpaths/u.test(e.reason)),
    JSON.stringify(notRun),
  );
  assert.ok(
    notRun.some((e) => e.folder === 'tests/unit/quarantine' && /--ignore/u.test(e.reason)),
    JSON.stringify(notRun),
  );
  assert.ok(
    notRun.some((e) => e.file === 'pyproject.toml' && /addopts.*-m/u.test(e.reason)),
    JSON.stringify(notRun),
  );

  // Minor 5: Python part whose only tests lie in examples/ is named (both solo and mixed) rather than vanishing.
  const soloExamples = project(t, {
    'pyproject.toml': '[project]\nname = "only-examples"\n',
    'examples/test_demo.py': 'def test_demo():\n    assert True\n',
  });
  const soloExRes = await soloExamples.init();
  assert.equal(soloExRes.exit, EXIT.refused);
  assert.equal(soloExRes.answer.refusal, 'stack_unknown');
  assert.match(String(soloExRes.answer.message), /examples\/test_demo\.py/u);

  const mixedExamples = decideProject(t, {
    'web/package.json': JSON.stringify({ scripts: { test: 'node --test "test/**/*.test.js"' } }),
    'web/test/sum.test.js': '',
    'api/pyproject.toml': '[project]\nname = "api"\n',
    'api/examples/test_demo.py': 'def test_demo():\n    assert True\n',
  });
  const mixedExRes = await mixedExamples.init();
  assert.equal(mixedExRes.exit, EXIT.passed, JSON.stringify(mixedExRes.answer));
  assert.ok(
    mixedExRes.answer.notRun.some((e: { file: string }) => e.file === 'api/examples/test_demo.py'),
    JSON.stringify(mixedExRes.answer.notRun),
  );

  // Ignored folders (.venv/, vendor/, fixtures/) are genuinely ignored and never create tests or notRun.
  const ignoredOnly = project(t, {
    'pyproject.toml': '[project]\nname = "ignored"\n',
    'uv.lock': 'version = 1\n',
    '.venv/lib/test_dep.py': 'def test_dep():\n    assert True\n',
    'vendor/pkg/test_vendor.py': 'def test_vendor():\n    assert True\n',
    'fixtures/test_sample.py': 'def test_sample():\n    assert True\n',
  });
  const ignoredRes = await ignoredOnly.init();
  assert.equal(ignoredRes.exit, EXIT.refused);
  assert.equal(ignoredRes.answer.refusal, 'stack_unknown');
  assert.doesNotMatch(String(ignoredRes.answer.message), /\.venv|vendor|fixtures/u);

  // Codex 2 Major 2: testpaths glob patterns (e.g. pkg/*/tests, pkg/**/tests) match their suites,
  // still flag files outside the glob, and never claim exclusion on indeterminate pattern syntax.
  const globTestpaths = decideProject(t, {
    'pytest.ini': '[pytest]\ntestpaths = pkg/*/tests\n',
    'uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    'pkg/a/tests/test_x.py': 'def test_x():\n    assert True\n',
    'other/test_y.py': 'def test_y():\n    assert True\n',
  });
  const globRes = await globTestpaths.init();
  assert.equal(globRes.exit, EXIT.passed, JSON.stringify(globRes.answer));
  assert.deepEqual(globTestpaths.stack().commands, [UV_COMMAND]);
  assert.ok(
    globRes.answer.notRun.some((e: { folder: string }) => e.folder === 'other'),
    JSON.stringify(globRes.answer.notRun),
  );
  assert.ok(
    !globRes.answer.notRun.some((e: { folder: string }) => e.folder === 'pkg/a/tests'),
    JSON.stringify(globRes.answer.notRun),
  );

  const globOnlySuite = decideProject(t, {
    'pytest.ini': '[pytest]\ntestpaths = pkg/*/tests\n',
    'uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    'pkg/a/tests/test_x.py': 'def test_x():\n    assert True\n',
  });
  const globOnlyRes = await globOnlySuite.init();
  assert.equal(globOnlyRes.exit, EXIT.passed, JSON.stringify(globOnlyRes.answer));
  assert.deepEqual(globOnlySuite.stack().commands, [UV_COMMAND]);
  assert.equal(globOnlyRes.answer.notRun, undefined);

  // Redundant current-directory segments inside testpaths globs (e.g. pkg/*/./tests) must match.
  const dottedGlobSuite = decideProject(t, {
    'pytest.ini': '[pytest]\ntestpaths = pkg/*/./tests\n',
    'uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    'pkg/a/tests/test_x.py': 'def test_x():\n    assert True\n',
  });
  const dottedGlobRes = await dottedGlobSuite.init();
  assert.equal(dottedGlobRes.exit, EXIT.passed, JSON.stringify(dottedGlobRes.answer));
  assert.deepEqual(dottedGlobSuite.stack().commands, [UV_COMMAND]);
  assert.equal(dottedGlobRes.answer.notRun, undefined);

  const doubleStarTestpaths = decideProject(t, {
    'pytest.ini': '[pytest]\ntestpaths = pkg/**/tests\n',
    'uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    'pkg/tests/test_root.py': 'def test_root():\n    assert True\n',
    'pkg/a/b/tests/test_deep.py': 'def test_deep():\n    assert True\n',
  });
  const doubleStarRes = await doubleStarTestpaths.init();
  assert.equal(doubleStarRes.exit, EXIT.passed, JSON.stringify(doubleStarRes.answer));
  assert.equal(doubleStarRes.answer.notRun, undefined);

  const indeterminateTestpaths = decideProject(t, {
    'pytest.ini': '[pytest]\ntestpaths = pkg/{a,b}/tests\n',
    'uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    'pkg/a/tests/test_x.py': 'def test_x():\n    assert True\n',
  });
  const indetRes = await indeterminateTestpaths.init();
  assert.equal(indetRes.exit, EXIT.passed, JSON.stringify(indetRes.answer));
  assert.deepEqual(indeterminateTestpaths.stack().commands, [UV_COMMAND]);
  assert.equal(indetRes.answer.notRun, undefined);

  // Codex 2 Major 1 (both directions with Python preset): helper files under tests/ never tip
  // Rule 1, while custom python_files tests are counted accurately by the preset.
  const helperNotCounted = decideProject(t, {
    'pytest.ini': '[pytest]\n',
    'tests/test_x.py': 'def test_x():\n    assert True\n',
    'tests/helpers.py': 'import unittest.mock\n',
    'side/Gemfile': 'gem "minitest"\n',
    'side/test/a_test.rb': 'require "minitest/autorun"\n',
    'side/test/b_test.rb': 'require "minitest/autorun"\n',
  });
  const helperRes = await helperNotCounted.init();
  assert.equal(helperRes.exit, EXIT.refused, JSON.stringify(helperRes.answer));
  assert.equal(helperRes.answer.refusal, 'stack_unsupported');

  const customPythonFilesTie = decideProject(t, {
    'pytest.ini': '[pytest]\npython_files = check_*.py\n',
    'check_a.py': 'def test_a():\n    assert True\n',
    'check_b.py': 'def test_b():\n    assert True\n',
    'side/Gemfile': 'gem "minitest"\n',
    'side/test/a_test.rb': 'require "minitest/autorun"\n',
    'side/test/b_test.rb': 'require "minitest/autorun"\n',
  });
  const customTieRes = await customPythonFilesTie.init();
  assert.equal(customTieRes.exit, EXIT.passed, JSON.stringify(customTieRes.answer));
  assert.equal(customTieRes.answer.notRun?.length, 1);

  const customPythonFilesLoses = decideProject(t, {
    'pytest.ini': '[pytest]\npython_files = check_*.py\n',
    'check_a.py': 'def test_a():\n    assert True\n',
    'side/Gemfile': 'gem "minitest"\n',
    'side/test/a_test.rb': 'require "minitest/autorun"\n',
    'side/test/b_test.rb': 'require "minitest/autorun"\n',
  });
  const customLosesRes = await customPythonFilesLoses.init();
  assert.equal(customLosesRes.exit, EXIT.refused, JSON.stringify(customLosesRes.answer));
  assert.equal(customLosesRes.answer.refusal, 'stack_unsupported');

  // Nested Python command counts from its own cwd's pytest.ini (custom python_files and testpaths).
  const nestedCustomTie = decideProject(t, {
    'pytest.ini': '[pytest]\n',
    'sub/uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    'sub/pytest.ini': '[pytest]\npython_files = check_*.py\n',
    'sub/check_a.py': 'def test_a():\n    assert True\n',
    'sub/check_b.py': 'def test_b():\n    assert True\n',
    'side/Gemfile': 'gem "minitest"\n',
    'side/test/a_test.rb': 'require "minitest/autorun"\n',
    'side/test/b_test.rb': 'require "minitest/autorun"\n',
  });
  const nestedTieRes = await nestedCustomTie.init();
  assert.equal(nestedTieRes.exit, EXIT.passed, JSON.stringify(nestedTieRes.answer));
  assert.equal(nestedCustomTie.stack().commands?.[0]?.cwd, 'sub');
  assert.equal(nestedTieRes.answer.notRun?.length, 1);

  const nestedTestpathsLoses = decideProject(t, {
    'pytest.ini': '[pytest]\n',
    'sub/uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    'sub/pytest.ini': '[pytest]\ntestpaths = tests\n',
    'sub/tests/test_a.py': 'def test_a():\n    assert True\n',
    'sub/other/test_b.py': 'def test_b():\n    assert True\n',
    'side/Gemfile': 'gem "minitest"\n',
    'side/test/a_test.rb': 'require "minitest/autorun"\n',
    'side/test/b_test.rb': 'require "minitest/autorun"\n',
  });
  const nestedLosesRes = await nestedTestpathsLoses.init();
  assert.equal(nestedLosesRes.exit, EXIT.refused, JSON.stringify(nestedLosesRes.answer));
  assert.equal(nestedLosesRes.answer.refusal, 'stack_unsupported');

  // Known zero in a nested selection (all tests excluded via addopts --ignore) must stay 0 in
  // Rule 1 instead of falling back to the generic tracked-file count.
  const nestedZeroSelected = decideProject(t, {
    'pytest.ini': '[pytest]\n',
    'sub/uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    'sub/pytest.ini': '[pytest]\naddopts = --ignore=tests --ignore=other\n',
    'sub/tests/test_a.py': 'def test_a():\n    assert True\n',
    'sub/other/test_b.py': 'def test_b():\n    assert True\n',
    'side/Gemfile': 'gem "minitest"\n',
    'side/test/a_test.rb': 'require "minitest/autorun"\n',
    'side/test/b_test.rb': 'require "minitest/autorun"\n',
  });
  const nestedZeroRes = await nestedZeroSelected.init();
  assert.equal(nestedZeroRes.exit, EXIT.refused, JSON.stringify(nestedZeroRes.answer));
  assert.equal(nestedZeroRes.answer.refusal, 'stack_unsupported');
});

test('init refuses competing Python managers, bare unsupported managers, and empty uv/Poetry repos', async (t) => {
  const competingLocks: Files = {
    'pyproject.toml': '[project]\nname = "both"\n',
    'uv.lock': 'version = 1\n',
    'poetry.lock': '[[package]]\nname = "pytest"\n',
    'tests/test_a.py': 'def test_a():\n    assert True\n',
  };
  const competingConfig: Files = {
    'pyproject.toml': '[project]\nname = "both"\n[tool.uv]\n[tool.poetry]\n',
    'tests/test_a.py': 'def test_a():\n    assert True\n',
  };
  for (const files of [competingLocks, competingConfig]) {
    const world = project(t, files);
    const { exit, answer } = await world.init();
    assert.equal(exit, EXIT.refused);
    assert.equal(answer.refusal, 'stack_unsupported');
    assert.match(answer.message, /Competing/u);
    assert.ok(world.untouched());
  }

  // Bare Pipfile without pyproject.toml/pytest.ini/requirements.txt/setup.py refuses naming Pipenv.
  const barePipenv = project(t, {
    Pipfile: '[dev-packages]\npytest = "*"\n',
    'tests/test_api.py': 'def test_ok():\n    assert True\n',
  });
  const pipenvRes = await barePipenv.init();
  assert.equal(pipenvRes.exit, EXIT.refused);
  assert.equal(pipenvRes.answer.refusal, 'stack_unsupported');
  assert.match(String(pipenvRes.answer.message), /no preset for Pipenv \(Pipfile\)/u);

  const emptyProjects: readonly Files[] = [
    {
      'pyproject.toml': '[project]\nname = "empty-uv"\n',
      'uv.lock': 'version = 1\n',
      'src/app.py': '',
    },
    {
      'pyproject.toml': '[project]\nname = "empty-poetry"\n',
      'poetry.lock': '',
      'src/app.py': '',
    },
  ];
  for (const files of emptyProjects) {
    const world = project(t, files);
    const { exit, answer } = await world.init();
    assert.equal(exit, EXIT.refused);
    assert.equal(answer.refusal, 'stack_unknown');
    assert.match(answer.message, /no test/u);
    assert.ok(world.untouched());
  }
});

test('mixed repositories report non-collected Python suites under notRun and set up runnable tests', async (t) => {
  const mixedUv: Files = {
    'web/package.json': JSON.stringify({ scripts: { test: 'node --test "test/**/*.test.js"' } }),
    'web/test/sum.test.js': '',
    'api/pyproject.toml': '[project]\nname = "api"\n',
    'api/uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    'api/tests/test_api.py': 'def test_ok():\n    assert True\n',
    'docs/pyproject.toml': '[project]\nname = "ignored"\n',
  };
  const world = project(t, mixedUv);
  const { exit, answer } = await world.init();
  assert.equal(exit, EXIT.passed, JSON.stringify(answer));
  assert.deepEqual(
    world.stack().commands!.map((c) => [c.name, c.cwd, c.tool]),
    [
      ['javascript', 'web', 'node'],
      ['pytest', 'api', 'uv'],
    ],
  );
  assert.deepEqual(world.stack().environment, UV_ENV);

  // A Ruby repository is not mistaken for Python.
  const ruby = decideProject(t, {
    Gemfile: 'source "https://rubygems.org"\n',
    'spec/app_spec.rb': '',
  });
  const refused = await ruby.init();
  assert.equal(refused.exit, EXIT.refused);
  assert.match(refused.answer.message, /Ruby/u);
  assert.doesNotMatch(refused.answer.message, /Python/u);

  // Competing lockfiles in mixed repo still refuse cleanly naming api when api holds more test files.
  const competing = decideProject(t, {
    'web/package.json': JSON.stringify({ scripts: { test: 'node --test "test/**/*.test.js"' } }),
    'web/test/sum.test.js': '',
    'api/pyproject.toml': '[project]\nname = "api"\n',
    'api/uv.lock': 'version = 1\n',
    'api/poetry.lock': '',
    'api/tests/test_api.py': 'def test_ok():\n    assert True\n',
    'api/tests/test_more.py': 'def test_more():\n    assert True\n',
  });
  const compRes = await competing.init();
  assert.equal(compRes.exit, EXIT.refused);
  assert.equal(compRes.answer.refusal, 'stack_unsupported');
  assert.match(String(compRes.answer.message), /Python in "api".*Competing lockfiles/u);

  // Nested configs, nested lockfiles, Behave, Robot, and Django tests.py beside runnable pytest
  // set up the runnable tests and name what pytest will not collect under notRun.
  for (const [label, apiFiles, expectedFile] of [
    [
      'nested lockfile beside root tests',
      {
        'api/pyproject.toml': '[project]\nname = "api"\n',
        'api/tests/test_root.py': 'def test_ok():\n    assert True\n',
        'api/services/billing/uv.lock': 'version = 1\n',
        'api/services/billing/tests/test_billing.py': 'def test_ok():\n    assert True\n',
      },
      'api/services/billing/uv.lock',
    ],
    [
      'Behave features beside pytest',
      {
        'api/pyproject.toml': '[project]\nname = "api"\n',
        'api/tests/test_api.py': 'def test_ok():\n    assert True\n',
        'api/features/checkout.feature': 'Feature: Checkout\n',
      },
      'api/features/checkout.feature',
    ],
    [
      'Robot Framework tests beside pytest',
      {
        'api/pyproject.toml': '[project]\nname = "api"\n',
        'api/tests/test_api.py': 'def test_ok():\n    assert True\n',
        'api/acceptance/order.robot': '*** Test Cases ***\n',
      },
      'api/acceptance/order.robot',
    ],
    [
      'Django tests.py beside standard test_*.py without python_files',
      {
        'api/pyproject.toml': '[project]\nname = "api"\n',
        'api/tests/test_api.py': 'def test_ok():\n    assert True\n',
        'api/billing/tests.py':
          'from django.test import TestCase\nclass BillingTests(TestCase):\n    def test_ok(self):\n        self.assertTrue(True)\n',
      },
      'api/billing/tests.py',
    ],
    [
      'nested pytest.ini in subpackage with tests',
      {
        'api/pyproject.toml': '[project]\nname = "api"\n',
        'api/tests/test_root.py': 'def test_ok():\n    assert True\n',
        'api/packages/billing/pytest.ini': '[pytest]\naddopts = -q\n',
        'api/packages/billing/tests/test_billing.py': 'def test_ok():\n    assert True\n',
      },
      'api/packages/billing/pytest.ini',
    ],
    [
      'nested pyproject.toml with [tool.pytest.ini_options] and tests',
      {
        'api/pyproject.toml': '[project]\nname = "api"\n',
        'api/tests/test_root.py': 'def test_ok():\n    assert True\n',
        'api/packages/billing/pyproject.toml':
          '[project]\nname = "billing"\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
        'api/packages/billing/tests/test_billing.py': 'def test_ok():\n    assert True\n',
      },
      'api/packages/billing/pyproject.toml',
    ],
  ] as const) {
    const partialWorld = decideProject(t, {
      'web/package.json': JSON.stringify({ scripts: { test: 'node --test "test/**/*.test.js"' } }),
      'web/test/sum.test.js': '',
      ...apiFiles,
    });
    const res = await partialWorld.init();
    assert.equal(res.exit, EXIT.passed, `${label}: ${JSON.stringify(res.answer)}`);
    assert.ok(
      res.answer.notRun.some((entry: { file: string }) => entry.file === expectedFile),
      `${label}: expected ${expectedFile} in notRun, got ${JSON.stringify(res.answer.notRun)}`,
    );
  }
});

test('V1.114 C3: empty nested lockfiles/pytest tables are ignored, nested lockfile suites get --ignore or their own cwd command', async (t) => {
  // VoiceStudio / hermes-agent / langflow shape: nested lockfile or pytest table with 0 test files
  // is ignored completely (Rule 4 — no refusal, no noisy notRun, no --ignore).
  const emptyNested = decideProject(t, {
    'pyproject.toml': '[project]\nname = "root"\n',
    'uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    'tests/test_root.py': 'def test_root():\n    assert True\n',
    '.dagger/uv.lock': 'version = 1\n',
    '.dagger/main.py': 'def build():\n    return 1\n',
    'src/backend/base/pyproject.toml':
      '[project]\nname = "base"\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
    'src/backend/base/core.py': 'def run():\n    return 2\n',
  });
  const emptyRes = await emptyNested.init();
  assert.equal(emptyRes.exit, EXIT.passed, JSON.stringify(emptyRes.answer));
  assert.equal(emptyRes.answer.notRun, undefined);
  assert.deepEqual(emptyNested.stack().commands, [UV_COMMAND]);

  // ragflow shape: root tests + nested sdk/python/uv.lock WITH tests -> root uv command excludes
  // sdk/python via --ignore=sdk/python and names sdk/python/uv.lock under notRun.
  const ragflow = decideProject(t, {
    'pyproject.toml': '[project]\nname = "ragflow"\n',
    'uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    'test/test_core.py': 'def test_core():\n    assert True\n',
    'sdk/python/uv.lock': 'version = 1\n',
    'sdk/python/test/test_sdk.py': 'def test_sdk():\n    assert True\n',
  });
  const ragRes = await ragflow.init();
  assert.equal(ragRes.exit, EXIT.passed, JSON.stringify(ragRes.answer));
  assert.ok(
    ragflow.stack().commands![0]!.args?.includes('--ignore=sdk/python'),
    JSON.stringify(ragflow.stack().commands),
  );
  assert.deepEqual(ragRes.answer.notRun, [
    {
      technology: 'Python',
      folder: 'sdk/python',
      file: 'sdk/python/uv.lock',
      reason: 'has its own Python lockfile that the root command does not run',
    },
  ]);

  // deepseek-harness shape: root has no Python tests, ONLY nested python/sdk/uv.lock has tests ->
  // configures uv directly with cwd: "python/sdk".
  const nestedOnly = decideProject(t, {
    'pyproject.toml': '[project]\nname = "root"\n',
    'python/sdk/uv.lock': 'version = 1\n',
    'python/sdk/tests/test_sdk.py': 'def test_sdk():\n    assert True\n',
  });
  const nestedRes = await nestedOnly.init();
  assert.equal(nestedRes.exit, EXIT.passed, JSON.stringify(nestedRes.answer));
  assert.equal(nestedRes.answer.notRun, undefined);
  assert.deepEqual(nestedOnly.stack().commands, [{ ...UV_COMMAND, cwd: 'python/sdk' }]);
  assert.deepEqual(nestedOnly.stack().environment, UV_ENV);
});

test('V1.114 N5 and _vendored/: refuses Django manage.py without pytest, reads tox.ini --ds/--ignore, and ignores _vendored/', async (t) => {
  // cmu-db/dbdb.io shape: uv + Django manage.py without pytest declared refuses with manage.py line.
  const dbdb = project(t, {
    'pyproject.toml': '[project]\nname = "dbdb"\ndependencies = ["django==6.0"]\n',
    'uv.lock': 'version = 1\n[[package]]\nname = "django"\n',
    'manage.py': '#!/usr/bin/env python\n',
    'dbdb/core/test_views.py':
      'from django.test import TestCase\nclass T(TestCase):\n    def test_ok(self):\n        pass\n',
  });
  const dbdbRes = await dbdb.init();
  assert.equal(dbdbRes.exit, EXIT.refused, JSON.stringify(dbdbRes.answer));
  assert.equal(dbdbRes.answer.refusal, 'stack_unsupported');
  assert.match(String(dbdbRes.answer.message), /Django manage\.py without pytest declared/u);
  assert.match(
    String(dbdbRes.answer.message),
    /uv run --offline --no-sync python manage\.py test/u,
  );
  assert.ok(dbdb.untouched());

  // jazzband/django-invitations shape: tox.ini defines multiple Django --ds/--ignore pytest variants
  // while [pytest] has no DJANGO_SETTINGS_MODULE -> refuses naming both variants and a runnable line.
  const djangoInvitations = project(t, {
    'pyproject.toml': '[tool.poetry.group.dev.dependencies]\npytest = "^7.1.1"\n',
    'poetry.lock': '[[package]]\nname = "pytest"\n',
    'tox.ini': [
      '[pytest]',
      'python_files = tests.py test_*.py',
      '[testenv]',
      'commands =',
      '    backendBasic: pytest --ignore=tests/allauth/ --ds=test_settings tests',
      '    backendAllauth: pytest --ignore=tests/basic/ --ds=test_allauth_settings tests',
    ].join('\n'),
    'tests/basic/tests.py': 'def test_basic():\n    assert True\n',
    'tests/allauth/tests.py': 'def test_allauth():\n    assert True\n',
  });
  const invRes = await djangoInvitations.init();
  assert.equal(invRes.exit, EXIT.refused, JSON.stringify(invRes.answer));
  assert.equal(invRes.answer.refusal, 'stack_unsupported');
  assert.match(String(invRes.answer.message), /--ds=test_settings/u);
  assert.match(String(invRes.answer.message), /--ds=test_allauth_settings/u);
  assert.match(String(invRes.answer.message), /--ignore=tests\/allauth/u);
  // An example for the first environment would leave out the tests of the second.
  assert.match(String(invRes.answer.message), /Name one command that runs them all/u);
  assert.doesNotMatch(String(invRes.answer.message), /--test-command "/u);

  // Single unambiguous tox.ini --ds and --ignore -> passes them to pytest and names ignored folder.
  const singleTox = project(t, {
    'pyproject.toml': '[project]\nname = "dj"\n[dependency-groups]\ndev = ["pytest==9.0.0"]\n',
    'tox.ini': [
      '[pytest]',
      'python_files = test_*.py',
      '[testenv]',
      'commands =',
      '    pytest --ds=proj.test_settings --ignore=tests/slow/ tests',
    ].join('\n'),
    'tests/test_fast.py': 'def test_fast():\n    assert True\n',
    'tests/slow/test_slow.py': 'def test_slow():\n    assert True\n',
  });
  const toxRes = await singleTox.init();
  assert.equal(toxRes.exit, EXIT.passed, JSON.stringify(toxRes.answer));
  assert.ok(singleTox.stack().commands![0]!.args?.includes('--ds=proj.test_settings'));
  assert.ok(singleTox.stack().commands![0]!.args?.includes('--ignore=tests/slow'));
  assert.deepEqual(toxRes.answer.notRun, [
    {
      technology: 'Python',
      folder: 'tests/slow',
      file: 'tox.ini',
      reason: 'excludes this folder through --ignore in tox.ini',
    },
  ]);

  // microsoft/debugpy shape: nested pytest.ini under _vendored/ is ignored cleanly.
  const debugpy = project(t, {
    'pyproject.toml': '[project]\nname = "debugpy"\n',
    'pytest.ini': '[pytest]\n',
    'tests/test_attach.py': 'def test_attach():\n    assert True\n',
    'src/debugpy/_vendored/pydevd/pytest.ini': '[pytest]\n',
    'src/debugpy/_vendored/pydevd/tests/test_pydevd.py': 'def test_pydevd():\n    assert True\n',
  });
  const dbgRes = await debugpy.init();
  assert.equal(dbgRes.exit, EXIT.passed, JSON.stringify(dbgRes.answer));
  assert.equal(dbgRes.answer.notRun, undefined);
});

test('real uv, Poetry and unittest-via-pytest JUnit reports yield the expected verdicts', async (t) => {
  const expected: [
    string,
    number,
    'passed' | 'failed' | 'blocked',
    string | null,
    number,
    number,
    number,
  ][] = [
    ['uv-green.xml', 0, 'passed', null, 5, 0, 0],
    ['uv-workspace-green.xml', 0, 'passed', null, 5, 0, 0],
    ['poetry-green.xml', 0, 'passed', null, 5, 0, 0],
    ['unittest-via-pytest-green.xml', 0, 'passed', null, 3, 0, 1],
    ['uv-mixed-skipped-xfail.xml', 0, 'passed', null, 4, 0, 2],
    ['uv-red.xml', 1, 'failed', 'red_evidence', 4, 1, 0],
    ['poetry-red.xml', 1, 'failed', 'red_evidence', 4, 1, 0],
    ['uv-syntax-error-source.xml', 2, 'failed', 'red_evidence', 0, 2, 0],
    ['uv-syntax-error-test.xml', 2, 'failed', 'red_evidence', 0, 1, 0],
    ['uv-import-error.xml', 2, 'failed', 'red_evidence', 0, 1, 0],
    ['poetry-syntax-error-source.xml', 2, 'failed', 'red_evidence', 0, 2, 0],
    ['uv-no-tests.xml', 5, 'failed', 'red_evidence', 0, 0, 0],
    ['unittest-via-pytest-setup-error.xml', 1, 'failed', 'red_evidence', 1, 1, 1],
    ['uv-all-skipped.xml', 0, 'blocked', 'no_results', 0, 0, 2],
  ];

  // Fast check of exact parsed counts on every real report fixture.
  for (const [file, , , , passed, failed, skipped] of expected) {
    const cases = junitXml(fixture(file));
    assert.deepEqual(
      {
        passed: cases.filter((c) => c.outcome === 'passed').length,
        failed: cases.filter((c) => c.outcome === 'failed').length,
        skipped: cases.filter((c) => c.outcome === 'skipped').length,
      },
      { passed, failed, skipped },
      file,
    );
  }

  // Representative end-to-end verdict checks through the command adapter + missing report.
  const endToEnd: [string, number, 'passed' | 'failed' | 'blocked', string | null, boolean][] = [
    ['uv-green.xml', 0, 'passed', null, true],
    ['uv-red.xml', 1, 'failed', 'red_evidence', true],
    ['uv-no-tests.xml', 5, 'failed', 'red_evidence', true],
    ['uv-all-skipped.xml', 0, 'blocked', 'no_results', true],
    ['missing', 0, 'blocked', 'no_results', false],
  ];

  for (const [name, exitCode, outcome, reason, writeReport] of endToEnd) {
    const plan = writeReport
      ? { write: { '{reports}/pytest.xml': fixture(name).toString('utf8') }, exit: exitCode }
      : { exit: exitCode };
    const world = commandWorld(
      t,
      { 'plan.json': JSON.stringify(plan) },
      configuration([
        command({
          name: 'pytest',
          reports: [{ files: '{reports}/pytest.xml' }],
        }),
      ]),
    );
    const { exit, line } = await world.verify();
    assert.equal(exit, outcome === 'passed' ? EXIT.passed : EXIT.domainBlocked, name);
    assert.equal(line.outcome, outcome, name);
    assert.equal(line.reason, reason, name);
    if (outcome !== 'passed') assert.equal(line.green, null, name);
  }
});

test('V1.192: Django manage.py with standard tests.py refuses accurately and pytest-django configures command stack', async (t) => {
  // Official `django-admin startproject` + `manage.py startapp blog`: blog/tests.py without pytest
  // must trigger the Django refusal (never false "no test" + broken pytest example).
  const djangoDefault = project(t, {
    'requirements.txt': 'Django==5.2.0\n',
    'manage.py': '#!/usr/bin/env python\n',
    'mysite/settings.py': 'SECRET_KEY = "dev"\n',
    'blog/tests.py':
      'from django.test import TestCase\nclass BlogSmokeTests(TestCase):\n    def test_math(self):\n        self.assertEqual(2 + 2, 4)\n',
  });
  const defaultRes = await djangoDefault.init();
  assert.equal(defaultRes.exit, EXIT.refused, JSON.stringify(defaultRes.answer));
  assert.equal(defaultRes.answer.refusal, 'stack_unsupported');
  assert.match(String(defaultRes.answer.message), /Django manage\.py without pytest declared/u);
  assert.match(String(defaultRes.answer.message), /python manage\.py test/u);
  assert.doesNotMatch(String(defaultRes.answer.message), /but no test/u);
  assert.ok(djangoDefault.untouched());

  // Same project after adding pytest-django + pytest.ini `python_files = tests.py ...`:
  // must use the command stack (NOT runner-pytest) with zero false "Temrax found no test" hint.
  const djangoPytest = project(t, {
    'requirements.txt': 'Django==5.2.0\npytest==9.2.0\npytest-django==4.11.1\n',
    'manage.py': '#!/usr/bin/env python\n',
    'pytest.ini':
      '[pytest]\nDJANGO_SETTINGS_MODULE = mysite.settings\npython_files = tests.py test_*.py *_tests.py\n',
    'mysite/settings.py': 'SECRET_KEY = "dev"\n',
    'blog/tests.py':
      'from django.test import TestCase\nclass BlogSmokeTests(TestCase):\n    def test_math(self):\n        self.assertEqual(2 + 2, 4)\n',
  });
  const pytestRes = await djangoPytest.init();
  assert.equal(pytestRes.exit, EXIT.passed, JSON.stringify(pytestRes.answer));
  assert.equal(pytestRes.answer.stack, 'command');
  assert.equal(pytestRes.answer.hint, undefined);
  assert.deepEqual(djangoPytest.stack(), {
    adapter: 'command',
    commands: [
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
    ],
    environment: ['VIRTUAL_ENV', 'CONDA_PREFIX', 'CONDA_DEFAULT_ENV', 'APPDATA'],
  });
  assert.match(djangoPytest.shown.join('\n'), /external Python virtual environment/u);
});

test('V1.192: Hatch projects declaring pytest in the default env run via hatch while markitdown/types-only Hatch envs stay standard python', async (t) => {
  // Valid Hatch project: `[tool.hatch.envs.default]` declares pytest.
  const hatchDefaultPytest = project(t, {
    'pyproject.toml': [
      '[build-system]',
      'requires = ["hatchling"]',
      'build-backend = "hatchling.build"',
      '[project]',
      'name = "hatch-demo"',
      'version = "0.1.0"',
      '[tool.hatch.envs.default]',
      'dependencies = ["pytest>=8.0"]',
    ].join('\n'),
    'src/hatch_demo/greet.py': 'def greet(name: str) -> str:\n    return f"Hello, {name}!"\n',
    'tests/test_greet.py':
      'from hatch_demo.greet import greet\ndef test_greet():\n    assert greet("world") == "Hello, world!"\n',
  });
  const hatchRes = await hatchDefaultPytest.init();
  assert.equal(hatchRes.exit, EXIT.passed, JSON.stringify(hatchRes.answer));
  assert.equal(hatchRes.answer.stack, 'command');
  assert.deepEqual(hatchDefaultPytest.stack(), {
    adapter: 'command',
    commands: [
      {
        name: 'pytest',
        tool: 'hatch',
        args: [
          'run',
          'python',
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
    ],
    environment: [
      'HATCH_DATA_DIR',
      'HATCH_CACHE_DIR',
      'HATCH_ENV_TYPE_VIRTUAL_PATH',
      'XDG_DATA_HOME',
      'XDG_CACHE_HOME',
      'APPDATA',
    ],
  });

  // Also valid: default env invokes pytest in a script or enables a feature declaring pytest.
  for (const [label, pyproject] of [
    [
      'default env feature',
      [
        '[project]',
        'name = "hatch-feat"',
        'version = "0.1.0"',
        '[project.optional-dependencies]',
        'dev = ["pytest>=8.0"]',
        '[tool.hatch.envs.default]',
        'features = ["dev"]',
      ].join('\n'),
    ],
    [
      'default env test script invoking pytest',
      [
        '[project]',
        'name = "hatch-script"',
        'version = "0.1.0"',
        '[tool.hatch.envs.default.scripts]',
        'test = "pytest tests"',
      ].join('\n'),
    ],
  ] as const) {
    const hatchValid = project(t, {
      'pyproject.toml': pyproject,
      'tests/test_ok.py': 'def test_ok():\n    assert True\n',
    });
    const validRes = await hatchValid.init();
    assert.equal(validRes.exit, EXIT.passed, `${label}: ${JSON.stringify(validRes.answer)}`);
    assert.equal(hatchValid.stack().commands![0]!.tool, 'hatch', label);
  }

  // Markitdown & non-pytest Hatch controls: types-only, empty default env, default env beside
  // hatch-test, or a help script merely echoing the word "pytest" must stay standard python.
  for (const [label, pyproject] of [
    [
      'types-only Hatch env (markitdown-mcp shape)',
      [
        '[build-system]',
        'requires = ["hatchling"]',
        'build-backend = "hatchling.build"',
        '[project]',
        'name = "markitdown-mcp"',
        'version = "0.1.0"',
        '[tool.hatch.envs.types]',
        'extra-dependencies = ["mypy>=1.0.0"]',
      ].join('\n'),
    ],
    [
      'empty default env',
      [
        '[build-system]',
        'requires = ["hatchling"]',
        'build-backend = "hatchling.build"',
        '[project]',
        'name = "hatch-empty-default"',
        'version = "0.1.0"',
        '[tool.hatch.envs.default]',
      ].join('\n'),
    ],
    [
      'default env without pytest beside hatch-test (markitdown shape)',
      [
        '[build-system]',
        'requires = ["hatchling"]',
        'build-backend = "hatchling.build"',
        '[project]',
        'name = "markitdown"',
        'version = "0.1.0"',
        '[project.optional-dependencies]',
        'all = ["beautifulsoup4"]',
        '[tool.hatch.envs.default]',
        'features = ["all"]',
        '[tool.hatch.envs.hatch-test]',
        'extra-dependencies = ["pytest", "pyyaml"]',
      ].join('\n'),
    ],
    [
      'help script echoing the word pytest',
      [
        '[project]',
        'name = "hatch-echo"',
        'version = "0.1.0"',
        '[tool.hatch.envs.default.scripts]',
        'help = "echo run pytest in the tests environment"',
      ].join('\n'),
    ],
  ] as const) {
    const pipTwin = project(t, {
      'pyproject.toml': pyproject,
      'tests/test_ok.py': 'def test_ok():\n    assert True\n',
    });
    const res = await pipTwin.init();
    assert.equal(res.exit, EXIT.passed, `${label}: ${JSON.stringify(res.answer)}`);
    assert.equal(pipTwin.read(), PYTHON_BEFORE, label);
  }

  // Control: a plain pip project using hatchling only as build-backend (no [tool.hatch.envs])
  // must stay byte-for-byte on the standard python adapter.
  const hatchlingOnly = project(t, {
    'pyproject.toml': [
      '[build-system]',
      'requires = ["hatchling"]',
      'build-backend = "hatchling.build"',
      '[project]',
      'name = "plain-hatchling"',
      'version = "0.1.0"',
    ].join('\n'),
    'tests/test_ok.py': 'def test_ok():\n    assert True\n',
  });
  const plainRes = await hatchlingOnly.init();
  assert.equal(plainRes.exit, EXIT.passed, JSON.stringify(plainRes.answer));
  assert.equal(hatchlingOnly.read(), PYTHON_BEFORE);

  // Control: uv.lock wins over leftover [tool.hatch.envs] sections (both default and types).
  for (const [label, hatchSection] of [
    ['uv over default hatch env', '[tool.hatch.envs.default]\ndependencies = ["pytest==9.2.0"]'],
    ['uv over hatch types env', '[tool.hatch.envs.types]\ndependencies = ["mypy"]'],
  ] as const) {
    const uvOverHatch = project(t, {
      'pyproject.toml': [
        '[project]',
        'name = "uv-migrated"',
        '[dependency-groups]',
        'dev = ["pytest==9.2.0"]',
        hatchSection,
      ].join('\n'),
      'uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
      'tests/test_ok.py': 'def test_ok():\n    assert True\n',
    });
    const uvRes = await uvOverHatch.init();
    assert.equal(uvRes.exit, EXIT.passed, `${label}: ${JSON.stringify(uvRes.answer)}`);
    assert.deepEqual(uvOverHatch.stack().commands, [UV_COMMAND], label);
  }
});

test('V1.192: Conda environment.yml projects use command stack with CONDA_PREFIX and uv/Poetry print worktree sync advice', async (t) => {
  const condaProject = project(t, {
    'environment.yml':
      'name: datakit\nchannels:\n  - conda-forge\ndependencies:\n  - python=3.13\n  - pytest\n',
    'pyproject.toml': '[project]\nname = "datakit"\nversion = "0.1.0"\n',
    'tests/test_datakit.py': 'def test_mean():\n    assert True\n',
  });
  const condaRes = await condaProject.init();
  assert.equal(condaRes.exit, EXIT.passed, JSON.stringify(condaRes.answer));
  assert.equal(condaRes.answer.stack, 'command');
  assert.deepEqual(condaProject.stack(), {
    adapter: 'command',
    commands: [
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
    ],
    environment: ['VIRTUAL_ENV', 'CONDA_PREFIX', 'CONDA_DEFAULT_ENV', 'APPDATA'],
  });
  assert.match(condaProject.shown.join('\n'), /Conda environment activated/u);

  // Pure Conda projects with only environment.yml or environment.yaml (no pyproject.toml)
  // still select the Conda Python command stack.
  for (const manifest of ['environment.yml', 'environment.yaml'] as const) {
    const condaOnly = project(t, {
      [manifest]:
        'name: datakit\nchannels:\n  - conda-forge\ndependencies:\n  - python=3.13\n  - pytest\n',
      'tests/test_datakit.py': 'def test_mean():\n    assert True\n',
    });
    const condaOnlyRes = await condaOnly.init();
    assert.equal(
      condaOnlyRes.exit,
      EXIT.passed,
      `${manifest}: ${JSON.stringify(condaOnlyRes.answer)}`,
    );
    assert.equal(condaOnlyRes.answer.stack, 'command', manifest);
    assert.deepEqual(condaOnly.stack().environment, [
      'VIRTUAL_ENV',
      'CONDA_PREFIX',
      'CONDA_DEFAULT_ENV',
      'APPDATA',
    ]);
  }

  // Control: generic or nested-dependencies environment.yml never triggers Conda on a normal Python project.
  for (const yaml of [
    'stage: staging\nregion: eu-central-1\n',
    'name: ci\ndependencies:\n  - redis\n',
    'staging:\n  dependencies:\n    - python=3.13\n',
  ]) {
    const nonConda = project(t, {
      'environment.yml': yaml,
      'pyproject.toml': '[project]\nname = "app"\nversion = "0.1.0"\n',
      'tests/test_app.py': 'def test_ok():\n    assert True\n',
    });
    const nonCondaRes = await nonConda.init();
    assert.equal(nonCondaRes.exit, EXIT.passed, JSON.stringify(nonCondaRes.answer));
    assert.equal(nonConda.read(), PYTHON_BEFORE);
  }

  // Control: a non-Conda environment.yml alone never claims Python (with or without stray Python tests).
  const redisOnly = project(t, {
    'README.md': '# Demo\n',
    'environment.yml': 'name: ci\ndependencies:\n  - redis\n',
  });
  const redisOnlyRes = await redisOnly.init();
  assert.equal(redisOnlyRes.exit, EXIT.refused);
  assert.equal(redisOnlyRes.answer.refusal, 'stack_unknown');
  assert.match(redisOnlyRes.answer.message, /recognizes no project here/u);

  const redisWithPyTest = project(t, {
    'README.md': '# Demo\n',
    'environment.yml': 'name: ci\ndependencies:\n  - redis\n',
    'tests/test_math.py': 'def test_math():\n    assert True\n',
  });
  const redisWithPyTestRes = await redisWithPyTest.init();
  assert.equal(redisWithPyTestRes.exit, EXIT.refused);
  assert.equal(redisWithPyTestRes.answer.refusal, 'stack_unknown');
  assert.match(redisWithPyTestRes.answer.message, /recognizes no project here.*test_math\.py/u);

  // uv and Poetry projects note the fresh-worktree sync command up front.
  const uvProject = project(t, {
    'pyproject.toml': '[project]\nname = "acme"\n[dependency-groups]\ndev = ["pytest==9.2.0"]\n',
    'uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    'tests/test_app.py': 'def test_ok():\n    assert True\n',
  });
  assert.equal((await uvProject.init()).exit, EXIT.passed);
  assert.match(uvProject.shown.join('\n'), /uv sync/u);

  const poetryProject = project(t, {
    'pyproject.toml': '[tool.poetry.group.dev.dependencies]\npytest = "^9.0"\n',
    'poetry.lock': '[[package]]\nname = "pytest"\n',
    'tests/test_app.py': 'def test_ok():\n    assert True\n',
  });
  assert.equal((await poetryProject.init()).exit, EXIT.passed);
  assert.match(poetryProject.shown.join('\n'), /poetry install/u);
});

test('V1.148: narrows Makefile, tox, nox and workflow suite splits and names excluded suites in notRun', async (t) => {
  // Class 1 (langchain-style): Makefile TEST_FILE ?= tests/unit_tests/ beside integration_tests and benchmarks.
  const langchainStyle = decideProject(t, {
    'libs/core/pyproject.toml':
      '[project]\nname = "core"\n[dependency-groups]\ntest = ["pytest==9.0.0"]\n',
    'libs/core/uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    'libs/core/Makefile': [
      'TEST_FILE ?= tests/unit_tests/',
      'PYTEST_EXTRA ?=',
      'test tests:',
      '\tenv -u API_KEY uv run --group test pytest -n auto $(PYTEST_EXTRA) $(TEST_FILE)',
      'integration_tests:',
      '\tuv run --group test pytest tests/integration_tests',
    ].join('\n'),
    'libs/core/tests/unit_tests/test_core.py': 'def test_core():\n    assert True\n',
    'libs/core/tests/integration_tests/test_live.py': 'def test_live():\n    assert True\n',
    'libs/core/tests/benchmarks/test_bench.py': 'def test_bench():\n    assert True\n',
  });
  const lcRes = await langchainStyle.init();
  assert.equal(lcRes.exit, EXIT.passed, JSON.stringify(lcRes.answer));
  assert.deepEqual(langchainStyle.stack().commands, [
    {
      ...UV_COMMAND,
      cwd: 'libs/core',
      args: [
        'run',
        '--offline',
        '--no-sync',
        'python',
        '-B',
        '-m',
        'pytest',
        'tests/unit_tests',
        '-o',
        'cache_dir={reports}/pytest-cache',
        '--junitxml={reports}/pytest.xml',
      ],
    },
  ]);
  const lcNotRunFolders = lcRes.answer.notRun.map((e: { folder: string }) => e.folder);
  assert.ok(
    lcNotRunFolders.includes('libs/core/tests/integration_tests'),
    JSON.stringify(lcRes.answer.notRun),
  );
  assert.ok(
    lcNotRunFolders.includes('libs/core/tests/benchmarks'),
    JSON.stringify(lcRes.answer.notRun),
  );

  // Nested lockfile under a root pyproject.toml with no root tests uses the exact same suite split.
  const rootWithNestedMake = decideProject(t, {
    'pyproject.toml': '[project]\nname = "mono"\n',
    'packages/svc/pyproject.toml':
      '[project]\nname = "svc"\n[dependency-groups]\ndev = ["pytest==9.0.0"]\n',
    'packages/svc/uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    'packages/svc/Makefile': 'test:\n\tuv run pytest tests/unit_tests\n',
    'packages/svc/tests/unit_tests/test_svc.py': 'def test_svc():\n    assert True\n',
    'packages/svc/tests/integration_tests/test_int.py': 'def test_int():\n    assert True\n',
  });
  const nestedRes = await rootWithNestedMake.init();
  assert.equal(nestedRes.exit, EXIT.passed, JSON.stringify(nestedRes.answer));
  assert.ok(
    rootWithNestedMake.stack().commands![0]!.args!.includes('tests/unit_tests'),
    JSON.stringify(rootWithNestedMake.stack().commands),
  );
  assert.ok(
    nestedRes.answer.notRun.some(
      (e: { folder: string }) => e.folder === 'packages/svc/tests/integration_tests',
    ),
    JSON.stringify(nestedRes.answer.notRun),
  );

  // Class 2 (langflow-style): Makefile unit_tests with path, --ignore, -m, continuations, and optional vars.
  const langflowStyle = decideProject(t, {
    'pyproject.toml': [
      '[project]',
      'name = "flow"',
      '[dependency-groups]',
      'dev = ["pytest==9.0.0"]',
      '[tool.pytest.ini_options]',
      'testpaths = ["src/backend/tests", "src/lfx/tests"]',
    ].join('\n'),
    'uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    Makefile: [
      'unit_tests: ## run unit tests',
      '\t@EXTRA_ARGS=""',
      '\t@if [ "$(async)" = "true" ]; then \\',
      '\t\tEXTRA_ARGS="$$EXTRA_ARGS -n auto"; \\',
      '\tfi; \\',
      '\tuv run pytest src/backend/tests/unit \\',
      '\t--ignore=src/backend/tests/integration \\',
      '\t--ignore=src/backend/tests/unit/template \\',
      '\t$$EXTRA_ARGS \\',
      "\t--instafail -ra -m 'not api_key_required' $(args)",
      'tests:',
      '\tmake unit_tests',
      '\tmake integration_tests',
    ].join('\n'),
    'src/backend/tests/unit/test_flow.py': 'def test_flow():\n    assert True\n',
    'src/backend/tests/unit/template/test_tpl.py': 'def test_tpl():\n    assert True\n',
    'src/backend/tests/integration/test_api.py': 'def test_api():\n    assert True\n',
    'src/lfx/tests/unit/test_lfx.py': 'def test_lfx():\n    assert True\n',
  });
  const lfRes = await langflowStyle.init();
  assert.equal(lfRes.exit, EXIT.passed, JSON.stringify(lfRes.answer));
  assert.deepEqual(langflowStyle.stack().commands![0]!.args, [
    'run',
    '--offline',
    '--no-sync',
    'python',
    '-B',
    '-m',
    'pytest',
    'src/backend/tests/unit',
    '--ignore=src/backend/tests/unit/template',
    '-m',
    'not api_key_required',
    '-o',
    'cache_dir={reports}/pytest-cache',
    '--junitxml={reports}/pytest.xml',
  ]);
  const lfNotRun = lfRes.answer.notRun as { folder: string; reason: string }[];
  assert.ok(
    lfNotRun.some((e) => e.folder === 'src/backend/tests/integration'),
    JSON.stringify(lfNotRun),
  );
  assert.ok(
    lfNotRun.some((e) => e.folder === 'src/backend/tests/unit/template'),
    JSON.stringify(lfNotRun),
  );
  assert.ok(
    lfNotRun.some((e) => e.folder === 'src/lfx/tests/unit'),
    JSON.stringify(lfNotRun),
  );
  assert.ok(
    lfNotRun.some((e) => e.reason.includes('not api_key_required')),
    JSON.stringify(lfNotRun),
  );

  // Class 3 (transformers-style): --doctest-glob='**/*.md' without testpaths + Makefile `./tests/`.
  const transformersStyle = decideProject(t, {
    'pyproject.toml':
      '[project]\nname = "models"\n[tool.pytest.ini_options]\naddopts = "--doctest-glob=\'**/*.md\'"\n',
    Makefile: 'test:\n\tpython -m pytest -p random_order -n auto ./tests/\n',
    'docs/guide.md': '# Guide\n',
    'tests/test_model.py': 'def test_model():\n    assert True\n',
  });
  const tfRes = await transformersStyle.init();
  assert.equal(tfRes.exit, EXIT.passed, JSON.stringify(tfRes.answer));
  assert.equal(tfRes.answer.stack, 'command');
  assert.deepEqual(transformersStyle.stack().commands, [
    {
      name: 'python',
      tool: 'python',
      args: [
        '-B',
        '-m',
        'pytest',
        'tests',
        '-o',
        'cache_dir={reports}/pytest-cache',
        '--junitxml={reports}/pytest.xml',
      ],
      format: 'junit-xml',
      reports: [{ files: '{reports}/pytest.xml' }],
    },
  ]);
  assert.ok(
    tfRes.answer.notRun.some((e: { reason: string }) => e.reason.includes('**/*.md')),
    JSON.stringify(tfRes.answer.notRun),
  );

  // tox.ini, noxfile.py, and workflow -m / path narrowing.
  const toxFiltered = decideProject(t, {
    'pyproject.toml': '[project]\nname = "tox-m"\n',
    'tox.ini': '[testenv]\ncommands = pytest -m "not slow"\n',
    'tests/test_fast.py': 'def test_fast():\n    assert True\n',
  });
  const toxRes = await toxFiltered.init();
  assert.equal(toxRes.exit, EXIT.passed, JSON.stringify(toxRes.answer));
  assert.equal(toxRes.answer.stack, 'command');
  assert.ok(toxFiltered.stack().commands![0]!.args!.includes('-m'));
  assert.ok(toxFiltered.stack().commands![0]!.args!.includes('not slow'));
  assert.ok(
    toxRes.answer.notRun.some(
      (e: { file: string; reason: string }) =>
        e.file === 'tox.ini' && e.reason.includes('not slow'),
    ),
  );

  const noxNarrowed = decideProject(t, {
    'pyproject.toml': '[project]\nname = "nox-unit"\n',
    'noxfile.py': 'def tests(session):\n    session.run("pytest", "tests/unit")\n',
    'tests/unit/test_u.py': 'def test_u():\n    assert True\n',
    'tests/integration/test_i.py': 'def test_i():\n    assert True\n',
  });
  const noxRes = await noxNarrowed.init();
  assert.equal(noxRes.exit, EXIT.passed, JSON.stringify(noxRes.answer));
  assert.ok(noxNarrowed.stack().commands![0]!.args!.includes('tests/unit'));
  assert.ok(
    noxRes.answer.notRun.some(
      (e: { folder: string; file: string }) =>
        e.folder === 'tests/integration' && e.file === 'noxfile.py',
    ),
  );

  const workflowFiltered = decideProject(t, {
    'pyproject.toml': '[project]\nname = "wf-m"\n',
    '.github/workflows/test.yml': 'jobs:\n  test:\n    steps:\n      - run: pytest -m "not live"\n',
    'tests/test_core.py': 'def test_core():\n    assert True\n',
  });
  const wfRes = await workflowFiltered.init();
  assert.equal(wfRes.exit, EXIT.passed, JSON.stringify(wfRes.answer));
  assert.ok(workflowFiltered.stack().commands![0]!.args!.includes('not live'));
});

test('V1.148: refuses separated suites without a plain narrow command and prints the project line', async (t) => {
  // Class 4 (dify/api-style): unit_tests beside integration_tests and e2e_tests with no build command.
  const folderSplitOnly = decideProject(t, {
    'pyproject.toml': '[project]\nname = "api"\n[dependency-groups]\ndev = ["pytest==9.0.0"]\n',
    'uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    'tests/unit_tests/test_u.py': 'def test_u():\n    assert True\n',
    'tests/integration_tests/test_i.py': 'def test_i():\n    assert True\n',
    'tests/e2e_tests/test_e.py': 'def test_e():\n    assert True\n',
  });
  const splitRes = await folderSplitOnly.init();
  assert.equal(splitRes.exit, EXIT.refused, JSON.stringify(splitRes.answer));
  assert.equal(splitRes.answer.refusal, 'stack_unsupported');
  assert.match(String(splitRes.answer.message), /tests\/e2e_tests/u);
  assert.match(String(splitRes.answer.message), /tests\/integration_tests/u);
  assert.match(
    String(splitRes.answer.message),
    /--test-command "uv run --offline --no-sync python -B -m pytest tests\/unit_tests/u,
  );

  // Rule 1 counterpart (dify layout): larger JS suite + clean agent keeps going and names api in notRun.
  const difyMixed = decideProject(t, {
    'web/package.json': JSON.stringify({ scripts: { test: 'node --test "test/**/*.test.js"' } }),
    'web/test/a.test.js': '',
    'web/test/b.test.js': '',
    'web/test/c.test.js': '',
    'web/test/d.test.js': '',
    'api/pyproject.toml': '[project]\nname = "api"\n[dependency-groups]\ndev = ["pytest==9.0.0"]\n',
    'api/uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    'api/tests/unit_tests/test_u.py': 'def test_u():\n    assert True\n',
    'api/tests/e2e_tests/test_e.py': 'def test_e():\n    assert True\n',
    'agent/pyproject.toml':
      '[project]\nname = "agent"\n[dependency-groups]\ndev = ["pytest==9.0.0"]\n',
    'agent/uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    'agent/tests/local/test_l.py': 'def test_l():\n    assert True\n',
    'agent/tests/integration/test_i.py': 'def test_i():\n    assert True\n',
  });
  const difyRes = await difyMixed.init();
  assert.equal(difyRes.exit, EXIT.passed, JSON.stringify(difyRes.answer));
  const difyCwds = difyMixed.stack().commands!.map((c) => c.cwd);
  assert.ok(difyCwds.includes('web') && difyCwds.includes('agent') && !difyCwds.includes('api'));
  assert.ok(
    difyRes.answer.notRun.some((e: { folder: string }) => e.folder === 'api'),
    JSON.stringify(difyRes.answer.notRun),
  );

  // Class 5 (ragflow-style): playwright/integration/benchmark/testcases with workflow non-unit pytest line.
  const ragflowStyle = decideProject(t, {
    'pyproject.toml':
      '[project]\nname = "rag"\n[dependency-groups]\ndev = ["pytest==9.0.0"]\n[tool.pytest.ini_options]\ntestpaths = ["test"]\n',
    'uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    '.github/workflows/sep-tests.yml': [
      'jobs:',
      '  sdk:',
      '    steps:',
      '      - run: |',
      '          uv run --no-sync python -m pytest -s --level=p2 test/testcases/test_sdk_api 2>&1 | tee sdk.log',
    ].join('\n'),
    'test/test_unit.py': 'def test_u():\n    assert True\n',
    'test/playwright/test_ui.py': 'def test_ui():\n    assert True\n',
    'test/integration/test_int.py': 'def test_int():\n    assert True\n',
    'test/benchmark/test_bm.py': 'def test_bm():\n    assert True\n',
    'test/testcases/test_sdk_api/test_sdk.py': 'def test_sdk():\n    assert True\n',
  });
  const rfRes = await ragflowStyle.init();
  assert.equal(rfRes.exit, EXIT.refused, JSON.stringify(rfRes.answer));
  assert.equal(rfRes.answer.refusal, 'stack_unsupported');
  assert.match(String(rfRes.answer.message), /test\/playwright/u);
  assert.match(
    String(rfRes.answer.message),
    /uv run --no-sync python -m pytest -s --level=p2 test\/testcases\/test_sdk_api/u,
  );
  assert.doesNotMatch(String(rfRes.answer.message), /2>&1/u);

  // Class 6 (hermes-agent-style): workflow -> justfile -> scripts/run_tests.sh + tests/e2e + dynamic live workflow.
  const hermesStyle = decideProject(t, {
    'pyproject.toml':
      '[project]\nname = "agent"\n[dependency-groups]\ndev = ["pytest==9.0.0"]\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
    'uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    'scripts/run_tests.sh': '#!/usr/bin/env bash\npython -m pytest "$@"\n',
    justfile: 'test-all:\n    scripts/run_tests.sh\n',
    '.github/workflows/tests.yml': 'jobs:\n  test:\n    steps:\n      - run: just test-all\n',
    '.github/workflows/live-providers.yml':
      'jobs:\n  live:\n    steps:\n      - run: python -m pytest "${args[@]}"\n',
    'tests/agent/test_core.py': 'def test_core():\n    assert True\n',
    'tests/e2e/test_full.py': 'def test_full():\n    assert True\n',
  });
  const heRes = await hermesStyle.init();
  assert.equal(heRes.exit, EXIT.refused, JSON.stringify(heRes.answer));
  assert.equal(heRes.answer.refusal, 'stack_unsupported');
  assert.match(String(heRes.answer.message), /tests\/e2e/u);
  assert.match(String(heRes.answer.message), /scripts\/run_tests\.sh/u);
  assert.match(String(heRes.answer.message), /--ignore=tests\/e2e/u);

  // Refusal twins: dynamic Makefile target variable & multi-command/glob Makefile target.
  const dynamicMake = decideProject(t, {
    'pyproject.toml': '[project]\nname = "dyn"\n',
    Makefile: 'TEST_FILE = $(shell find tests -name "test_*.py")\ntest:\n\tpytest $(TEST_FILE)\n',
    'tests/unit_tests/test_u.py': 'def test_u():\n    assert True\n',
    'tests/integration_tests/test_i.py': 'def test_i():\n    assert True\n',
  });
  const dynRes = await dynamicMake.init();
  assert.equal(dynRes.exit, EXIT.refused, JSON.stringify(dynRes.answer));
  assert.match(String(dynRes.answer.message), /Makefile/u);

  const multiCmdMake = decideProject(t, {
    'pyproject.toml': '[project]\nname = "multi"\n',
    Makefile: [
      'test:',
      '\tpytest tests/unit_tests providers/*/tests/unit_tests --ignore=tests/unit_tests/ctrl; \\',
      '\tpytest tests/unit_tests/ctrl',
    ].join('\n'),
    'tests/unit_tests/test_u.py': 'def test_u():\n    assert True\n',
    'tests/unit_tests/ctrl/test_c.py': 'def test_c():\n    assert True\n',
    'tests/integration_tests/test_i.py': 'def test_i():\n    assert True\n',
  });
  const multiRes = await multiCmdMake.init();
  assert.equal(multiRes.exit, EXIT.refused, JSON.stringify(multiRes.answer));
  assert.match(String(multiRes.answer.message), /Makefile/u);

  // Isolated refusal cases so each split branch is proven on its own:
  // (a) unit_tests beside integration_tests only (no e2e folder)
  const unitAndIntegrationOnly = decideProject(t, {
    'pyproject.toml': '[project]\nname = "ui"\n',
    'tests/unit_tests/test_u.py': 'def test_u():\n    assert True\n',
    'tests/integration_tests/test_i.py': 'def test_i():\n    assert True\n',
  });
  const uiRes = await unitAndIntegrationOnly.init();
  assert.equal(uiRes.exit, EXIT.refused, JSON.stringify(uiRes.answer));
  assert.match(String(uiRes.answer.message), /tests\/integration_tests/u);

  // (b) e2e folder alone beside normal tests (no unit/integration folder, no custom runner)
  const e2eAlone = decideProject(t, {
    'pyproject.toml': '[project]\nname = "e2e"\n',
    'tests/app/test_a.py': 'def test_a():\n    assert True\n',
    'tests/e2e/test_e.py': 'def test_e():\n    assert True\n',
  });
  const e2eRes = await e2eAlone.init();
  assert.equal(e2eRes.exit, EXIT.refused, JSON.stringify(e2eRes.answer));
  assert.match(String(e2eRes.answer.message), /tests\/e2e/u);

  // (c) single Makefile pytest command with a glob path (never narrowed or treated as bare)
  const globMake = decideProject(t, {
    'pyproject.toml': '[project]\nname = "glob"\n',
    Makefile: 'test:\n\tpytest test*\n',
    'tests/test_a.py': 'def test_a():\n    assert True\n',
  });
  const globMakeRes = await globMake.init();
  assert.equal(globMakeRes.exit, EXIT.refused, JSON.stringify(globMakeRes.answer));
  assert.match(String(globMakeRes.answer.message), /Makefile/u);

  // (d) single Makefile pytest command pointing at a non-unit integration folder (never auto-narrowed)
  const nonUnitTarget = decideProject(t, {
    'pyproject.toml': '[project]\nname = "nonunit"\n',
    Makefile: 'test:\n\tpytest tests/integration_tests\n',
    'tests/unit_tests/test_u.py': 'def test_u():\n    assert True\n',
    'tests/integration_tests/test_i.py': 'def test_i():\n    assert True\n',
  });
  const nonUnitRes = await nonUnitTarget.init();
  assert.equal(nonUnitRes.exit, EXIT.refused, JSON.stringify(nonUnitRes.answer));
  assert.match(String(nonUnitRes.answer.message), /tests\/integration_tests/u);
});

test('V1.148: preserves plain bare pytest for healthy projects without suite splits or with bare CI/Makefile', async (t) => {
  // Positive control 1 (troposphere-style): Makefile `pytest tests` when all tests already live in tests/.
  const troposphereStyle = project(t, {
    'pyproject.toml': '[project]\nname = "tropo"\n',
    Makefile: 'test:\n\t@pytest tests\n',
    'tests/test_stack.py': 'def test_stack():\n    assert True\n',
  });
  const trRes = await troposphereStyle.init();
  assert.equal(trRes.exit, EXIT.passed, JSON.stringify(trRes.answer));
  assert.equal(trRes.answer.stack, 'python');
  assert.equal(troposphereStyle.read(), PYTHON_BEFORE);

  // Positive control 2 (spec-kit-style): tests/unit + tests/integration, but CI runs bare pytest.
  const specKitStyle = project(t, {
    'pyproject.toml':
      '[project]\nname = "spec"\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
    '.github/workflows/test.yml':
      'jobs:\n  pytest:\n    steps:\n      - run: uv run pytest -n auto\n',
    'tests/unit/test_u.py': 'def test_u():\n    assert True\n',
    'tests/integration/test_i.py': 'def test_i():\n    assert True\n',
  });
  const skRes = await specKitStyle.init();
  assert.equal(skRes.exit, EXIT.passed, JSON.stringify(skRes.answer));
  assert.equal(skRes.answer.stack, 'python');

  // Positive control 3 (yt-dlp-style): Makefile `PYTHON ?= /usr/bin/env python3` + bare pytest overrides helper script in CI.
  const ytDlpStyle = project(t, {
    'pyproject.toml': '[project]\nname = "yt"\n[dependency-groups]\ndev = ["pytest==9.0.0"]\n',
    'uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    Makefile: 'PYTHON ?= /usr/bin/env python3\ntest:\n\t$(PYTHON) -m pytest -Werror\n',
    'devscripts/run_tests.py': 'print("runner")\n',
    '.github/workflows/quick-test.yml':
      'jobs:\n  test:\n    steps:\n      - run: python3 ./devscripts/run_tests.py core\n',
    'test/test_core.py': 'def test_core():\n    assert True\n',
  });
  const ytRes = await ytDlpStyle.init();
  assert.equal(ytRes.exit, EXIT.passed, JSON.stringify(ytRes.answer));
  assert.deepEqual(ytDlpStyle.stack().commands, [UV_COMMAND]);

  // Positive control 4 (icalendar-style): tox.ini `coverage run --module pytest []`.
  const icalStyle = project(t, {
    'pyproject.toml': '[project]\nname = "ical"\n[dependency-groups]\ntest = ["pytest==9.0.0"]\n',
    'uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    'tox.ini': '[testenv]\ncommands =\n    coverage run --branch --module pytest []\n',
    'tests/test_cal.py': 'def test_cal():\n    assert True\n',
  });
  const icRes = await icalStyle.init();
  assert.equal(icRes.exit, EXIT.passed, JSON.stringify(icRes.answer));
  assert.deepEqual(icalStyle.stack().commands, [UV_COMMAND]);

  // Positive control 5 (pyparsing-style): tox.ini runs a superset (`pytest tests examples/tiny/tests`).
  const pyparsingStyle = project(t, {
    'pyproject.toml': '[project]\nname = "parse"\n',
    'tox.ini': '[testenv]\ncommands =\n    unit: pytest tests examples/tiny/tests {posargs}\n',
    'tests/test_parse.py': 'def test_parse():\n    assert True\n',
    'examples/tiny/tests/test_tiny.py': 'def test_tiny():\n    assert True\n',
  });
  const ppRes = await pyparsingStyle.init();
  assert.equal(ppRes.exit, EXIT.passed, JSON.stringify(ppRes.answer));
  assert.equal(ppRes.answer.stack, 'python');

  // Positive control 6 (ComfyUI-style): pytest.ini configures two testpaths split across two CI workflows.
  const comfyStyle = project(t, {
    'pyproject.toml': '[project]\nname = "comfy"\n',
    'pytest.ini': '[pytest]\ntestpaths =\n  tests\n  tests-unit\n',
    '.github/workflows/test-unit.yml':
      'jobs:\n  unit:\n    steps:\n      - run: python -m pytest tests-unit\n',
    '.github/workflows/test-execution.yml':
      'jobs:\n  exec:\n    steps:\n      - run: python -m pytest tests/execution\n',
    'tests-unit/test_u.py': 'def test_u():\n    assert True\n',
    'tests/execution/test_e.py': 'def test_e():\n    assert True\n',
  });
  const cfRes = await comfyStyle.init();
  assert.equal(cfRes.exit, EXIT.passed, JSON.stringify(cfRes.answer));
  assert.equal(cfRes.answer.stack, 'python');

  // Positive control 7 (datacube-core-style): integration_tests explicitly named in testpaths.
  const datacubeStyle = project(t, {
    'pyproject.toml':
      '[project]\nname = "cube"\n[tool.pytest.ini_options]\ntestpaths = ["tests", "integration_tests"]\n',
    'tests/test_a.py': 'def test_a():\n    assert True\n',
    'integration_tests/test_b.py': 'def test_b():\n    assert True\n',
  });
  const dcRes = await datacubeStyle.init();
  assert.equal(dcRes.exit, EXIT.passed, JSON.stringify(dcRes.answer));
  assert.equal(dcRes.answer.stack, 'python');
});

test('V1.148: respects working-directory, tox changedir, nox chdir, and shell cd when resolving pytest paths', async (t) => {
  const twoSuites = {
    'pyproject.toml': '[project]\nname = "multi"\n',
    'tests/unit/test_sum.py': 'def test_sum():\n    assert True\n',
    'service/tests/unit/test_new.py': 'def test_new():\n    assert True\n',
  };

  // Codex 2 Case 1a: workflow step `working-directory: service` (before and after `run:`) selects service/tests/unit.
  for (const wfYaml of [
    [
      'jobs:',
      '  test:',
      '    steps:',
      '      - working-directory: service',
      '        run: pytest tests/unit',
    ].join('\n'),
    [
      'jobs:',
      '  test:',
      '    steps:',
      '      - run: pytest tests/unit',
      '        working-directory: service',
    ].join('\n'),
    [
      'jobs:',
      '  test:',
      '    defaults:',
      '      run:',
      '        working-directory: service',
      '    steps:',
      '      - run: pytest tests/unit',
    ].join('\n'),
  ]) {
    const wfDir = decideProject(t, {
      ...twoSuites,
      '.github/workflows/test.yml': wfYaml,
    });
    const res = await wfDir.init();
    assert.equal(res.exit, EXIT.passed, `${wfYaml}\n${JSON.stringify(res.answer)}`);
    assert.ok(
      wfDir.stack().commands![0]!.args!.includes('service/tests/unit'),
      JSON.stringify(wfDir.stack().commands),
    );
    assert.ok(
      !wfDir.stack().commands![0]!.args!.includes('tests/unit'),
      JSON.stringify(wfDir.stack().commands),
    );
    assert.ok(
      res.answer.notRun.some((e: { folder: string }) => e.folder === 'tests/unit'),
      JSON.stringify(res.answer.notRun),
    );
  }

  // Root-relative control (no working-directory) selects root tests/unit and leaves out service/tests/unit.
  const wfRoot = decideProject(t, {
    ...twoSuites,
    '.github/workflows/test.yml': 'jobs:\n  test:\n    steps:\n      - run: pytest tests/unit\n',
  });
  const wfRootRes = await wfRoot.init();
  assert.equal(wfRootRes.exit, EXIT.passed, JSON.stringify(wfRootRes.answer));
  assert.ok(wfRoot.stack().commands![0]!.args!.includes('tests/unit'));
  assert.ok(
    wfRootRes.answer.notRun.some((e: { folder: string }) => e.folder === 'service/tests/unit'),
    JSON.stringify(wfRootRes.answer.notRun),
  );

  // Codex 2 Case 1b: tox.ini `changedir = service` (both before and after `commands =`).
  for (const toxIni of [
    '[testenv]\nchangedir = service\ncommands = pytest tests/unit\n',
    '[testenv]\ncommands = pytest tests/unit\nchange_dir = service\n',
  ]) {
    const toxDir = decideProject(t, {
      ...twoSuites,
      'tox.ini': toxIni,
    });
    const res = await toxDir.init();
    assert.equal(res.exit, EXIT.passed, `${toxIni}\n${JSON.stringify(res.answer)}`);
    assert.ok(
      toxDir.stack().commands![0]!.args!.includes('service/tests/unit'),
      JSON.stringify(toxDir.stack().commands),
    );
    assert.ok(
      res.answer.notRun.some((e: { folder: string }) => e.folder === 'tests/unit'),
      JSON.stringify(res.answer.notRun),
    );
  }

  // Codex 2 Case 2: Makefile `cd tests && pytest unit` selects tests/unit and names tests/integration in notRun.
  for (const makeBody of [
    'test:\n\tcd tests && pytest unit\n',
    'test:\n\t(cd tests && pytest unit)\n',
  ]) {
    const makeCd = decideProject(t, {
      'pyproject.toml': '[project]\nname = "cd-make"\n',
      Makefile: makeBody,
      'tests/unit/test_u.py': 'def test_u():\n    assert True\n',
      'tests/integration/test_i.py': 'def test_i():\n    assert True\n',
    });
    const res = await makeCd.init();
    assert.equal(res.exit, EXIT.passed, `${makeBody}\n${JSON.stringify(res.answer)}`);
    assert.equal(res.answer.stack, 'command');
    assert.ok(
      makeCd.stack().commands![0]!.args!.includes('tests/unit'),
      JSON.stringify(makeCd.stack().commands),
    );
    assert.ok(
      res.answer.notRun.some((e: { folder: string }) => e.folder === 'tests/integration'),
      JSON.stringify(res.answer.notRun),
    );
  }

  // noxfile.py `session.chdir("service")` selects service/tests/unit.
  const noxChdir = decideProject(t, {
    ...twoSuites,
    'noxfile.py':
      'def tests(session):\n    session.chdir("service")\n    session.run("pytest", "tests/unit")\n',
  });
  const noxRes = await noxChdir.init();
  assert.equal(noxRes.exit, EXIT.passed, JSON.stringify(noxRes.answer));
  assert.ok(noxChdir.stack().commands![0]!.args!.includes('service/tests/unit'));

  // Refusal twins: dynamic working-directory, dynamic cd, and workdir with its own pytest.ini refuse with the project line.
  const dynamicWf = decideProject(t, {
    ...twoSuites,
    '.github/workflows/test.yml':
      'jobs:\n  test:\n    steps:\n      - working-directory: ${{ matrix.dir }}\n        run: pytest tests/unit\n',
  });
  const dynWfRes = await dynamicWf.init();
  assert.equal(dynWfRes.exit, EXIT.refused, JSON.stringify(dynWfRes.answer));
  assert.match(String(dynWfRes.answer.message), /pytest tests\/unit/u);

  const dynamicCdMake = decideProject(t, {
    'pyproject.toml': '[project]\nname = "dyn-cd"\n',
    Makefile: 'test:\n\tcd $$SUB && pytest unit\n',
    'tests/unit/test_u.py': 'def test_u():\n    assert True\n',
    'tests/integration/test_i.py': 'def test_i():\n    assert True\n',
  });
  const dynCdRes = await dynamicCdMake.init();
  assert.equal(dynCdRes.exit, EXIT.refused, JSON.stringify(dynCdRes.answer));
  assert.match(String(dynCdRes.answer.message), /Makefile/u);

  const nestedCfgWorkdir = decideProject(t, {
    ...twoSuites,
    'service/pytest.ini': '[pytest]\naddopts = -k fast\n',
    '.github/workflows/test.yml':
      'jobs:\n  test:\n    steps:\n      - working-directory: service\n        run: pytest tests/unit\n',
  });
  const nestedCfgRes = await nestedCfgWorkdir.init();
  assert.equal(nestedCfgRes.exit, EXIT.refused, JSON.stringify(nestedCfgRes.answer));
  assert.match(String(nestedCfgRes.answer.message), /cd service && pytest tests\/unit/u);
});

test('V1.148: a project in a folder hears the Makefile and the workflows of the repository around it', async (t) => {
  const service = {
    'svc/pyproject.toml': '[project]\nname = "svc"\n[dependency-groups]\ndev = ["pytest==9.0.0"]\n',
    'svc/uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    'svc/tests/unit/test_sum.py': 'def test_sum():\n    assert True\n',
    'svc/tests/integration/test_live.py': 'def test_live():\n    assert True\n',
  };
  const workflow = (folder: string, call: string) =>
    [
      'on: push',
      'defaults:',
      '  run:',
      `    working-directory: ${folder}`,
      'jobs:',
      '  test:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      `      - run: ${call}`,
    ].join('\n');
  const answer = async (files: Readonly<Record<string, string | undefined>>) => {
    const made = decideProject(t, { ...service, ...files });
    const { exit, answer: said } = await made.init();
    const args = exit === EXIT.passed ? made.stack().commands![0]!.args! : [];
    const paths = args.slice(args.indexOf('pytest') + 1, args.indexOf('-o'));
    return { exit, paths, message: said.message ?? '', notRun: said.notRun ?? [] };
  };

  // The line that narrows the project stands in the root, with paths from there.
  const named = await answer({
    Makefile: 'test:\n\tuv run --project svc pytest svc/tests/unit\n',
  });
  assert.deepEqual([named.exit, named.paths], [EXIT.passed, ['tests/unit']]);
  assert.ok(
    named.notRun.some(
      ({ folder, file }: { folder: string; file: string }) =>
        folder === 'svc/tests/integration' && file === 'Makefile',
    ),
    JSON.stringify(named.notRun),
  );
  const inFolder = await answer({
    '.github/workflows/ci.yml': workflow('svc', 'uv run pytest tests/unit'),
  });
  assert.deepEqual([inFolder.exit, inFolder.paths], [EXIT.passed, ['tests/unit']]);

  // Unit and integration tests in one call are one suite, and so is the bare call.
  for (const call of ['uv run pytest tests/unit tests/integration', 'uv run pytest'])
    assert.deepEqual(
      await answer({ '.github/workflows/ci.yml': workflow('svc', call) }).then((said) => [
        said.exit,
        said.paths,
      ]),
      [EXIT.passed, []],
      call,
    );

  // Two calls that keep the suites apart are refused with the line of the project.
  const apart = await answer({
    Makefile: [
      'test:',
      '\t@if [ -n "$(TARGET_TESTS)" ]; then \\',
      '\t\tuv run --project svc pytest $(TARGET_TESTS); \\',
      '\telse \\',
      '\t\tuv run --project svc pytest -n auto svc/tests/unit svc/plugins/*/tests; \\',
      '\t\tuv run --project svc pytest --start-middleware svc/tests/integration; \\',
      '\tfi',
    ].join('\n'),
  });
  assert.equal(apart.exit, EXIT.refused);
  assert.match(
    apart.message,
    /Project command in Makefile: "uv run --project svc pytest -n auto svc\/tests\/unit/u,
  );
  // The example is typed in the root.
  assert.match(apart.message, /pytest\.xml" --test-folder svc\./u);

  // What runs in the root or in another folder says nothing about this one.
  for (const files of [
    { 'other/tests/test_a.py': 'def test_a():\n    pass\n' },
    { '.github/workflows/ci.yml': workflow('other', 'uv run pytest') },
    { '.github/workflows/ci.yml': workflow('.', 'uv run pytest other/tests') },
  ]) {
    const silent = await answer(files);
    assert.equal(silent.exit, EXIT.refused);
    assert.match(silent.message, /svc\/|tests\/integration beside tests\/unit/u);
    assert.doesNotMatch(silent.message, /Project command/u);
  }
});

test('V1.148: a runner script counts for the folder it runs in, and tox arguments keep their default', async (t) => {
  const service = {
    'svc/pyproject.toml': '[project]\nname = "svc"\n[dependency-groups]\ndev = ["pytest==9.0.0"]\n',
    'svc/uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    'svc/tests/unit/test_sum.py': 'def test_sum():\n    assert True\n',
    'svc/scripts/run_tests.sh': 'pytest "$1"\n',
    'othersvc/scripts/run_tests.sh': 'pytest "$1"\n',
  };
  const say = async (steps: string) => {
    const made = decideProject(t, {
      ...service,
      '.github/workflows/ci.yml': `jobs:\n  test:\n    steps:\n      - run: ${steps}\n`,
    });
    const { exit, answer } = await made.init();
    return exit === EXIT.passed
      ? null
      : /Project command in [^:]*: "([^"]*)"/u.exec(answer.message)?.[1];
  };
  // The script of this folder, however it is reached.
  assert.equal(await say('bash svc/scripts/run_tests.sh'), 'bash svc/scripts/run_tests.sh');
  for (const steps of [
    'cd svc && bash scripts/run_tests.sh',
    'bash scripts/run_tests.sh\n        working-directory: svc',
  ])
    assert.equal(await say(steps), 'cd svc && bash scripts/run_tests.sh');
  // The one of another folder says nothing about it, not even with a name that ends the same.
  assert.equal(await say('bash othersvc/scripts/run_tests.sh'), null);

  const files = {
    'pyproject.toml': '[project]\nname = "sums"\n[dependency-groups]\ndev = ["pytest==9.0.0"]\n',
    'uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    'tests/unit/test_a.py': 'def test_a():\n    pass\n',
    'tests/slow/test_b.py': 'def test_b():\n    pass\n',
  };
  const planned = async (call: string) => {
    const made = decideProject(t, { ...files, 'tox.ini': `[testenv]\ncommands = ${call}\n` });
    if ((await made.init()).exit !== EXIT.passed) return 'refused';
    const args = made.stack().commands![0]!.args!;
    return args.slice(args.indexOf('pytest') + 1, args.indexOf('-o')).join(' ');
  };
  for (const [call, wanted] of [
    ['pytest {posargs:tests/unit}', 'tests/unit'],
    ['pytest -v {posargs:-x tests/unit}', 'tests/unit'],
    ['pytest {toxinidir}/tests/unit', 'tests/unit'],
    ['pytest {posargs}', ''],
    ['pytest []', ''],
    ['pytest {posargs:tests/{envname}}', 'refused'],
  ] as const)
    assert.equal(await planned(call), wanted, call);
});

test('V1.148: the example in a refusal works as it is printed', async (t) => {
  const files = {
    'svc/pyproject.toml': '[project]\nname = "svc"\n[dependency-groups]\ndev = ["pytest==9.0.0"]\n',
    'svc/uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    'svc/tests/test_sum.py': 'def test_sum():\n    pass\n',
    'svc/tests/e2e/test_live.py': 'def test_live():\n    pass\n',
    Makefile: [
      'test:',
      '\tuv run --project svc pytest svc/tests -m "not live"',
      '\tuv run --project svc pytest svc/tests -m "not slow"',
    ].join('\n'),
  };
  const made = project(t, files);
  const { exit, answer } = await made.init();
  assert.equal(exit, EXIT.refused);
  const example = /--test-command .* --test-folder [\w/-]+/u.exec(answer.message)?.[0];
  assert.ok(example, answer.message);
  const typed = await made.init(...commandWords(example)!);
  assert.equal(typed.exit, EXIT.passed, `${example}: ${typed.answer.message}`);
  const [planned] = made.stack().commands!;
  assert.equal(planned!.cwd, 'svc');
  assert.equal(planned!.args![planned!.args!.indexOf('-m', 7) + 1], 'not live');
});

test('Python ignores lockfile extras mentions of pytest, refuses __main__ CLI unittest suites, and isolates compatibility suites', async (t) => {
  // 1. Synapse shape: poetry.lock mentions pytest only in [package.extras] of a transitive package,
  // with zero [[package]] name = "pytest" entries -> refused; valid twin with locked pytest passes.
  const synapseLike = decideProject(t, {
    'pyproject.toml': '[tool.poetry]\nname = "homeserver"\n',
    'poetry.lock': [
      '[[package]]',
      'name = "hypothesis"',
      'version = "6.100.0"',
      '',
      '[package.extras]',
      'pytest = ["pytest (>=4.6)"]',
    ].join('\n'),
    'tests/test_sync.py':
      'import unittest\nclass SyncTest(unittest.TestCase):\n    def test_ok(self):\n        pass\n',
  });
  const synRes = await synapseLike.init();
  assert.equal(synRes.exit, EXIT.refused, JSON.stringify(synRes.answer));
  assert.match(String(synRes.answer.message), /without pytest declared/u);

  const lockedPytest = decideProject(t, {
    'pyproject.toml': '[tool.poetry]\nname = "homeserver"\n',
    'poetry.lock': [
      '[[package]]',
      'name = "hypothesis"',
      'version = "6.100.0"',
      '',
      '[[package]]',
      'name = "pytest"',
      'version = "8.3.0"',
    ].join('\n'),
    'tests/test_sync.py':
      'import unittest\nclass SyncTest(unittest.TestCase):\n    def test_ok(self):\n        pass\n',
  });
  const lockedRes = await lockedPytest.init();
  assert.equal(lockedRes.exit, EXIT.passed, JSON.stringify(lockedRes.answer));

  // 2. Apache AGE drivers/python shape: pip + unittest.TestCase reading CLI args in __main__
  // without pytest declared -> refused; plain unittest.TestCase twin still sets up pytest.
  const cliUnittest = decideProject(t, {
    'requirements.txt': 'psycopg==3.2.0\n',
    'test_age_py.py': [
      'import argparse',
      'import unittest',
      'class TestAgeBasic(unittest.TestCase):',
      '    args = None',
      '    def test_query(self):',
      '        assert self.args.database',
      'if __name__ == "__main__":',
      '    parser = argparse.ArgumentParser()',
      '    parser.add_argument("-db", "--database")',
      '    TestAgeBasic.args = parser.parse_args()',
      '    unittest.main()',
    ].join('\n'),
  });
  const cliRes = await cliUnittest.init();
  assert.equal(cliRes.exit, EXIT.refused, JSON.stringify(cliRes.answer));
  assert.match(String(cliRes.answer.message), /__main__/u);

  const plainUnittest = decideProject(t, {
    'requirements.txt': 'requests==2.32.0\n',
    'tests/test_plain.py': [
      'import unittest',
      'class TestPlain(unittest.TestCase):',
      '    def test_ok(self):',
      '        self.assertTrue(True)',
      'if __name__ == "__main__":',
      '    unittest.main()',
    ].join('\n'),
  });
  const plainRes = await plainUnittest.init();
  assert.equal(plainRes.exit, EXIT.passed, JSON.stringify(plainRes.answer));

  // 3. Myduckserver shape: root requirements.txt without pytest + only compatibility/ tests ->
  // refused rather than emitting bare root pytest; explicit bare pytest workflow twin passes.
  const compatOnly = decideProject(t, {
    'requirements.txt': 'sqlglot==30.0.0\n',
    'compatibility/flightsql/python/flightsql_test.py':
      'import unittest\nclass TestFlight(unittest.TestCase):\n    def test_conn(self):\n        pass\n',
  });
  const compatRes = await compatOnly.init();
  assert.equal(compatRes.exit, EXIT.refused, JSON.stringify(compatRes.answer));
  assert.match(String(compatRes.answer.message), /compatibility/u);
  assert.doesNotMatch(String(compatRes.answer.message), /--ignore=compatibility/u);

  const compatConfirmed = decideProject(t, {
    'requirements.txt': 'pytest==8.3.0\n',
    'compatibility/flightsql/python/flightsql_test.py': 'def test_conn():\n    assert True\n',
    '.github/workflows/ci.yml': 'jobs:\n  test:\n    steps:\n      - run: pytest\n',
  });
  const confirmedRes = await compatConfirmed.init();
  assert.equal(confirmedRes.exit, EXIT.passed, JSON.stringify(confirmedRes.answer));
});

test('Python preset refuses unittest-only pip suites when dev/test requirements omit pytest', async (t) => {
  // swiftGuard shape: src/swiftguard declares explicit requirements-dev.txt / requirements-test.txt
  // without pytest, and all tests use stdlib unittest.
  const swiftGuard = decideProject(t, {
    'pyproject.toml': '[tool.ruff]\nline-length = 79\n',
    'requirements.txt': 'PySide6>=6.12\n',
    'requirements-dev.txt': '-r requirements.txt\n-r requirements-test.txt\nmypy>=2.4,<3\n',
    'requirements-test.txt': 'ruff>=0.14,<1\ncoverage>=7.13,<8\nhypothesis>=6.148,<7\n',
    'tests/test_mail.py':
      'import unittest\nclass MailTests(unittest.TestCase):\n    def test_ok(self):\n        self.assertTrue(True)\n',
  });
  const sgRes = await swiftGuard.init();
  assert.equal(sgRes.exit, EXIT.refused, JSON.stringify(sgRes.answer));
  assert.match(String(sgRes.answer.message), /requirements-dev\.txt|requirements-test\.txt/u);
  assert.match(String(sgRes.answer.message), /without pytest declared/u);

  // Valid twin A: when requirements-test.txt declares pytest, setup succeeds normally.
  const withPytest = decideProject(t, {
    'pyproject.toml': '[tool.ruff]\nline-length = 79\n',
    'requirements.txt': 'PySide6>=6.12\n',
    'requirements-test.txt': 'pytest>=8.3,<9\ncoverage>=7.13,<8\n',
    'tests/test_mail.py':
      'import unittest\nclass MailTests(unittest.TestCase):\n    def test_ok(self):\n        self.assertTrue(True)\n',
  });
  const withPytestRes = await withPytest.init();
  assert.equal(withPytestRes.exit, EXIT.passed, JSON.stringify(withPytestRes.answer));

  // Valid twin B: a pip unittest suite with only runtime requirements.txt (no test/dev requirements
  // file) keeps running through pytest with the unittest setup note.
  const runtimeOnly = decideProject(t, {
    'requirements.txt': 'requests>=2.32\n',
    'tests/test_mail.py':
      'import unittest\nclass MailTests(unittest.TestCase):\n    def test_ok(self):\n        self.assertTrue(True)\n',
  });
  const runtimeRes = await runtimeOnly.init();
  assert.equal(runtimeRes.exit, EXIT.passed, JSON.stringify(runtimeRes.answer));

  // Valid twin C: requirements-test.txt including a nested requirements file that declares pytest passes.
  const includedPytest = decideProject(t, {
    'pyproject.toml': '[tool.ruff]\nline-length = 79\n',
    'requirements-test.txt': '-r ci/helpers.txt\n',
    'ci/helpers.txt': 'pytest>=8.3\n',
    'tests/test_mail.py':
      'import unittest\nclass MailTests(unittest.TestCase):\n    def test_ok(self):\n        self.assertTrue(True)\n',
  });
  const incRes = await includedPytest.init();
  assert.equal(incRes.exit, EXIT.passed, JSON.stringify(incRes.answer));
});

test('Python preset ignores separate subpackages under example/ when root pytest has no testpaths', async (t) => {
  // synthetic-data-generator shape: root pyproject.toml has no testpaths, while example/ holds
  // separate installable extension packages with their own pyproject.toml and tests/test_*.py.
  const sdg = decideProject(t, {
    'pyproject.toml':
      '[project]\nname = "sdgx"\n[project.optional-dependencies]\ntest = ["pytest"]\n',
    'tests/test_core.py': 'def test_ok():\n    assert True\n',
    'example/extension/dummycache/pyproject.toml': '[project]\nname = "dummycache"\n',
    'example/extension/dummycache/tests/test_cacher.py':
      'import dummycache\ndef test_cache():\n    assert dummycache\n',
    'example/extension/dummymodel/pyproject.toml': '[project]\nname = "dummymodel"\n',
    'example/extension/dummymodel/tests/test_model.py':
      'import dummymodel\ndef test_model():\n    assert dummymodel\n',
  });
  const sdgRes = await sdg.init();
  assert.equal(sdgRes.exit, EXIT.passed, JSON.stringify(sdgRes.answer));
  assert.equal(sdgRes.answer.stack, 'command', JSON.stringify(sdgRes.answer));
  const cmds = sdg.stack().commands!;
  assert.equal(cmds.length, 1);
  assert.ok(cmds[0]!.args!.includes('--ignore=example'), JSON.stringify(cmds[0]!.args));
  assert.ok(
    (sdgRes.answer.notRun as { folder: string; reason: string }[] | undefined)?.some(
      (entry) => entry.folder === 'example' && entry.reason.includes('separate Python package'),
    ),
    JSON.stringify(sdgRes.answer.notRun),
  );

  // Valid twin A: when root pyproject.toml already restricts testpaths = ["tests"], bare stack: "python" stays.
  const withTestpaths = decideProject(t, {
    'pyproject.toml':
      '[project]\nname = "sdgx"\n[project.optional-dependencies]\ntest = ["pytest"]\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
    'tests/test_core.py': 'def test_ok():\n    assert True\n',
    'example/extension/dummycache/pyproject.toml': '[project]\nname = "dummycache"\n',
    'example/extension/dummycache/tests/test_cacher.py': 'def test_cache():\n    assert True\n',
  });
  const tpRes = await withTestpaths.init();
  assert.equal(tpRes.exit, EXIT.passed, JSON.stringify(tpRes.answer));
  assert.equal(tpRes.answer.stack, 'python', JSON.stringify(tpRes.answer));

  // Valid twin B: plain example tests without their own pyproject.toml/setup.py keep bare stack: "python".
  const plainExamples = decideProject(t, {
    'pyproject.toml':
      '[project]\nname = "pyparsing"\n[project.optional-dependencies]\ntest = ["pytest"]\n',
    'tests/test_core.py': 'def test_ok():\n    assert True\n',
    'examples/tiny/tests/test_tiny.py': 'def test_tiny():\n    assert True\n',
  });
  const exRes = await plainExamples.init();
  assert.equal(exRes.exit, EXIT.passed, JSON.stringify(exRes.answer));
  assert.equal(exRes.answer.stack, 'python', JSON.stringify(exRes.answer));

  // Valid twin C: a tool-only pyproject.toml (e.g. [tool.ruff] only) under examples/ is not a package.
  const linterOnlyExample = decideProject(t, {
    'pyproject.toml':
      '[project]\nname = "alpha"\n[project.optional-dependencies]\ntest = ["pytest"]\n',
    'tests/test_core.py': 'def test_ok():\n    assert True\n',
    'examples/plug/pyproject.toml': '[tool.ruff]\nline-length = 80\n',
    'examples/plug/test_sample.py': 'def test_sample():\n    assert True\n',
  });
  const lintExRes = await linterOnlyExample.init();
  assert.equal(lintExRes.exit, EXIT.passed, JSON.stringify(lintExRes.answer));
  assert.equal(lintExRes.answer.stack, 'python', JSON.stringify(lintExRes.answer));

  // Valid twin D: when root testpaths expressly selects examples/, do not inject --ignore=examples.
  const explicitExamples = decideProject(t, {
    'pyproject.toml':
      '[project]\nname = "alpha"\n[project.optional-dependencies]\ntest = ["pytest"]\n' +
      '[tool.pytest.ini_options]\ntestpaths = ["tests", "examples"]\n',
    'tests/test_core.py': 'def test_ok():\n    assert True\n',
    'examples/plug/pyproject.toml': '[project]\nname = "plug"\n',
    'examples/plug/test_sample.py': 'def test_sample():\n    assert True\n',
  });
  const explicitExRes = await explicitExamples.init();
  assert.equal(explicitExRes.exit, EXIT.passed, JSON.stringify(explicitExRes.answer));
  assert.equal(explicitExRes.answer.stack, 'python', JSON.stringify(explicitExRes.answer));
});
