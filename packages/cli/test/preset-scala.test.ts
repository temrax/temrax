// The preset for Scala projects built with sbt (`docs/technologies/scala.md`, V1.69).
// Verifies sbt 1.x and sbt 2.x setup, Point 13 refusals, and real sbt 1.13.2 / 2.1.3 reports.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { run } from '../src/cli.ts';
import { junitXml } from '../src/commands/formats/junit-xml.ts';
import { expectedReports, judgeReports } from '../src/commands/judge.ts';
import { requiredModules } from '../src/commands/patterns.ts';
import { EXIT } from '../src/outcome.ts';
import { commands, markers } from '../src/presets/scala.ts';
import { git } from './support/gate-world.ts';
import { commitAll } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

type Files = Readonly<Record<string, string>>;

const project = (files: Files) => ({
  paths: Object.keys(files).sort(),
  read: (path: string) => files[path] ?? null,
});

function commandOf(files: Files) {
  const answer = commands(project(files));
  assert.ok(typeof answer !== 'string', `expected command, got refusal: ${String(answer)}`);
  assert.equal(answer.commands.length, 1);
  return { ...answer.commands[0]!, environment: answer.environment, notRun: answer.notRun };
}

function refusalOf(files: Files): string {
  const answer = commands(project(files));
  assert.ok(typeof answer === 'string', 'expected a refusal');
  return answer;
}

const sbt1Files: Files = {
  'build.sbt': 'lazy val root = (project in file(".")).aggregate(billing, tax)',
  'project/build.properties': 'sbt.version=1.13.2\n',
  'billing/src/test/scala/example/billing/InvoiceSpec.scala': '',
  'tax/src/test/scala/example/tax/VatSuite.scala': '',
};

const sbt2Files: Files = {
  ...sbt1Files,
  'project/build.properties': 'sbt.version=2.1.3\n',
};

test('sbt 1.x configures non-interactive test runs with per-module JUnit reports and safe args', () => {
  const command = commandOf(sbt1Files);
  assert.equal(command.name, 'sbt');
  assert.equal(command.tool, 'sbt');
  assert.equal(command.wrapper, undefined);
  assert.deepEqual(command.args, ['--batch', '--no-colors', '--supershell=false', 'test']);
  assert.equal(command.format, 'junit-xml');
  assert.deepEqual(command.environment, ['JAVA_HOME', 'COURSIER_CACHE', 'SBT_IVY_HOME']);
  assert.ok(command.reports !== 'stdout');
  assert.equal(command.reports[0]!.files, '{module}/target/test-reports/TEST-*.xml');
  assert.deepEqual(requiredModules(command.reports[0]!, Object.keys(sbt1Files)), [
    'billing',
    'tax',
  ]);
  for (const arg of command.args!) assert.doesNotMatch(arg, /["%!^&|<>]/u);
});

test('sbt 1.x covers scala-* cross-version source folders and tracked ./sbt wrapper', () => {
  const files: Files = {
    'build.sbt': 'name := "app"',
    sbt: '#!/usr/bin/env bash',
    'sbt.bat': '@echo off',
    'core/src/test/scala-2.13/example/CoreSpec.scala': '',
    'api/src/test/java/example/ApiTest.java': '',
  };
  const command = commandOf(files);
  assert.equal(command.tool, './sbt');
  assert.deepEqual(command.wrapper, ['sbt', 'sbt.bat']);
  assert.ok(command.reports !== 'stdout');
  assert.deepEqual(requiredModules(command.reports[0]!, Object.keys(files)), ['api', 'core']);
});

test('sbt 2.x uses --server and testFull to disable background daemon and test cache', () => {
  const command = commandOf(sbt2Files);
  assert.deepEqual(command.args, [
    '--server',
    '--batch',
    '--no-colors',
    '--supershell=false',
    'testFull',
  ]);
  assert.ok(command.reports !== 'stdout');
  assert.deepEqual(command.reports, [{ files: 'target/out/**/test-reports/TEST-*.xml' }]);
  for (const arg of command.args!) assert.doesNotMatch(arg, /["%!^&|<>]/u);
});

test('sbt-extras ./sbt wrapper uses single-dash flags and omits --server for sbt 1.x and 2.x', () => {
  const sbtExtras = [
    '#!/usr/bin/env bash',
    '# https://github.com/paulp/sbt-extras',
    '# unlike official sbt, --batch is not supported here',
    'case "$1" in',
    '  -no-colors) addJava "-Dsbt.color=false" ;;',
    '  -batch) batch=true ;;',
    '  -D*) addJava "$1" ;;',
    'esac',
  ].join('\n');

  const sbt2Cmd = commandOf({ ...sbt2Files, sbt: sbtExtras });
  assert.equal(sbt2Cmd.tool, './sbt');
  assert.deepEqual(sbt2Cmd.wrapper, ['sbt']);
  assert.deepEqual(sbt2Cmd.args, ['-batch', '-no-colors', '-Dsbt.supershell=false', 'testFull']);
  assert.deepEqual(sbt2Cmd.reports, [{ files: 'target/out/**/test-reports/TEST-*.xml' }]);

  const sbt1Cmd = commandOf({ ...sbt1Files, sbt: sbtExtras });
  assert.equal(sbt1Cmd.tool, './sbt');
  assert.deepEqual(sbt1Cmd.args, ['-batch', '-no-colors', '-Dsbt.supershell=false', 'test']);

  // Stripped sbt-extras (no header comments, only single-dash -batch case branch).
  const stripped = '#!/usr/bin/env bash\ncase "$1" in\n  -batch) batch=true ;;\nesac\n';
  assert.deepEqual(commandOf({ ...sbt2Files, sbt: stripped }).args, [
    '-batch',
    '-no-colors',
    '-Dsbt.supershell=false',
    'testFull',
  ]);

  // Refusal hints also use sbt-extras flags instead of double-dash flags.
  assert.match(
    refusalOf({ ...sbt2Files, sbt: sbtExtras, 'pom.xml': '<project/>' }),
    /--test-command '\.\/sbt -batch -no-colors -Dsbt\.supershell=false testFull'/u,
  );

  // Official launcher script supporting --batch keeps double-dash flags and --server on sbt 2.x.
  const officialLauncher =
    '#!/usr/bin/env bash\ncase "$1" in\n  -batch | --batch) batch=true ;;\nesac\n';
  assert.deepEqual(commandOf({ ...sbt2Files, sbt: officialLauncher }).args, [
    '--server',
    '--batch',
    '--no-colors',
    '--supershell=false',
    'testFull',
  ]);
});

test('integration tests in src/it are named under notRun', () => {
  const files: Files = {
    ...sbt1Files,
    'billing/src/it/scala/example/billing/BillingIT.scala': '',
  };
  const command = commandOf(files);
  assert.deepEqual(command.notRun, [
    {
      folder: 'billing',
      file: 'build.sbt',
      reason: 'has integration tests in "src/it" that sbt test does not run',
    },
  ]);
});

test('Mill advice uses a tracked launcher and names a missing prerequisite otherwise', () => {
  const files = { 'build.mill': '', 'foo/test/src/FooSpec.scala': '' };
  for (const project of [files, { ...files, mill: 'notes' }]) {
    const advice = refusalOf(project);
    assert.match(advice, /[Ii]nstall Mill.*--test-command 'mill __\.test'/u);
    assert.doesNotMatch(advice, /\.\/mill/u);
  }
  const advice = refusalOf({ ...files, mill: '#!/usr/bin/env sh\nDEFAULT_MILL_VERSION=1.3.1\n' });
  assert.match(
    advice,
    /--test-command '\.\/mill __\.test' --test-reports 'out\/\*\*\/test-report\.xml' --test-environment JAVA_HOME/u,
  );
  assert.doesNotMatch(advice, /[Ii]nstall Mill/u);
});

test('Point 13 refusals: Mill, competing build, crossProject, disabled JUnit, skipped or overridden tests', () => {
  assert.ok(markers.includes('build.sbt') && markers.includes('build.mill'));
  assert.match(
    refusalOf({ 'build.mill': 'object foo extends ScalaModule', 'foo/test/src/FooSpec.scala': '' }),
    /Mill.*--test-command.*--test-reports/u,
  );
  assert.match(
    refusalOf({ ...sbt1Files, 'pom.xml': '<project/>' }),
    /Maven or Gradle.*--test-command 'sbt /u,
  );
  assert.match(
    refusalOf({
      ...sbt1Files,
      'build.sbt': 'lazy val core = crossProject(JVMPlatform, JSPlatform).in(file("core"))',
    }),
    /cross-platform.*[Ii]nstall sbt.*--test-command/u,
  );
  assert.match(
    refusalOf({
      ...sbt1Files,
      'build.sbt': 'lazy val root = project.disablePlugins(plugins.JUnitXmlReportPlugin)',
    }),
    /JUnitXmlReportPlugin/u,
  );
  assert.match(
    refusalOf({ ...sbt1Files, 'build.sbt': 'Test / skip := true' }),
    /Test \/ skip := true/u,
  );
  assert.match(
    refusalOf({ ...sbt1Files, 'build.sbt': 'test := TestResult.Passed' }),
    /overrides the sbt test task.*[Ii]nstall sbt/u,
  );
  // Commented settings never trigger a refusal.
  assert.equal(
    commandOf({
      ...sbt1Files,
      'build.sbt': '// crossProject(JSPlatform)\n/* Test / skip := true */\nname := "clean"',
    }).tool,
    'sbt',
  );
});

test('mixed repository: green Node root plus crossProject sbt subfolder refuses instead of silent skip', async (t) => {
  const { root, host, lines } = makeHost(t);
  const folder = join(root, 'mixed');
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(folder, {
    'package.json': JSON.stringify({ scripts: { test: 'node --test "test/**/*.test.js"' } }),
    'test/sum.test.js': '',
    'scala-lib/build.sbt': 'lazy val m = crossProject(JVMPlatform, JSPlatform)',
    'scala-lib/shared/src/test/scala/MSpec.scala': '',
    'scala-lib/shared/src/test/scala/NSpec.scala': '',
  });
  const exit = await run(['init', '--repository', folder], host);
  assert.equal(exit, EXIT.refused);
  const answer = JSON.parse(lines.at(-1)!);
  assert.equal(answer.refusal, 'stack_unsupported');
  assert.match(answer.message, /Scala in "scala-lib".*cross-platform/u);
});

const saved = join(import.meta.dirname, 'fixtures', 'reports', 'scala');

function judgeScala(
  files: Files,
  reports: readonly { readonly path: string; readonly fixture: string }[],
  exit = 0,
) {
  const command = commandOf(files);
  assert.ok(command.reports !== 'stdout');
  const loaded = reports.map(({ path, fixture }) => ({
    path,
    bytes: readFileSync(join(saved, fixture)),
  }));
  return judgeReports(
    {
      schemaVersion: 1,
      kind: 'command-reports',
      command: command.name,
      refusal: null,
      problems: [],
      exit,
      process: { runner: 1, parent: 1, command: 1, startedAt: 0, endedAt: 0 },
      expected: command.reports.map((place) =>
        expectedReports(place, requiredModules(place, Object.keys(files))),
      ),
      reports: loaded.map(({ path, bytes }) => ({
        path,
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      })),
    },
    junitXml,
    (index) => loaded[index]!.bytes,
  );
}

test('real sbt 1.13.2 and 2.1.3 reports: green, red, missing module, and empty verdicts', () => {
  const green = judgeScala(sbt1Files, [
    {
      path: 'billing/target/test-reports/TEST-example.billing.InvoiceSpec.xml',
      fixture: 'sbt1-green/billing/TEST-example.billing.InvoiceSpec.xml',
    },
    {
      path: 'tax/target/test-reports/TEST-example.tax.VatSuite.xml',
      fixture: 'sbt1-green/tax/TEST-example.tax.VatSuite.xml',
    },
  ]);
  assert.deepEqual(
    {
      passed: green.passed,
      skipped: green.skipped,
      failed: green.failed,
      problems: green.problems,
    },
    { passed: 4, skipped: 2, failed: [], problems: [] },
  );

  // Red test fails even if exit code were 0.
  const red = judgeScala(
    sbt1Files,
    [
      {
        path: 'billing/target/test-reports/TEST-example.billing.InvoiceSpec.xml',
        fixture: 'sbt1-red/billing/TEST-example.billing.InvoiceSpec.xml',
      },
      {
        path: 'tax/target/test-reports/TEST-example.tax.VatSuite.xml',
        fixture: 'sbt1-green/tax/TEST-example.tax.VatSuite.xml',
      },
    ],
    0,
  );
  assert.deepEqual(red.failed, ['example.billing.InvoiceSpec multiplies unit price by count']);

  // Missing module report blocks naming "!tax".
  const missingModule = judgeScala(sbt1Files, [
    {
      path: 'billing/target/test-reports/TEST-example.billing.InvoiceSpec.xml',
      fixture: 'sbt1-green/billing/TEST-example.billing.InvoiceSpec.xml',
    },
  ]);
  assert.equal(missingModule.failed.length, 0);
  assert.match(missingModule.problems.join(' '), /module "tax" has no report.*"!tax"/u);

  // Zero reports blocks (never green).
  const empty = judgeScala(sbt1Files, []);
  assert.ok(empty.problems.length > 0);

  // sbt 2.1.3 layout under target/out/jvm/scala-3.3.9/...
  const sbt2Green = judgeScala(sbt2Files, [
    {
      path: 'target/out/jvm/scala-3.3.9/billing/test-reports/TEST-example.billing.InvoiceSpec.xml',
      fixture: 'sbt1-green/billing/TEST-example.billing.InvoiceSpec.xml',
    },
    {
      path: 'target/out/jvm/scala-3.3.9/tax/test-reports/TEST-example.tax.VatSuite.xml',
      fixture: 'sbt2-green/tax/TEST-example.tax.VatSuite.xml',
    },
  ]);
  assert.deepEqual(
    {
      passed: sbt2Green.passed,
      skipped: sbt2Green.skipped,
      failed: sbt2Green.failed,
      problems: sbt2Green.problems,
    },
    { passed: 4, skipped: 2, failed: [], problems: [] },
  );
});
