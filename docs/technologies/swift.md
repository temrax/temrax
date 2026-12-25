# Swift packages

**You need:** Node.js 24.12+ (or 26.x) with npm, Git 2.38+, GitHub CLI (`gh auth login`), a local clone of your GitHub repository, and Swift (`swift test`) on Linux (macOS uses the same command, though macOS Swift trials are still open).
Temrax runs your tests before a pull request merges, with no local install required (`npx` runs it directly; use `npx.cmd` if PowerShell blocks `npx`).

1. **Set up once on your default branch:** run `npx temrax init` at the repository root. It writes `temrax.config.json` and coding-agent instructions (`AGENTS.md`, `CLAUDE.md`, `.claude/`, `.agents/`, plus `GEMINI.md` if Gemini CLI is present) — or stops, explains why, and prints `--test-command` and `--test-reports` options or a starting command when setup cannot pick one automatically (if you ran `npx temrax`, prefix any printed `temrax ...` command with `npx`). Review, commit, and land those setup files on your default branch (via a normal pull request if it is protected).
2. **Deliver each pull request from its branch:** push your changes on a feature branch, open one ready (non-draft) pull request to your default branch, and from a clean checkout of that branch run `npx temrax deliver` (or ask your coding agent; Temrax detects the pull request automatically with no flags).

Delivery runs your configured tests on the pull request commit and merges it (`merged`), adds it to your GitHub merge queue (`enqueued`), or stops as `verified` on a protected branch without a queue (printing a merge command for the checked pull request head when a merge method is enabled, or stopping for you to merge on GitHub) — never merging if a test fails or no test passes.
When setup or delivery stops, see [When setup or delivery stops](../delivery/when-it-stops.md).

## Setup

Temrax runs the tests of Swift packages (`Package.swift`) using Swift Package Manager (verified on
Linux; macOS uses the same command, though macOS Swift trials remain open). Both `XCTest` and
`Swift Testing` (`import Testing`, `@Test`) are supported without installing extra packages.

`npx temrax init` recognizes `Package.swift` with `.testTarget` (or `Tests/**/*.swift`) without
starting Swift and writes (`{reports}` is a fresh temporary folder Temrax creates outside your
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
- Platform-conditional targets (`#if os(macOS)`) run only on their matching host OS.
- Known SwiftPM Linux quirk: `throw XCTSkip(...)` inside XCTest is emitted without `<skipped/>` in
  `swift.xml` on Linux, whereas Swift Testing's `@Test(.disabled(...))` writes `<skipped>`.
