# Scala

**You need:** Node.js 24.12+ (or 26.x) with npm, Git 2.38+, GitHub CLI (`gh auth login`), a local clone of your GitHub repository, and a JDK and `sbt` on `PATH` outside the checkout (or tracked `./sbt`).
Temrax runs your tests before a pull request merges, with no local install required (`npx` runs it directly; use `npx.cmd` if PowerShell blocks `npx`).

1. **Set up once on your default branch:** run `npx temrax init` at the repository root. It writes `temrax.config.json` and coding-agent instructions (`AGENTS.md`, `CLAUDE.md`, `.claude/`, `.agents/`, plus `GEMINI.md` if Gemini CLI is present) — or stops, explains why, and prints `--test-command` and `--test-reports` options or a starting command when setup cannot pick one automatically (if you ran `npx temrax`, prefix any printed `temrax ...` command with `npx`). Review, commit, and land those setup files on your default branch (via a normal pull request if it is protected).
2. **Deliver each pull request from its branch:** push your changes on a feature branch, open one ready (non-draft) pull request to your default branch, and from a clean checkout of that branch run `npx temrax deliver` (or ask your coding agent; Temrax detects the pull request automatically with no flags).

Delivery runs your configured tests on the pull request commit and merges it (`merged`), adds it to your GitHub merge queue (`enqueued`), or stops as `verified` on a protected branch without a queue (printing a merge command for the checked pull request head when a merge method is enabled, or stopping for you to merge on GitHub) — never merging if a test fails or no test passes.
When setup or delivery stops, see [When setup or delivery stops](../delivery/when-it-stops.md).

## Setup

Temrax runs the tests of Scala projects that build with sbt. sbt's built-in `JUnitXmlReportPlugin`
writes standard JUnit XML reports for ScalaTest, MUnit, specs2 and junit-interface without
installing anything extra.

`npx temrax init` recognizes `build.sbt` and reads `sbt.version` from `project/build.properties`
without starting sbt:

- **sbt 1.x** (default): `sbt --batch --no-colors --supershell=false test`
- **sbt 2.x** (`sbt.version=2.*`): `sbt --server --batch --no-colors --supershell=false testFull`

A tracked root `./sbt` wrapper script is used instead of `sbt` on PATH. When `./sbt` is an
`sbt-extras` script (which accepts single-dash options and launches the sbt jar directly), Temrax
passes `-batch -no-colors -Dsbt.supershell=false` with `test` (sbt 1.x) or `testFull` (sbt 2.x).

Why sbt 2.x uses `--server` and `testFull`:

- In sbt 2.x, `sbt test` is incremental and restores cached results from disk without re-running
  unchanged tests. `testFull` bypasses the test cache so every suite executes.
- By default, sbt 2.x starts a detached background server via the `sbtn` thin client and creates
  `.bsp/`. Passing `--server` runs sbt 2.x in the foreground process, leaves no background process
  behind, and avoids creating `.bsp/`.

## What counts

- **sbt 1.x:** every module with Scala or Java sources under `src/test/scala`, `src/test/scala-*` or
  `src/test/java` must write at least one report under `{module}/target/test-reports/TEST-*.xml`.
- **sbt 2.x:** reports are written under `target/out/**/test-reports/TEST-*.xml`. Because sbt 2.x
  keys output folders by project ID rather than directory path, Temrax verifies all reports under
  `target/out/**/test-reports/` together.
- A failed test or compile error is red. Zero executed tests or a missing module report is blocked,
  never green.
- If a module has helper files under `src/test` and runs no tests on purpose, exclude it in
  `temrax.config.json` by adding `"!<module>"` to `modules` under
  `evidence.stack.commands[].reports`:

  ```json
  "reports": [
    {
      "files": "{module}/target/test-reports/TEST-*.xml",
      "modules": ["{module}/src/test/scala/**/*.scala", "!helpers"]
    }
  ]
  ```

## Projects that need a choice or another command

- **Cross-platform builds** (`crossProject`, `ScalaJSPlugin`, `ScalaNativePlugin`): module report
  folders and required runtimes (Node.js, LLVM/Clang) depend on the target platform. `temrax init`
  refuses and prints a command line to adapt.
- **Integration tests (`src/it/`):** `sbt test` does not run `it:test`. `temrax init` lists modules
  with tests in `src/it/` under `notRun` in its JSON output (tests setup left out). Add a second
  command with `--test-command` if you want them verified as well.
- **Mill (`build.mill`, `build.sc`):** not configured automatically; `temrax init` refuses with a
  ready `--test-command` / `--test-reports` example.
- **Scala inside Maven or Gradle:** Maven (`pom.xml`) and Gradle (`build.gradle(.kts)`) are handled
  by the [Java and Kotlin preset](java.md) as it works today, which matches `src/test/java`,
  `src/test/kotlin` and `src/test/groovy`. For pure Scala tests in Maven (`scalatest-maven-plugin`)
  or Gradle (`scala` plugin with `src/test/scala`), pass `--test-command` and `--test-reports`
  directly.
- If `build.sbt` disables `JUnitXmlReportPlugin`, sets `Test / skip := true` or overrides `test :=`,
  `temrax init` refuses instead of accepting silent skips.

## Environment and limits

- Tests receive `JAVA_HOME`, `COURSIER_CACHE` and `SBT_IVY_HOME`. Memory settings belong in
  `.jvmopts` or `.sbtopts`.
- Ignore `target/` and `project/target/` in `.gitignore` so sbt's build folders do not trigger
  `dirty_tree` (uncommitted or unignored files in the checkout).
- On Linux and macOS, a tracked `./sbt` script must be executable (`git update-index --chmod=+x sbt`).
- On Windows, official `sbt.bat` supports `--batch`, `--no-colors` and `--supershell=false`. Older
  Windows `sbt.bat` launchers do not accept `--server` (used only for sbt 2.x).
