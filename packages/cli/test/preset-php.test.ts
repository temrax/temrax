// PHP preset (`docs/technologies/php.md`): Composer projects with PHPUnit or Pest, tracked
// configuration pinning, multiple Composer folders, mixed repositories, tracked `vendor/`, and
// real PHPUnit 11.5.58 / Pest 3.8.7 JUnit XML reports.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { evidenceSettings } from '@temrax/core/evidence';
import { run } from '../src/cli.ts';
import { junitXml } from '../src/commands/formats/junit-xml.ts';
import { expectedReports, judgeReports } from '../src/commands/judge.ts';
import { EXIT } from '../src/outcome.ts';
import { commands, markers } from '../src/presets/php.ts';
import { git } from './support/gate-world.ts';
import { commitAll, type Files } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

const project = (files: Readonly<Record<string, string>>) => ({
  paths: Object.keys(files).sort(),
  read: (path: string) => files[path] ?? null,
});

function initProject(t: TestContext, files: Files) {
  const { root, host, lines } = makeHost(t);
  const folder = join(root, 'project');
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(folder, files);
  const read = () => readFileSync(join(folder, 'temrax.config.json'), 'utf8');
  return {
    folder,
    read,
    stack: () => evidenceSettings(resolveConfig({ project: read() })).stack,
    async init(...options: string[]) {
      const exit = await run(['init', '--repository', folder, ...options], host);
      return { exit, answer: JSON.parse(lines.at(-1)!) };
    },
  };
}

const phpunitComposer = JSON.stringify({
  name: 'example/billing',
  'require-dev': { 'phpunit/phpunit': '11.5.*' },
});

const pestComposer = JSON.stringify({
  name: 'example/pest-app',
  'require-dev': { 'pestphp/pest': '3.8.*' },
});

const basePhpunitFiles: Readonly<Record<string, string>> = {
  'composer.json': phpunitComposer,
  'phpunit.xml.dist': '<phpunit/>',
  'tests/Tax/CalculatorTest.php': '<?php',
};

function commandOf(files: Readonly<Record<string, string>>) {
  const answer = commands(project(files));
  assert.ok(typeof answer !== 'string', `expected command, got refusal: ${String(answer)}`);
  assert.equal(answer.commands.length, 1);
  return { ...answer.commands[0]!, environment: answer.environment };
}

test('PHPUnit project pins tracked config file and disables result cache', () => {
  assert.deepEqual(markers, ['composer.json']);
  const command = commandOf(basePhpunitFiles);
  assert.equal(command.name, 'phpunit');
  assert.equal(command.tool, 'php');
  assert.deepEqual(command.args, [
    'vendor/bin/phpunit',
    '--do-not-cache-result',
    '--configuration',
    'phpunit.xml.dist',
    '--log-junit',
    '{reports}/phpunit.xml',
  ]);
  assert.equal(command.format, 'junit-xml');
  assert.deepEqual(command.reports, [{ files: '{reports}/phpunit.xml' }]);
  assert.deepEqual(command.environment, []);
});

test('PHPUnit configuration precedence picks phpunit.xml over phpunit.dist.xml over phpunit.xml.dist', () => {
  const both = commandOf({ ...basePhpunitFiles, 'phpunit.xml': '<phpunit/>' });
  assert.equal(both.args![both.args!.indexOf('--configuration') + 1], 'phpunit.xml');

  const distXml = commandOf({ ...basePhpunitFiles, 'phpunit.dist.xml': '<phpunit/>' });
  assert.equal(distXml.args![distXml.args!.indexOf('--configuration') + 1], 'phpunit.dist.xml');
});

test('PHPUnit project without config file passes conventional tests or test folder', () => {
  const withTests = commandOf({
    'composer.json': phpunitComposer,
    'tests/CalculatorTest.php': '<?php',
  });
  assert.deepEqual(withTests.args, [
    'vendor/bin/phpunit',
    '--do-not-cache-result',
    '--log-junit',
    '{reports}/phpunit.xml',
    'tests',
  ]);

  const withTest = commandOf({
    'composer.json': phpunitComposer,
    'test/CalculatorTest.php': '<?php',
  });
  assert.deepEqual(withTest.args, [
    'vendor/bin/phpunit',
    '--do-not-cache-result',
    '--log-junit',
    '{reports}/phpunit.xml',
    'test',
  ]);
});

test('Pest project selects vendor/bin/pest via composer.json or composer.lock', () => {
  const fromManifest = commandOf({
    'composer.json': pestComposer,
    'phpunit.xml.dist': '<phpunit/>',
    'tests/Unit/MathTest.php': '<?php',
  });
  assert.equal(fromManifest.name, 'pest');
  assert.equal(fromManifest.tool, 'php');
  assert.deepEqual(fromManifest.args, [
    'vendor/bin/pest',
    '--do-not-cache-result',
    '--configuration',
    'phpunit.xml.dist',
    '--log-junit',
    '{reports}/pest.xml',
  ]);
  assert.deepEqual(fromManifest.reports, [{ files: '{reports}/pest.xml' }]);

  const fromLock = commandOf({
    'composer.json': JSON.stringify({ name: 'example/locked' }),
    'composer.lock': JSON.stringify({ 'packages-dev': [{ name: 'pestphp/pest' }] }),
    'phpunit.xml.dist': '<phpunit/>',
    'tests/Feature/OrderTest.php': '<?php',
  });
  assert.equal(fromLock.name, 'pest');
  assert.equal(fromLock.args![0], 'vendor/bin/pest');
});

const bridgeComposer = JSON.stringify({
  name: 'example/bridge',
  'require-dev': { 'symfony/phpunit-bridge': '^7.4|^8.0' },
});
const bridgeFiles: Readonly<Record<string, string>> = {
  ...basePhpunitFiles,
  'composer.json': bridgeComposer,
};
const bridgeLauncher =
  "#!/usr/bin/env php\n<?php\nrequire __DIR__.'/vendor/symfony/phpunit-bridge/bin/simple-phpunit';\n";

test('a project with only the Symfony bridge starts its launcher or simple-phpunit', () => {
  const end = [
    ...['--do-not-cache-result', '--configuration', 'phpunit.xml.dist'],
    ...['--log-junit', '{reports}/phpunit.xml'],
  ];
  for (const [files, program] of [
    [{}, 'vendor/bin/simple-phpunit'],
    [{ phpunit: bridgeLauncher }, 'phpunit'],
    [{ 'bin/phpunit': bridgeLauncher }, 'bin/phpunit'],
  ] as const) {
    const command = commandOf({ ...bridgeFiles, ...files });
    assert.equal(command.tool, 'php');
    assert.deepEqual(command.args, [program, ...end]);
    assert.deepEqual(command.environment, ['COMPOSER_HOME', 'SYMFONY_PHPUNIT_VERSION']);
  }
  // Without a configuration file the tests are not passed over either.
  const { 'phpunit.xml.dist': _, ...withoutConfiguration } = bridgeFiles;
  assert.deepEqual(commandOf(withoutConfiguration).args!.slice(-1), ['tests']);
  // A declared PHPUnit has its own program, also beside the launcher of a Symfony application.
  const application = commandOf({
    ...basePhpunitFiles,
    'composer.json': JSON.stringify({
      'require-dev': { 'phpunit/phpunit': '^13', 'symfony/phpunit-bridge': '^8' },
    }),
    'bin/phpunit': bridgeLauncher,
  });
  assert.equal(application.args![0], 'vendor/bin/phpunit');
  assert.deepEqual(application.environment, []);
});

test('a PHPUnit that nothing installs is never started, the refusal says what is missing', () => {
  const unnamed = { ...basePhpunitFiles, 'composer.json': '{"name": "example/plain"}' };
  const refusalOf = (files: Readonly<Record<string, string>>) => {
    const answer = commands(project(files));
    assert.ok(typeof answer === 'string', 'expected a refusal');
    return answer;
  };
  assert.match(refusalOf(unnamed), /names no package that installs PHPUnit.*--test-command/u);
  const locked = JSON.stringify({ 'packages-dev': [{ name: 'phpunit/phpunit' }] });
  assert.equal(commandOf({ ...unnamed, 'composer.lock': locked }).args![0], 'vendor/bin/phpunit');
  const testbench = '{"require-dev": {"orchestra/testbench": "^11"}}';
  assert.equal(
    commandOf({ ...unnamed, 'composer.json': testbench }).args![0],
    'vendor/bin/phpunit',
  );
  for (const files of [unnamed, bridgeFiles])
    assert.match(
      refusalOf({ ...files, phpunit: '#!/bin/sh\nexec tools/run-tests "$@"\n' }),
      /^"phpunit" is a launcher of your own\. Name the command .*--test-command and --test-reports/u,
    );
});

test('custom config.bin-dir is respected and invalid bin-dir or unreadable composer.json is refused', () => {
  const custom = commandOf({
    ...basePhpunitFiles,
    'composer.json': JSON.stringify({
      name: 'example/custom-bin',
      'require-dev': { 'phpunit/phpunit': '11.5.*' },
      config: { 'bin-dir': './tools/bin/' },
    }),
  });
  assert.equal(custom.args![0], 'tools/bin/phpunit');

  for (const badBin of ['/usr/bin', '../bin', 'bin|bad', 'C:\\bin', '']) {
    const refusal = commands(
      project({
        ...basePhpunitFiles,
        'composer.json': JSON.stringify({
          name: 'example/bad-bin',
          'require-dev': { 'phpunit/phpunit': '11.5.*' },
          config: { 'bin-dir': badBin },
        }),
      }),
    );
    assert.equal(typeof refusal, 'string', `expected refusal for bin-dir=${badBin}`);
    assert.match(refusal as string, /bin-dir/u);
  }

  const badJson = commands(project({ 'composer.json': '{not-json' }));
  assert.equal(typeof badJson, 'string');
  assert.match(badJson as string, /composer\.json is unreadable/u);
});

test('tracked vendor/ files are ignored during setup and never mistaken for project tests', () => {
  // Only vendor/ holds test files: no repository test -> empty commands.
  const onlyVendor = commands(
    project({
      'composer.json': phpunitComposer,
      'vendor/bin/phpunit': '<?php',
      'vendor/phpunit/phpunit/tests/SelfTest.php': '<?php',
    }),
  );
  assert.deepEqual(onlyVendor, { commands: [], environment: [] });

  // Tracked vendor/ beside real project tests still sets up cleanly.
  const committedVendor = commandOf({
    ...basePhpunitFiles,
    'vendor/autoload.php': '<?php',
    'vendor/bin/phpunit': '<?php',
  });
  assert.equal(committedVendor.tool, 'php');
  assert.equal(committedVendor.args![0], 'vendor/bin/phpunit');
});

test('no argument holds a character that the Windows command interpreter changes', () => {
  for (const files of [
    basePhpunitFiles,
    {
      'composer.json': pestComposer,
      'phpunit.xml.dist': '<phpunit/>',
      'tests/Unit/MathTest.php': '<?php',
    },
  ]) {
    for (const arg of commandOf(files).args!) assert.doesNotMatch(arg, /["%!^&|<>]/u);
  }
});

test('composer.json without a test runner stops nobody else and multiple PHP folders each get a command', async (t) => {
  // Solo composer.json with no test runner refuses cleanly with stack_unknown.
  const solo = initProject(t, {
    'composer.json': JSON.stringify({ name: 'example/library', require: { php: '>=8.3' } }),
    'src/Helper.php': '<?php',
  });
  const soloRes = await solo.init();
  assert.equal(soloRes.exit, EXIT.refused);
  assert.equal(soloRes.answer.refusal, 'stack_unknown');

  // Untested composer.json beside a plain Node project keeps the Node adapter without refusing.
  const mixed = initProject(t, {
    'package.json': JSON.stringify({ scripts: { test: 'node --test "test/**/*.test.js"' } }),
    'test/sum.test.js': '',
    'api/composer.json': JSON.stringify({ name: 'example/api-lib' }),
    'api/src/Helper.php': '<?php',
  });
  const mixedRes = await mixed.init();
  assert.equal(mixedRes.exit, EXIT.passed, JSON.stringify(mixedRes.answer));
  assert.equal(mixedRes.answer.stack, 'node');

  // Multiple sibling composer.json folders: tested folders each get a command; untested folder does not block.
  const multi = initProject(t, {
    'billing/composer.json': phpunitComposer,
    'billing/phpunit.xml.dist': '<phpunit/>',
    'billing/tests/InvoiceTest.php': '<?php',
    'tax/composer.json': phpunitComposer,
    'tax/phpunit.xml.dist': '<phpunit/>',
    'tax/tests/CalculatorTest.php': '<?php',
    'shared/composer.json': JSON.stringify({ name: 'example/shared' }),
    'shared/src/Money.php': '<?php',
  });
  const multiRes = await multi.init();
  assert.equal(multiRes.exit, EXIT.passed, JSON.stringify(multiRes.answer));
  assert.equal(multiRes.answer.stack, 'command');
  const stack = multi.stack();
  assert.equal(stack.adapter, 'command');
  assert.ok(stack.commands !== undefined);
  assert.deepEqual(
    stack.commands.map((cmd) => [cmd.name, cmd.cwd, cmd.tool]),
    [
      ['phpunit', 'billing', 'php'],
      ['phpunit-tax', 'tax', 'php'],
    ],
  );
});

test('discovered PHP test files without a config file or tests/ folder are refused instead of skipped', async (t) => {
  // Runner declared, test file exists outside tests/test/, no phpunit config -> refuse with example.
  const direct = commands(
    project({
      'composer.json': phpunitComposer,
      'src/InvoiceTest.php': '<?php',
    }),
  );
  assert.equal(typeof direct, 'string');
  assert.match(direct as string, /src\/InvoiceTest\.php/u);
  assert.match(direct as string, /--test-command/u);

  // Runner declared but no test files -> still nothing to test.
  assert.deepEqual(
    commands(project({ 'composer.json': phpunitComposer, 'src/Invoice.php': '<?php' })),
    { commands: [], environment: [] },
  );

  // Mixed repository: Node with tests + PHP folder with unstartable tests must be refused,
  // naming the PHP folder in the refusal text.
  const mixed = initProject(t, {
    'web/package.json': JSON.stringify({ scripts: { test: 'node --test "test/**/*.test.js"' } }),
    'web/test/sum.test.js': '',
    'api/composer.json': phpunitComposer,
    'api/src/InvoiceTest.php': '<?php',
    'api/src/TaxTest.php': '<?php',
  });
  const mixedRes = await mixed.init();
  assert.equal(mixedRes.exit, EXIT.refused, JSON.stringify(mixedRes.answer));
  assert.equal(mixedRes.answer.refusal, 'stack_unsupported');
  assert.match(String(mixedRes.answer.message), /PHP in "api"/u);
  assert.match(String(mixedRes.answer.message), /src\/InvoiceTest\.php/u);
  assert.match(String(mixedRes.answer.message), /--test-command/u);

  // Root Node adapter with the same PHP folder refuses instead of swallowing the PHP refusal.
  const rootNode = initProject(t, {
    'package.json': JSON.stringify({ scripts: { test: 'node --test "test/**/*.test.js"' } }),
    'test/sum.test.js': '',
    'api/composer.json': phpunitComposer,
    'api/src/InvoiceTest.php': '<?php',
    'api/src/TaxTest.php': '<?php',
  });
  const rootNodeRes = await rootNode.init();
  assert.equal(rootNodeRes.exit, EXIT.refused, JSON.stringify(rootNodeRes.answer));
  assert.equal(rootNodeRes.answer.refusal, 'stack_unsupported');
  assert.match(String(rootNodeRes.answer.message), /PHP in "api"/u);
  assert.match(String(rootNodeRes.answer.message), /src\/InvoiceTest\.php/u);
});

const saved = join(import.meta.dirname, 'fixtures', 'reports', 'php');

function judged(file: string, exit: number) {
  const bytes = readFileSync(join(saved, file));
  const reportPath = '{reports}/phpunit.xml';
  return judgeReports(
    {
      schemaVersion: 1,
      kind: 'command-reports',
      command: 'phpunit',
      refusal: null,
      problems: [],
      exit,
      process: { runner: 1, parent: 1, command: 1, startedAt: 0, endedAt: 0 },
      expected: [expectedReports({ files: reportPath }, [])],
      reports: [
        {
          path: reportPath,
          size: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        },
      ],
    },
    junitXml,
    () => bytes,
  );
}

test('real PHPUnit 11.5.58 and Pest 3.8.7 JUnit XML reports are judged accurately', () => {
  const green = judged('phpunit-green-nocache.xml', 0);
  assert.deepEqual([green.passed, green.skipped, green.failed, green.problems], [5, 0, [], []]);

  const red = judged('phpunit-red-failure.xml', 1);
  assert.equal(red.passed, 4);
  assert.deepEqual(red.failed, [
    'Example.Tests.Tax.CalculatorTest testAddTax with data set "hundred"',
  ]);

  const error = judged('phpunit-runtime-error.xml', 2);
  assert.equal(error.passed, 4);
  assert.deepEqual(error.failed, ['Example.Tests.Billing.InvoiceTest testSingle']);

  const syntaxSrc = judged('phpunit-syntax-error-src.xml', 2);
  assert.equal(syntaxSrc.passed, 0);
  assert.equal(syntaxSrc.failed.length, 5);

  const empty = judged('phpunit-empty-default.xml', 0);
  assert.deepEqual([empty.passed, empty.skipped, empty.failed], [0, 0, []]);

  const allSkipped = judged('phpunit-all-skipped.xml', 0);
  assert.deepEqual([allSkipped.passed, allSkipped.skipped, allSkipped.failed], [0, 2, []]);

  const mixed = judged('phpunit-mixed-skipped.xml', 0);
  assert.deepEqual([mixed.passed, mixed.skipped, mixed.failed], [3, 1, []]);

  const incompleteRisky = judged('phpunit-incomplete-and-risky-default.xml', 0);
  assert.deepEqual(
    [incompleteRisky.passed, incompleteRisky.skipped, incompleteRisky.failed],
    [4, 1, []],
  );

  const pestGreen = judged('pest-green.xml', 0);
  assert.deepEqual(
    [pestGreen.passed, pestGreen.skipped, pestGreen.failed, pestGreen.problems],
    [2, 0, [], []],
  );

  const pestRed = judged('pest-red.xml', 1);
  assert.equal(pestRed.passed, 1);
  assert.deepEqual(pestRed.failed, ['Tests.Unit.MathTest adds positive numbers']);
});

test('Hyde and Filament setups name the Node choice and send the user to temrax.config.json for PHP tests', async (t) => {
  for (const scripts of [{}, { test: 'echo "Error: no test specified" && exit 1' }]) {
    const mixed = initProject(t, {
      'composer.json': JSON.stringify({ name: 'example/site' }),
      'package.json': JSON.stringify({ scripts }),
      'src/Site.php': '<?php',
    });
    const { exit, answer } = await mixed.init('--json');
    assert.equal(exit, EXIT.passed, JSON.stringify(answer));
    assert.equal(answer.stack, 'node');
    const hint = String(answer.hint);
    assert.match(
      hint,
      /Setup selected Node\..*schemaVersion 10 or later.*evidence\.stack\.adapter.*"command".*evidence\.stack\.commands/u,
    );
    assert.match(hint, /evidence\.stack\.checks.*evidence\.stack\.commands/u);
    assert.match(hint, /"tool":"php".*phpunit/u);
    assert.doesNotMatch(hint, /temrax init --test-command/u);
  }
});

test('PHPUnit beside a frontend manifest sends the user to temrax.config.json to include Node tests', async (t) => {
  const mixed = initProject(t, { ...basePhpunitFiles, 'package.json': '{}' });
  const { exit, answer } = await mixed.init('--json');
  assert.equal(exit, EXIT.passed, JSON.stringify(answer));
  assert.equal(mixed.stack().commands?.[0]?.tool, 'php');
  const hint = String(answer.hint);
  assert.match(hint, /Setup selected PHP\..*evidence\.stack\.commands in temrax\.config\.json/u);
  assert.match(hint, /"tool":"npx".*jest/u);
  assert.doesNotMatch(hint, /temrax init --test-command/u);
});

test('the mixed setup hint includes saved Composer and workspace Node commands', async (t) => {
  for (const [tool, folder] of [
    ['composer', '.'],
    ['php', 'web'],
  ] as const) {
    const mixed = initProject(t, {
      'composer.json': phpunitComposer,
      'package.json': '{}',
      'web/package.json': '{}',
    });
    const { exit, answer } = await mixed.init(
      '--test-command',
      tool + ' test',
      '--test-reports',
      'php.xml',
      '--test-command',
      'npm test',
      '--test-reports',
      'node.xml',
      ...(folder === '.' ? [] : ['--test-folder', folder]),
      '--json',
    );
    assert.equal(exit, EXIT.passed, JSON.stringify(answer));
    assert.match(String(answer.hint), /both Node and PHP/u);
    assert.doesNotMatch(String(answer.hint), /no (?:Node|PHP) command/u);
  }
});
