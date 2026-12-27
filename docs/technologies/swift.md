# Swift packages

Temrax runs the tests of Swift packages (`Package.swift`) on Linux and macOS using Swift Package
Manager. Both `XCTest` and `Swift Testing` (`import Testing`, `@Test`) are supported without
installing extra packages.

## Setup

Run `temrax init` in the package folder. It recognizes `Package.swift` with `.testTarget` (or
`Tests/**/*.swift`) without starting Swift and writes:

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

- Any `.xcodeproj` whose `project.pbxproj` declares unit-test or UI-test targets is named under
  `notRun` rather than blocking other languages in the same repository (such as a React Native,
  Capacitor or Flutter app with an `ios/` folder, or a Swift package alongside an `.xcodeproj`).
- When an Xcode project is the only project with tests in the repository, `temrax init` stops and
  reports that `notRun` reason so you can configure `xcodebuild` with `--test-command` and
  `--test-reports`.
- An `.xcodeproj` without test targets (such as a thin app launcher) produces no entry and does not
  block setup.

## What counts and limits

- Every failing XCTest or Swift Testing case and every build error is red. Zero executed tests is
  blocked, never green.
- Tests receive `SWIFTPM_CACHE_PATH`, `SWIFT_TOOLCHAIN`, `DEVELOPER_DIR` and `SDKROOT`.
- Ignore `.build/` in `.gitignore` so SwiftPM's build folders do not trigger `dirty_tree`. If you
  need a completely clean checkout without `.build/`, pass `--scratch-path {reports}/build` in a
  custom `--test-command`.
- If a run with coverage leaves `default.profraw` in the package root, add `/default.profraw`
  to that package's `.gitignore` and commit the rule before verification.
- Packages whose `Package.swift` declares `platforms` with only Apple device targets (`.iOS`,
  `.tvOS`, `.watchOS`, `.visionOS`, or `.macCatalyst`, without `.macOS`) are named under `notRun`
  rather than configured with `swift test`, because `swift test` builds for the host OS rather than
  a device simulator.
- Platform-conditional targets (`#if os(macOS)`) and packages declaring `platforms: [.macOS(...)]`
  run only on their matching host OS.
- Known SwiftPM Linux quirk: `throw XCTSkip(...)` inside XCTest is emitted without `<skipped/>` in
  `swift.xml` on Linux, whereas Swift Testing's `@Test(.disabled(...))` writes `<skipped>`.
