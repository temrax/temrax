// The preset for Swift packages (`docs/technologies/swift.md`, V1.69).
// Verifies SwiftPM setup, Xcode project refusals and `notRun`, and real Swift 6.4.4 XUnit reports.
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
import { commands, markers } from '../src/presets/swift.ts';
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

const swiftPackage: Files = {
  'Package.swift':
    'let package = Package(name: "Ledger", targets: [.target(name: "Billing"), .testTarget(name: "BillingTests", dependencies: ["Billing"])])',
  'Sources/Billing/Invoice.swift': '',
  'Tests/BillingTests/InvoiceTests.swift': '',
};

const XCODE_UNIT_PBX = 'productType = "com.apple.product-type.bundle.unit-test";';
const XCODE_APP_ONLY_PBX = 'productType = "com.apple.product-type.application";';

test('Swift package configures --parallel --xunit-output covering XCTest and Swift Testing', () => {
  assert.ok(markers.includes('Package.swift'));
  const command = commandOf(swiftPackage);
  assert.equal(command.name, 'swift');
  assert.equal(command.tool, 'swift');
  assert.deepEqual(command.args, ['test', '--parallel', '--xunit-output', '{reports}/swift.xml']);
  assert.equal(command.format, 'junit-xml');
  assert.deepEqual(command.reports, [{ files: '{reports}/swift*.xml' }]);
  assert.deepEqual(command.environment, [
    'SWIFTPM_CACHE_PATH',
    'SWIFT_TOOLCHAIN',
    'DEVELOPER_DIR',
    'SDKROOT',
  ]);
  for (const arg of command.args!) assert.doesNotMatch(arg, /["%!^&|<>]/u);
});

test('standalone Xcode project with tests is named under notRun, while app-only Xcode launcher is ignored', async (t) => {
  assert.deepEqual(commands(project({ 'project.pbxproj': XCODE_UNIT_PBX })), {
    commands: [],
    environment: [],
    notRun: [
      {
        folder: '.',
        file: 'project.pbxproj',
        reason:
          'has Xcode test targets that swift test does not run (Xcode projects need xcodebuild on macOS)',
      },
    ],
  });
  assert.deepEqual(commands(project({ 'project.pbxproj': XCODE_APP_ONLY_PBX })), {
    commands: [],
    environment: [],
  });
  // When nothing else is left in the repository, `temrax init` stops and names the Xcode project.
  const { root, host, lines } = makeHost(t);
  const folder = join(root, 'xcode-only');
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(folder, { 'App.xcodeproj/project.pbxproj': XCODE_UNIT_PBX });
  const exit = await run(['init', '--repository', folder], host);
  assert.equal(exit, EXIT.refused);
  const answer = JSON.parse(lines.at(-1)!) as { refusal: string; message: string };
  assert.equal(answer.refusal, 'stack_unknown');
  assert.match(answer.message, /App\.xcodeproj.*xcodebuild/u);
  assert.doesNotMatch(answer.message, /but no test|Add a test/u);
  assert.equal(answer.message.match(/--test-command\b/gu)?.length, 1);
});

test('Swift package alongside Xcode test project configures swift test and names Xcode in notRun', () => {
  const files: Files = {
    ...swiftPackage,
    'Ledger.xcodeproj/project.pbxproj': XCODE_UNIT_PBX,
  };
  const command = commandOf(files);
  assert.equal(command.tool, 'swift');
  assert.deepEqual(command.notRun, [
    {
      folder: '.',
      file: 'Ledger.xcodeproj/project.pbxproj',
      reason:
        'has Xcode test targets that swift test does not run (Xcode projects need xcodebuild on macOS)',
    },
  ]);
});

test('Swift package without tests returns no commands', () => {
  const noTests: Files = {
    'Package.swift':
      '// .testTarget(name: "Commented")\nlet package = Package(name: "Lib", targets: [.target(name: "Lib")])',
    'Sources/Lib/Lib.swift': '',
  };
  assert.deepEqual(commands(project(noTests)), { commands: [], environment: [] });
});

test('React Native layout: green Node root plus ios/ Xcode test project configures Node and names Xcode in notRun', async (t) => {
  const { root, host, lines } = makeHost(t);
  const folder = join(root, 'react-native-ios');
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(folder, {
    'package.json': JSON.stringify({ scripts: { test: 'node --test "test/**/*.test.js"' } }),
    'test/sum.test.js': '',
    'ios/App.xcodeproj/project.pbxproj': XCODE_UNIT_PBX,
  });
  const exit = await run(['init', '--repository', folder], host);
  assert.equal(exit, EXIT.passed);
  const answer = JSON.parse(lines.at(-1)!) as {
    notRun?: readonly { technology: string; folder: string; file: string; reason: string }[];
  };
  assert.deepEqual(answer.notRun, [
    {
      technology: 'Swift',
      folder: 'ios/App.xcodeproj',
      file: 'ios/App.xcodeproj/project.pbxproj',
      reason:
        'has Xcode test targets that swift test does not run (Xcode projects need xcodebuild on macOS)',
    },
  ]);
});

const saved = join(import.meta.dirname, 'fixtures', 'reports', 'swift');

function judgeSwift(
  reports: readonly { readonly path: string; readonly fixture: string }[],
  exit = 0,
) {
  const command = commandOf(swiftPackage);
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
        expectedReports(place, requiredModules(place, Object.keys(swiftPackage))),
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

test('real Swift 6.4.4 XUnit reports: XCTest + Swift Testing green, red, and zero-test verdicts', () => {
  const green = judgeSwift([
    { path: '{reports}/swift.xml', fixture: 'green/swift.xml' },
    { path: '{reports}/swift-swift-testing.xml', fixture: 'green/swift-swift-testing.xml' },
  ]);
  assert.deepEqual(
    {
      passed: green.passed,
      skipped: green.skipped,
      failed: green.failed,
      problems: green.problems,
    },
    { passed: 5, skipped: 1, failed: [], problems: [] },
  );

  // Red XCTest fails even with exit 0.
  const redXctest = judgeSwift(
    [
      { path: '{reports}/swift.xml', fixture: 'red-xctest/swift.xml' },
      { path: '{reports}/swift-swift-testing.xml', fixture: 'green/swift-swift-testing.xml' },
    ],
    0,
  );
  assert.deepEqual(redXctest.failed, ['BillingTests.InvoiceTests testMultiplies']);

  // Red Swift Testing fails even with exit 0.
  const redSwiftTest = judgeSwift(
    [
      { path: '{reports}/swift.xml', fixture: 'green/swift.xml' },
      {
        path: '{reports}/swift-swift-testing.xml',
        fixture: 'red-swifttest/swift-swift-testing.xml',
      },
    ],
    0,
  );
  assert.deepEqual(redSwiftTest.failed, ['TaxTests.VatTests germanRate()']);

  // Zero-test XML blocks (never green).
  const zero = judgeSwift([
    { path: '{reports}/swift-swift-testing.xml', fixture: 'zero/swift-swift-testing.xml' },
  ]);
  assert.equal(zero.passed, 0);
  assert.ok(zero.problems.length > 0);
});
