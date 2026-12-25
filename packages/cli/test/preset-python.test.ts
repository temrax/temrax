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
import { junitXml } from '../src/commands/formats/junit-xml.ts';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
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
  const filtered = project(t, {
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

  const mixedExamples = project(t, {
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
  const globTestpaths = project(t, {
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

  const globOnlySuite = project(t, {
    'pytest.ini': '[pytest]\ntestpaths = pkg/*/tests\n',
    'uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    'pkg/a/tests/test_x.py': 'def test_x():\n    assert True\n',
  });
  const globOnlyRes = await globOnlySuite.init();
  assert.equal(globOnlyRes.exit, EXIT.passed, JSON.stringify(globOnlyRes.answer));
  assert.deepEqual(globOnlySuite.stack().commands, [UV_COMMAND]);
  assert.equal(globOnlyRes.answer.notRun, undefined);

  // Redundant current-directory segments inside testpaths globs (e.g. pkg/*/./tests) must match.
  const dottedGlobSuite = project(t, {
    'pytest.ini': '[pytest]\ntestpaths = pkg/*/./tests\n',
    'uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    'pkg/a/tests/test_x.py': 'def test_x():\n    assert True\n',
  });
  const dottedGlobRes = await dottedGlobSuite.init();
  assert.equal(dottedGlobRes.exit, EXIT.passed, JSON.stringify(dottedGlobRes.answer));
  assert.deepEqual(dottedGlobSuite.stack().commands, [UV_COMMAND]);
  assert.equal(dottedGlobRes.answer.notRun, undefined);

  const doubleStarTestpaths = project(t, {
    'pytest.ini': '[pytest]\ntestpaths = pkg/**/tests\n',
    'uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    'pkg/tests/test_root.py': 'def test_root():\n    assert True\n',
    'pkg/a/b/tests/test_deep.py': 'def test_deep():\n    assert True\n',
  });
  const doubleStarRes = await doubleStarTestpaths.init();
  assert.equal(doubleStarRes.exit, EXIT.passed, JSON.stringify(doubleStarRes.answer));
  assert.equal(doubleStarRes.answer.notRun, undefined);

  const indeterminateTestpaths = project(t, {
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
  const helperNotCounted = project(t, {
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

  const customPythonFilesTie = project(t, {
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

  const customPythonFilesLoses = project(t, {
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
  const nestedCustomTie = project(t, {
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

  const nestedTestpathsLoses = project(t, {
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
  const nestedZeroSelected = project(t, {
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
  const ruby = project(t, { Gemfile: 'source "https://rubygems.org"\n', 'spec/app_spec.rb': '' });
  const refused = await ruby.init();
  assert.equal(refused.exit, EXIT.refused);
  assert.match(refused.answer.message, /Ruby/u);
  assert.doesNotMatch(refused.answer.message, /Python/u);

  // Competing lockfiles in mixed repo still refuse cleanly naming api when api holds more test files.
  const competing = project(t, {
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
    const partialWorld = project(t, {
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
  const emptyNested = project(t, {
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
  const ragflow = project(t, {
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
  const nestedOnly = project(t, {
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
  assert.match(String(invRes.answer.message), /--test-command "poetry run python -B -m pytest/u);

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
