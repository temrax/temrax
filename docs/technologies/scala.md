# Scala

Temrax runs the tests of Scala projects that build with sbt. sbt's built-in `JUnitXmlReportPlugin`
writes standard JUnit XML reports for ScalaTest, MUnit, specs2, junit-interface and ZIO Test without
installing anything extra.

## Setup

Run `temrax init` in the project folder. It recognizes `build.sbt` and reads `sbt.version` from
`project/build.properties` without starting sbt:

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
  `temrax.config.json` by adding `"!<module>"` to `modules`.

## Projects that need a choice or another command

- **Cross-platform builds** (`crossProject`, `ScalaJSPlugin`, `ScalaNativePlugin`): module report
  folders and required runtimes (Node.js, LLVM/Clang) depend on the target platform. `temrax init`
  refuses and prints a command line to adapt.
- **Integration tests (`src/it/`)** appear under `notRun` because the preset runs the unit suite.
  After setup, keep the generated unit command in `temrax.config.json`. Append your project's
  integration command with its own name and report paths to
  [`evidence.stack.commands`](../design/test-commands.md#configuration) on the default branch.
  Rerunning `temrax init` with a different command list causes `init_conflict`. On first setup,
  explicit commands replace automatic selection, so pass a `--test-command` and `--test-reports`
  pair for each suite, including unit tests. Use `--test-environment` for each variable you need.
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
  `dirty_tree`.
- On Linux and macOS, a tracked `./sbt` script must be executable (`git update-index --chmod=+x sbt`).
- On Windows, official `sbt.bat` supports `--batch`, `--no-colors` and `--supershell=false`. Older
  Windows `sbt.bat` launchers do not accept `--server` (used only for sbt 2.x).
