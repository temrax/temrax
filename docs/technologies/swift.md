# Swift packages

**You need:** [Temrax prerequisites](../delivery/needs.md#what-it-needs) (Node.js 24.12+ or 26.x, Git 2.38+ / 2.41 on Windows, signed-in `gh` on GitHub) plus Swift (`swift` on `PATH` outside the checkout, matching the `swift-tools-version` in `Package.swift`; Swift 6+ for `Swift Testing`) on Linux (macOS uses the same command; macOS Swift trials remain open).

Run `npx temrax init` on your default branch, commit and land the setup files, then deliver pull requests from their branch with `npx temrax deliver` (use `npx.cmd` if PowerShell blocks `npx`; see [When setup or delivery stops](../delivery/when-it-stops.md)).

## Setup

Temrax runs the tests of Swift packages (`Package.swift`) using Swift Package Manager (verified on
Linux; macOS uses the same command, though macOS Swift trials remain open). Both `XCTest` and
`Swift Testing` (`import Testing`, `@Test`) are supported without installing extra packages.

`npx temrax init` recognizes a root `Package.swift` with `.testTarget` (or `Tests/**/*.swift`)
without starting Swift (use `--test-folder` together with `--test-command` and `--test-reports` for
a package in a subfolder; nested `Package.swift` packages below the root are not added
automatically) and writes (`{reports}` is a fresh temporary folder Temrax creates outside your
checkout for each run):

```sh
swift test --parallel --xunit-output {reports}/swift.xml
```

Why these arguments matter:

- **`--parallel`:** Swift Package Manager only writes the XCTest XUnit XML file when `--parallel`
  is set; without it, XCTest writes no XML file at all.
- **`{reports}/swift*.xml`:** In Swift 6, passing `--xunit-output {reports}/swift.xml` writes
  XCTest results to `{reports}/swift.xml` and Swift Testing (`@Test`) results to
  `{reports}/swift-swift-testing.xml`. Matching `swift*.xml` reads both frameworks together.

## Xcode projects

Xcode projects (`*.xcodeproj`, `*.xcworkspace`, `xcodebuild`) are not configured automatically:

- Any `.xcodeproj` whose `project.pbxproj` declares unit-test or UI-test targets is listed under
  `notRun` in `temrax init`'s JSON output (tests setup left out) rather than blocking other
  languages in the same repository (such as a React Native, Capacitor or Flutter app with an `ios/`
  folder, or a Swift package alongside an `.xcodeproj`).
- When an Xcode project is the only project with tests in the repository, `temrax init` stops and
  reports that `notRun` reason so you can configure `xcodebuild` (or a wrapper script that writes
  JUnit XML) with `--test-command` and `--test-reports`; see
  [Project test commands](../design/test-commands.md).
- An `.xcodeproj` without test targets (such as a thin app launcher) produces no entry and does not
  block setup.

## What counts and limits

- Every failing XCTest or Swift Testing case and every build error is red. Zero executed tests is
  blocked, never green.
- Tests receive `SWIFTPM_CACHE_PATH`, `SWIFT_TOOLCHAIN`, `DEVELOPER_DIR` and `SDKROOT`.
- Ignore `.build/` in `.gitignore` so SwiftPM's build folders do not trigger `dirty_tree`
  (uncommitted or unignored files in the checkout). If you need a completely clean checkout without
  `.build/`, pass `--scratch-path {reports}/build` in a custom `--test-command`.
- If a run with coverage leaves `default.profraw` in the package root, add `/default.profraw`
  to that package's `.gitignore` and commit the rule before verification.
- Packages whose `Package.swift` declares `platforms` with only Apple device targets (`.iOS`,
  `.tvOS`, `.watchOS`, `.visionOS`, or `.macCatalyst`, without `.macOS`) are named under `notRun`
  rather than configured with `swift test`, because `swift test` builds for the host OS rather than
  a device simulator.
- Platform-conditional targets (`#if os(macOS)`) and packages declaring `platforms: [.macOS(...)]`
  run only on their matching host OS.
- In a mixed Swift Package Manager and CMake repository where CMake calls `include(CTest)` without
  registering tests (and without `TEST_INCLUDE_FILE(S)` or computed test hooks), `temrax init`
  keeps the SwiftPM command with a one-sentence note instead of failing on zero CTest cases; a
  CMake project declaring Swift chooses Ninja when no generator is specified.
- Known SwiftPM Linux quirk: `throw XCTSkip(...)` inside XCTest is emitted without `<skipped/>` in
  `swift.xml` on Linux, whereas Swift Testing's `@Test(.disabled(...))` writes `<skipped>`.

To reach **Verified**, assert each result first and report the measured value (never the expected
text itself) at the end of the test via `TEMRAX_PROOF`:
`if let p = ProcessInfo.processInfo.environment["TEMRAX_PROOF"], let f = fopen(p, "ab") { fputs("balance-after=\(x)\n", f); fclose(f) }`.
See [Criteria and Verified](../delivery/criteria.md) for how **Verified** works and all
[reporting rules](../delivery/criteria.md#reporting-values-from-tests).
