// V1.39c Python preset (`docs/technologies/python.md`): uv, Poetry, plain pip/venv byte-for-byte
// compatibility, unittest setup notes, early refusals, and verdicts on real pytest JUnit reports.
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
    '-p',
    'no:cacheprovider',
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
    '-p',
    'no:cacheprovider',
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

test('init configures uv projects and uv workspaces with offline no-sync pytest commands', async (t) => {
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

  for (const files of [uvProject, uvWorkspace, uvConfigOnly]) {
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
    assert.doesNotMatch(world.shown.join('\n'), /unittest/u);
    // Repeated init is a no-op.
    assert.deepEqual((await world.init()).answer.changed, []);
  }
});

test('init configures Poetry projects via poetry.lock, [tool.poetry], or poetry-core backend', async (t) => {
  const poetryLock: Files = {
    'pyproject.toml':
      '[project]\nname = "acme-poetry"\nversion = "0.1.0"\n[tool.poetry.group.dev.dependencies]\npytest = "9.2.0"\n',
    'poetry.lock': '[[package]]\nname = "pytest"\n',
    'tests/test_billing.py': 'def test_ok():\n    assert True\n',
  };
  const poetryBackendOnly: Files = {
    'pyproject.toml':
      '[project]\nname = "acme-poetry"\n[build-system]\nrequires = ["poetry-core>=2.0.0"]\nbuild-backend = "poetry.core.masonry.api"\n',
    'tests/test_billing.py': 'import pytest\ndef test_ok():\n    assert True\n',
  };

  for (const files of [poetryLock, poetryBackendOnly]) {
    const world = project(t, files);
    const { exit, answer } = await world.init();
    assert.equal(exit, EXIT.passed, JSON.stringify(answer));
    assert.equal(JSON.parse(world.read()).schemaVersion, 10);
    assert.deepEqual(world.stack(), {
      adapter: 'command',
      commands: [POETRY_COMMAND],
      environment: POETRY_ENV,
    });
    assert.doesNotMatch(world.shown.join('\n'), /unittest/u);
  }
});

test('plain pip/venv Python and unittest suites keep version 7 byte for byte and note pytest when needed', async (t) => {
  const plainPytest: Files = {
    'pyproject.toml': '[project]\nname = "plain"\n',
    'requirements.txt': 'pytest==9.2.0\n',
    'tests/test_sum.py': 'def test_sum():\n    assert 1 + 1 == 2\n',
  };
  const plain = project(t, plainPytest);
  assert.equal((await plain.init()).exit, EXIT.passed);
  assert.equal(plain.read(), PYTHON_BEFORE);
  assert.doesNotMatch(plain.shown.join('\n'), /unittest/u);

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

  // uv project with unittest test files and no pytest in manifest gets uv command and prints the note.
  const uvUnittest: Files = {
    'pyproject.toml': '[project]\nname = "uv-ut"\n',
    'uv.lock': 'version = 1\n',
    'tests/testtax.py':
      'from unittest import TestCase\nclass T(TestCase):\n    def test_a(self):\n        self.assertTrue(True)\n',
  };
  const uvUt = project(t, uvUnittest);
  const uvUtInit = await uvUt.init();
  assert.equal(uvUtInit.exit, EXIT.passed, JSON.stringify(uvUtInit.answer));
  assert.equal(uvUt.stack().commands![0]!.tool, 'uv');
  assert.match(uvUt.shown.join('\n'), /pytest.*installed/u);
});

test('init refuses competing Python managers and uv/Poetry repositories without tests early', async (t) => {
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

test('mixed repositories combine Node with uv or Poetry without confusing other stacks', async (t) => {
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

  // Point 13: unstartable Python tests in a mixed repository must refuse naming the folder.
  for (const [label, apiFiles, pattern] of [
    [
      'competing uv and Poetry lockfiles',
      {
        'api/pyproject.toml': '[project]\nname = "api"\n',
        'api/uv.lock': 'version = 1\n',
        'api/poetry.lock': '',
        'api/tests/test_api.py': 'def test_ok():\n    assert True\n',
      },
      /Competing lockfiles/u,
    ],
    [
      'non-standard test file under tests/ without python_files',
      {
        'api/pyproject.toml': '[project]\nname = "api"\n',
        'api/uv.lock': 'version = 1\n',
        'api/tests/check_api.py': 'import pytest\ndef check_ok():\n    assert True\n',
      },
      /tests\/check_api\.py/u,
    ],
    [
      'Django tests.py without python_files',
      {
        'api/pyproject.toml': '[project]\nname = "api"\n',
        'api/billing/tests.py': 'from django.test import TestCase\n',
      },
      /billing\/tests\.py/u,
    ],
    [
      'Pipenv project with tests',
      {
        'api/Pipfile': '[dev-packages]\npytest = "*"\n',
        'api/tests/test_api.py': 'def test_ok():\n    assert True\n',
      },
      /no preset for Pipenv \(Pipfile\)/u,
    ],
    [
      'PDM lockfile with tests',
      {
        'api/pyproject.toml': '[project]\nname = "api"\n',
        'api/pdm.lock': '',
        'api/tests/test_api.py': 'def test_ok():\n    assert True\n',
      },
      /no preset for PDM \(pdm\.lock\)/u,
    ],
    [
      'nested lockfile in sub-project',
      {
        'api/pyproject.toml': '[project]\nname = "api"\n',
        'api/tests/test_root.py': 'def test_ok():\n    assert True\n',
        'api/services/billing/uv.lock': 'version = 1\n',
        'api/services/billing/tests/test_billing.py': 'def test_ok():\n    assert True\n',
      },
      /services\/billing\/uv\.lock/u,
    ],
    [
      'Behave features beside pytest',
      {
        'api/pyproject.toml': '[project]\nname = "api"\n',
        'api/tests/test_api.py': 'def test_ok():\n    assert True\n',
        'api/features/checkout.feature': 'Feature: Checkout\n',
      },
      /Behave.*features\/checkout\.feature/u,
    ],
    [
      'Robot Framework tests',
      {
        'api/pyproject.toml': '[project]\nname = "api"\n',
        'api/acceptance/order.robot': '*** Test Cases ***\n',
      },
      /Robot Framework.*acceptance\/order\.robot/u,
    ],
    [
      'Django tests.py beside standard test_*.py without python_files',
      {
        'api/pyproject.toml': '[project]\nname = "api"\n',
        'api/tests/test_api.py': 'def test_ok():\n    assert True\n',
        'api/billing/tests.py': 'from django.test import TestCase\n',
      },
      /billing\/tests\.py/u,
    ],
    [
      'nested pytest.ini in subpackage',
      {
        'api/pyproject.toml': '[project]\nname = "api"\n',
        'api/tests/test_root.py': 'def test_ok():\n    assert True\n',
        'api/packages/billing/pytest.ini': '[pytest]\naddopts = -q\n',
      },
      /packages\/billing\/pytest\.ini/u,
    ],
    [
      'nested pyproject.toml with [tool.pytest.ini_options]',
      {
        'api/pyproject.toml': '[project]\nname = "api"\n',
        'api/tests/test_root.py': 'def test_ok():\n    assert True\n',
        'api/packages/billing/pyproject.toml':
          '[project]\nname = "billing"\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
      },
      /packages\/billing\/pyproject\.toml/u,
    ],
  ] as const) {
    const blocked = project(t, {
      'web/package.json': JSON.stringify({ scripts: { test: 'node --test "test/**/*.test.js"' } }),
      'web/test/sum.test.js': '',
      ...apiFiles,
    });
    const res = await blocked.init();
    assert.equal(res.exit, EXIT.refused, `${label}: ${JSON.stringify(res.answer)}`);
    assert.equal(res.answer.refusal, 'stack_unsupported', label);
    assert.match(String(res.answer.message), /Python in "api"/u, label);
    assert.match(String(res.answer.message), pattern, label);
  }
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
