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

- A standalone Xcode project whose `project.pbxproj` declares unit-test or UI-test targets is
  refused by `temrax init` with an explanation pointing to `--test-command` and `--test-reports`.
- When a Swift package also tracks an `.xcodeproj` with test targets alongside `Package.swift`,
  `temrax init` configures `swift test` for the package and names the Xcode project under `notRun`.
- An `.xcodeproj` without test targets (such as a thin app launcher) does not block setup.

## What counts and limits

- Every failing XCTest or Swift Testing case and every build error is red. Zero executed tests is
  blocked, never green.
- Tests receive `SWIFTPM_CACHE_PATH`, `SWIFT_TOOLCHAIN`, `DEVELOPER_DIR` and `SDKROOT`.
- Ignore `.build/` in `.gitignore` so SwiftPM's build folders do not trigger `dirty_tree`. If you
  need a completely clean checkout without `.build/`, pass `--scratch-path {reports}/build` in a
  custom `--test-command`.
- Platform-conditional targets (`#if os(macOS)`) run only on their matching host OS.
- Known SwiftPM Linux quirk: `throw XCTSkip(...)` inside XCTest is emitted without `<skipped/>` in
  `swift.xml` on Linux, whereas Swift Testing's `@Test(.disabled(...))` writes `<skipped>`.
