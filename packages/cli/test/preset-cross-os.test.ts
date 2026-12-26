// V1.155 cross-OS preset checks:
// 1. `.NET` Framework (`net462..net481`) setup notes name Windows-only target frameworks.
// 2. Java/Kotlin setup notes warn when `./gradlew` or `./mvnw` lacks its lowercase Windows twin.
// 3. Swift packages declaring only Apple device platforms (`.iOS`/`.tvOS`/`.watchOS`/`.visionOS`/`.macCatalyst`)
//    move to `notRun` rather than emitting a broken host `swift test` command.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { commands as dotnetCommands, dotnetSetupNotes } from '../src/presets/dotnet.ts';
import { javaSetupNotes } from '../src/presets/java.ts';
import { javascriptExternalNote } from '../src/presets/javascript-project.ts';
import { commands as swiftCommands } from '../src/presets/swift.ts';
import { git } from './support/gate-world.ts';
import { commitAll } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

type Files = Readonly<Record<string, string>>;

const projectOf = (files: Files) => ({
  paths: Object.keys(files).sort(),
  read: (path: string) => files[path] ?? null,
});

function initRepo(t: test.TestContext, name: string, files: Files, platform?: NodeJS.Platform) {
  const created = makeHost(t);
  const shown: string[] = [];
  const host = {
    ...created.host,
    terminal: () => ({
      show: (text: string) => shown.push(text),
      ask: async () => '',
    }),
    ...(platform === undefined ? {} : { platform }),
  };
  const folder = join(created.root, name);
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(folder, files);
  return { folder, host, lines: created.lines, shown };
}

test('dotnetSetupNotes warns on net462..net481 Windows-only targets and stays silent on cross-OS targets', async (t) => {
  const net48Notes = dotnetSetupNotes([
    {
      name: 'dotnet-1',
      tool: 'dotnet',
      args: ['test', './Tests.csproj', '-f', 'net48', '--no-restore'],
      format: 'trx',
      reports: [{ files: '{reports}/dotnet-1.trx' }],
    },
  ]);
  assert.deepEqual(net48Notes, [
    'Configured .NET target framework "net48" requires Windows to run tests.',
    'In each new worktree and after package changes, run `dotnet restore ./Tests.csproj` before testing.',
  ]);

  const combinedNotes = dotnetSetupNotes([
    {
      name: 'dotnet-1',
      tool: 'dotnet',
      args: ['test', './A.csproj', '-f', 'net472', '--no-restore'],
      format: 'trx',
      reports: [{ files: '{reports}/dotnet-1.trx' }],
    },
    {
      name: 'dotnet-2',
      tool: 'dotnet',
      args: ['test', './B.csproj', '-f', 'net8.0-windows7.0', '--no-restore'],
      format: 'trx',
      reports: [{ files: '{reports}/dotnet-2.trx' }],
    },
    {
      name: 'dotnet-3',
      tool: 'dotnet',
      args: ['test', './C.csproj', '-f', 'net8.0', '--no-restore'],
      format: 'trx',
      reports: [{ files: '{reports}/dotnet-3.trx' }],
    },
  ]);
  assert.deepEqual(combinedNotes, [
    'Configured .NET target frameworks (net472, net8.0-windows7.0) require Windows to run tests.',
    'In each new worktree and after package changes, run `dotnet restore ./A.csproj` before testing.',
    'In each new worktree and after package changes, run `dotnet restore ./B.csproj` before testing.',
    'In each new worktree and after package changes, run `dotnet restore ./C.csproj` before testing.',
  ]);

  // Valid cross-OS twin: net8.0 / net10.0 emit no Windows-only note (only the --no-restore note).
  assert.deepEqual(
    dotnetSetupNotes([
      {
        name: 'dotnet-1',
        tool: 'dotnet',
        args: ['test', './Cross.csproj', '-f', 'net8.0', '--no-restore'],
        format: 'trx',
        reports: [{ files: '{reports}/dotnet-1.trx' }],
      },
    ]),
    [
      'In each new worktree and after package changes, run `dotnet restore ./Cross.csproj` before testing.',
    ],
  );

  // Full preset -> note pipeline with simulated Windows host works identically on every OS.
  const net48Files: Files = {
    'Calc.Tests.csproj': `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFrameworks>net8.0;net48</TargetFrameworks>
    <IsTestProject>true</IsTestProject>
  </PropertyGroup>
  <ItemGroup>
    <PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.11.0" />
    <PackageReference Include="xunit" Version="2.9.0" />
  </ItemGroup>
</Project>
`,
    'CalcTests.cs': 'public class CalcTests {}',
  };
  const winPreset = dotnetCommands(projectOf(net48Files), { platform: 'win32' });
  assert.ok(typeof winPreset !== 'string');
  const note = javascriptExternalNote(
    winPreset.commands,
    Object.keys(net48Files).sort(),
    (path) => net48Files[path] ?? null,
  );
  assert.ok(note !== null);
  assert.match(note, /net48.*requires Windows/u);

  // On actual Windows hosts, end-to-end `temrax init` prints the Windows-only note for net48.
  if (process.platform === 'win32') {
    const winInit = initRepo(t, 'dotnet-net48-win', net48Files);
    const exit = await run(['init', '--repository', winInit.folder], winInit.host);
    assert.equal(exit, EXIT.passed, winInit.shown.join('\n'));
    assert.match(winInit.shown.join('\n'), /net48.*requires Windows/u);
  }
});

test('javaSetupNotes warns when tracked ./gradlew or ./mvnw lacks a lowercase Windows twin', async (t) => {
  // Missing Windows twin at subfolder (firecrawl/firecrawl pattern) and uppercase twin.
  const missingGradle = javaSetupNotes(
    [
      {
        name: 'gradle',
        cwd: 'apps/java-sdk',
        tool: './gradlew',
        wrapper: ['apps/java-sdk/gradlew'],
        args: ['check'],
        format: 'junit-xml',
        reports: [{ files: '{module}/build/test-results/test/TEST-*.xml' }],
      },
    ],
    ['apps/java-sdk/gradlew', 'apps/java-sdk/build.gradle'],
    () => null,
  );
  assert.deepEqual(missingGradle, [
    'Tracked wrapper "apps/java-sdk/gradlew" has no lowercase Windows twin ("apps/java-sdk/gradlew.bat"); verification on Windows stops with tool_missing until it is committed.',
  ]);

  const uppercaseTwin = javaSetupNotes(
    [
      {
        name: 'maven',
        tool: './mvnw',
        wrapper: ['mvnw', 'mvnw.CMD'],
        args: ['verify'],
        format: 'junit-xml',
        reports: [{ files: '{module}/target/surefire-reports/TEST-*.xml' }],
      },
    ],
    ['mvnw', 'mvnw.CMD', 'pom.xml'],
    () => null,
  );
  assert.deepEqual(uppercaseTwin, [
    'Tracked wrapper "mvnw" has no lowercase Windows twin ("mvnw.cmd"); verification on Windows stops with tool_missing until it is committed.',
  ]);

  // Valid cross-OS twin: both POSIX and lowercase Windows wrappers stay quiet.
  assert.deepEqual(
    javaSetupNotes(
      [
        {
          name: 'gradle',
          cwd: 'apps/java-sdk',
          tool: './gradlew',
          wrapper: ['apps/java-sdk/gradlew', 'apps/java-sdk/gradlew.bat'],
          args: ['check'],
          format: 'junit-xml',
          reports: [{ files: '{module}/build/test-results/test/TEST-*.xml' }],
        },
        {
          name: 'maven',
          tool: './mvnw',
          wrapper: ['mvnw', 'mvnw.cmd'],
          args: ['verify'],
          format: 'junit-xml',
          reports: [{ files: '{module}/target/surefire-reports/TEST-*.xml' }],
        },
      ],
      ['apps/java-sdk/gradlew', 'apps/java-sdk/gradlew.bat', 'mvnw', 'mvnw.cmd'],
      () => null,
    ),
    [],
  );

  // End-to-end `temrax init` prints the missing-twin note for POSIX-only gradlew and stays quiet with gradlew.bat.
  const posixOnly = initRepo(t, 'gradle-posix-only', {
    'build.gradle': 'plugins { id "java" }\n',
    'settings.gradle': 'rootProject.name = "sdk"\n',
    gradlew: '#!/bin/sh\n',
    'src/test/java/CalcTest.java': 'class CalcTest {}',
  });
  assert.equal(await run(['init', '--repository', posixOnly.folder], posixOnly.host), EXIT.passed);
  assert.match(posixOnly.shown.join('\n'), /gradlew.*gradlew\.bat.*tool_missing/u);

  const withTwin = initRepo(t, 'gradle-with-twin', {
    'build.gradle': 'plugins { id "java" }\n',
    'settings.gradle': 'rootProject.name = "sdk"\n',
    gradlew: '#!/bin/sh\n',
    'gradlew.bat': '@echo off\r\n',
    'src/test/java/CalcTest.java': 'class CalcTest {}',
  });
  assert.equal(await run(['init', '--repository', withTwin.folder], withTwin.host), EXIT.passed);
  assert.doesNotMatch(withTwin.shown.join('\n'), /Windows twin/u);
});

test('Swift preset moves Apple device-only Package.swift to notRun while keeping macOS and cross-OS packages configured', async (t) => {
  // Refusal / notRun side: iOS-only and multi-device (iOS + tvOS) packages cannot run host `swift test`.
  const iosOnly = swiftCommands(
    projectOf({
      'Package.swift': `// swift-tools-version: 5.9
import PackageDescription
let package = Package(
  name: "VoiceStudioKit",
  platforms: [.iOS(.v15), .visionOS(.v1)],
  targets: [.target(name: "Kit"), .testTarget(name: "KitTests", dependencies: ["Kit"])]
)
`,
      'Tests/KitTests/KitTests.swift': 'import XCTest\n',
    }),
  );
  assert.deepEqual(iosOnly, {
    commands: [],
    environment: [],
    notRun: [
      {
        folder: '.',
        file: 'Package.swift',
        reason:
          'targets only Apple device platforms (iOS, visionOS) that swift test cannot run on a host OS (requires xcodebuild with a simulator on macOS)',
      },
    ],
  });

  // Valid twin 1: package including `.macOS` alongside `.iOS` stays configured.
  const macAndIos = swiftCommands(
    projectOf({
      'Package.swift': `// swift-tools-version: 5.9
import PackageDescription
let package = Package(
  name: "SharedKit",
  platforms: [.macOS(.v13), .iOS(.v15)],
  targets: [.target(name: "Shared"), .testTarget(name: "SharedTests", dependencies: ["Shared"])]
)
`,
      'Tests/SharedTests/SharedTests.swift': 'import XCTest\n',
    }),
  );
  assert.ok(typeof macAndIos !== 'string');
  assert.equal(macAndIos.commands.length, 1);
  assert.equal(macAndIos.commands[0]!.tool, 'swift');
  assert.equal(macAndIos.notRun, undefined);

  // Valid twin 2: package with no `platforms:` (or only commented-out `platforms: [.iOS(.v15)]`) stays configured.
  const commentedIos = swiftCommands(
    projectOf({
      'Package.swift': `// swift-tools-version: 5.9
import PackageDescription
// platforms: [.iOS(.v15)]
let package = Package(
  name: "CrossKit",
  targets: [.target(name: "Cross"), .testTarget(name: "CrossTests", dependencies: ["Cross"])]
)
`,
      'Tests/CrossTests/CrossTests.swift': 'import XCTest\n',
    }),
  );
  assert.ok(typeof commentedIos !== 'string');
  assert.equal(commentedIos.commands.length, 1);
  assert.equal(commentedIos.notRun, undefined);

  // End-to-end mixed repo (VoiceStudio pattern): Node runs and mobile/ios Package.swift is named under notRun.
  const mixed = initRepo(t, 'mixed-ios-swift', {
    'package.json': JSON.stringify({ scripts: { test: 'node --test "test/**/*.test.js"' } }),
    'test/sum.test.js': 'import test from "node:test"; test("ok", () => {});\n',
    'mobile/ios/VoiceStudioKit/Package.swift': `// swift-tools-version: 5.9
import PackageDescription
let package = Package(
  name: "VoiceStudioKit",
  platforms: [.iOS(.v16)],
  targets: [.target(name: "VoiceStudioKit"), .testTarget(name: "VoiceStudioKitTests", dependencies: ["VoiceStudioKit"])]
)
`,
    'mobile/ios/VoiceStudioKit/Tests/VoiceStudioKitTests/VoiceTests.swift': 'import XCTest\n',
  });
  assert.equal(await run(['init', '--repository', mixed.folder], mixed.host), EXIT.passed);
  const mixedAnswer = JSON.parse(mixed.lines.at(-1)!) as {
    notRun?: readonly { folder: string; file: string; reason: string }[];
  };
  assert.ok(
    mixedAnswer.notRun?.some(
      (entry) =>
        entry.folder === 'mobile/ios/VoiceStudioKit' &&
        entry.file === 'mobile/ios/VoiceStudioKit/Package.swift' &&
        /Apple device platforms \(iOS\)/u.test(entry.reason),
    ),
    JSON.stringify(mixedAnswer),
  );

  // Standalone iOS-only package refuses with stack_unknown naming Package.swift.
  const soloIos = initRepo(t, 'solo-ios-swift', {
    'Package.swift': `// swift-tools-version: 5.9
import PackageDescription
let package = Package(
  name: "OnlyIOS",
  platforms: [.iOS(.v16)],
  targets: [.target(name: "OnlyIOS"), .testTarget(name: "OnlyIOSTests", dependencies: ["OnlyIOS"])]
)
`,
    'Tests/OnlyIOSTests/OnlyIOSTests.swift': 'import XCTest\n',
  });
  assert.equal(await run(['init', '--repository', soloIos.folder], soloIos.host), EXIT.refused);
  const soloAnswer = JSON.parse(soloIos.lines.at(-1)!) as { refusal: string; message: string };
  assert.equal(soloAnswer.refusal, 'stack_unknown');
  assert.match(soloAnswer.message, /Package\.swift.*Apple device platforms \(iOS\)/u);

  // Valid twins (Codex 2 V1.155 findings): uncertain/non-literal platform lists or quoted text
  // outside Package(...) must never falsely exclude a valid Swift package.
  const validNonExcluded: ReadonlyArray<readonly [string, string]> = [
    [
      'constant-macOS-element',
      `// swift-tools-version: 5.9
import PackageDescription
let desktop: SupportedPlatform = .macOS(.v12)
let package = Package(
  name: "MixedConst",
  platforms: [.iOS(.v15), desktop],
  targets: [.target(name: "MixedConst"), .testTarget(name: "MixedConstTests", dependencies: ["MixedConst"])]
)
`,
    ],
    [
      'earlier-quoted-platforms-with-mixed-package',
      `// swift-tools-version: 5.9
import PackageDescription
let doc = "platforms: [.iOS(.v15)]"
let package = Package(
  name: "QuotedBeforeMixed",
  platforms: [.iOS(.v15), .macOS(.v12)],
  targets: [.target(name: "App"), .testTarget(name: "AppTests", dependencies: ["App"])]
)
`,
    ],
    [
      'earlier-quoted-platforms-without-package-platforms',
      `// swift-tools-version: 5.9
import PackageDescription
let doc = #"platforms: [.iOS(.v15)]"#
let package = Package(
  name: "QuotedOnly, platforms: [.iOS(.v15)], end",
  targets: [.target(name: "App"), .testTarget(name: "AppTests", dependencies: ["App"])]
)
`,
    ],
    [
      'concatenated-platforms-list',
      `// swift-tools-version: 5.9
import PackageDescription
let extra: [SupportedPlatform] = [.macOS(.v12)]
let package = Package(
  name: "Concat",
  platforms: [.iOS(.v15)] + extra,
  targets: [.target(name: "App"), .testTarget(name: "AppTests", dependencies: ["App"])]
)
`,
    ],
    [
      'mutated-package-platforms',
      `// swift-tools-version: 5.9
import PackageDescription
let package = Package(
  name: "Mutated",
  platforms: [.iOS(.v15)],
  targets: [.target(name: "App"), .testTarget(name: "AppTests", dependencies: ["App"])]
)
package.platforms?.append(.macOS(.v12))
`,
    ],
    [
      'element-with-trailing-expr',
      `// swift-tools-version: 5.9
import PackageDescription
let package = Package(
  name: "TrailingExpr",
  platforms: [.iOS(.v15) ?? .macOS(.v12)],
  targets: [.target(name: "App"), .testTarget(name: "AppTests", dependencies: ["App"])]
)
`,
    ],
  ];

  for (const [label, manifest] of validNonExcluded) {
    const files: Files = {
      'Package.swift': manifest,
      'Tests/AppTests/AppTests.swift': 'import XCTest\n',
    };
    const preset = swiftCommands(projectOf(files));
    assert.ok(typeof preset !== 'string', label);
    assert.equal(preset.commands.length, 1, label);
    assert.equal(preset.commands[0]!.tool, 'swift', label);
    assert.equal(preset.notRun, undefined, label);

    const repo = initRepo(t, `swift-valid-${label}`, files);
    assert.equal(
      await run(['init', '--repository', repo.folder], repo.host),
      EXIT.passed,
      `${label}: ${repo.lines.at(-1)}`,
    );
  }
});
