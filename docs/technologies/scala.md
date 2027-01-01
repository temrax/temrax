# Scala

**You need:** [Temrax prerequisites](../delivery/needs.md#what-it-needs) (Node.js 24.12+ or 26.x, Git 2.38+ / 2.41 on Windows, signed-in `gh` on GitHub) plus a JDK matching what your build requires and `sbt` on `PATH` outside the checkout (or tracked `./sbt`). Temrax passes `JAVA_HOME` without installing or switching JDKs.

Run `npx temrax init` on your default branch, commit and land the setup files, then deliver pull requests from their branch with `npx temrax deliver` (use `npx.cmd` if PowerShell blocks `npx`; see [When setup or delivery stops](../delivery/when-it-stops.md)).

## Setup

Temrax runs the tests of Scala projects that build with sbt. sbt's built-in `JUnitXmlReportPlugin`
writes standard JUnit XML reports for ScalaTest, MUnit, specs2 and junit-interface without
installing anything extra.

`npx temrax init` recognizes `build.sbt` and reads `sbt.version` from `project/build.properties`
without starting sbt (defaulting to sbt 1.x when `sbt.version` is absent):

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
  refuses and asks for one command that runs all suites and checks.
- **Integration tests (`src/it/`)** appear under `notRun` because the preset runs the unit suite.
  After setup, keep the generated unit command in `temrax.config.json`. Append your project's
  integration command with its own name and report paths to
  [`evidence.stack.commands`](../design/test-commands.md#configuration) on the default branch.
  Rerunning `temrax init` with a different command list causes `init_conflict`. On first setup,
  explicit commands replace automatic selection, so pass a `--test-command` and `--test-reports`
  pair for each suite, including unit tests. Use `--test-environment` for each variable you need.
- **Mill (`build.mill`, `build.sc`):** not configured automatically; `temrax init` refuses and
  asks for one command that runs all suites and checks.
- **Scala inside Maven or Gradle:** When `build.sbt` stands alongside Maven (`pom.xml`) or Gradle
  (`build.gradle(.kts)`, `settings.gradle(.kts)`) in the same folder, `temrax init` refuses and
  asks for one command that runs all suites and checks. Standalone Maven and Gradle builds are handled
  by the [Java and Kotlin preset](java.md) as it works today, which matches `src/test/java`,
  `src/test/kotlin` and `src/test/groovy`. For pure Scala tests in Maven (`scalatest-maven-plugin`)
  or Gradle (`scala` plugin with `src/test/scala`), pass `--test-command` and `--test-reports`
  directly.
- If `build.sbt` disables `JUnitXmlReportPlugin`, sets `Test / skip := true` (or `skip in Test := true`),
  or overrides `test :=`, `temrax init` refuses instead of accepting silent skips. Setup discovers
  unit tests under `src/test/scala`, `src/test/scala-*`, and `src/test/java` and lists `src/it/`
  under `notRun`; other custom sbt test configurations or runtime test filters in `build.sbt` are
  not discovered statically.

## Environment and limits

- Tests receive `JAVA_HOME`, `COURSIER_CACHE` and `SBT_IVY_HOME`. Memory settings belong in
  `.jvmopts` or `.sbtopts`.
- Ignore `target/` and `project/target/` in `.gitignore` so sbt's build folders do not trigger
  `dirty_tree` (uncommitted or unignored files in the checkout).
- On Linux and macOS, a tracked `./sbt` script must be executable (`git update-index --chmod=+x sbt`).
- On Windows, official `sbt.bat` supports `--batch`, `--no-colors` and `--supershell=false`. Older
  Windows `sbt.bat` launchers do not accept `--server` (used only for sbt 2.x).

To reach **Verified**, assert each result first and report the measured value (never the expected
text itself) at the end of the test via `TEMRAX_PROOF` (Java 8+):
`sys.env.get("TEMRAX_PROOF").foreach(p => java.nio.file.Files.write(java.nio.file.Paths.get(p), s"balance-after=$x\n".getBytes(java.nio.charset.StandardCharsets.UTF_8), java.nio.file.StandardOpenOption.CREATE, java.nio.file.StandardOpenOption.APPEND))`.
See [Criteria and Verified](../delivery/criteria.md) for how **Verified** works and all
[reporting rules](../delivery/criteria.md#reporting-values-from-tests).
