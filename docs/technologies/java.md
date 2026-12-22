# Java and Kotlin

Temrax runs the tests of Java and Kotlin projects that build with Maven or Gradle. It runs the whole
suite on every change and reads the JUnit reports both tools write by themselves. JUnit 4, JUnit 5
and TestNG work the same way. You install nothing extra.

## Setup

Run `temrax init` in the project folder. It recognizes `pom.xml`, `settings.gradle(.kts)` and
`build.gradle(.kts)` and writes the test command into `temrax.config.json`:

- Maven: `mvn --batch-mode --no-transfer-progress --fail-at-end clean verify`
- Gradle: `gradle --no-daemon --console=plain --continue --no-build-cache check`

A tracked `mvnw` or `gradlew` is used instead of the installed program. Further arguments keep the
Kotlin compiler inside the build, put Kotlin's project folder below `build/` and turn off Maven's
build cache extension. Keep them: a process that outlives the build blocks the run, and a cached
result is no test run.

If you run the command yourself in PowerShell, put quotes around every argument with a `-D` or
`-P` and an equals sign, such as `"-Dmaven.build.cache.enabled=false"`. PowerShell otherwise splits it
at the first dot.

Two kinds of project need a choice:

- With build files for Maven and for Gradle, `temrax init` stops and prints one complete command
  line for each. Run the one for the build that counts. Set up this way, Temrax reads every report it
  finds but does not notice a single module that writes none.
- Kotlin Multiplatform projects keep their tests in other folders. Name the command and the reports.

Android projects are not supported. Their tests need the Android SDK, and each build variant has its
own test task and report folder.

## What counts

- Every module with unit tests must write a report. For Maven these are classes named `Test*`,
  `*Test`, `*Tests` or `*TestCase` below `src/test`, for Gradle all sources below `src/test`.
- A Kotlin file may hold a class of another name. So with Maven every module with a Kotlin file below
  `src/test` must write a report, from unit tests or from integration tests.
- Integration tests count when they run. Maven's Failsafe plugin runs them as part of `verify`.
  Gradle runs a further test suite only if your build adds it to `check`.
- A failed test is red, even if the build is set to ignore test failures.
- A test that fails first and passes when Surefire repeats it counts as passed. The result names it.

If a module has test sources but runs no tests on purpose, or only helpers for other modules, take it
out in `temrax.config.json`: add an entry that starts with `!` and names its folder, such as
`"!e2e"`, to each `modules` list whose report is missing.

## Environment

The tests receive `JAVA_HOME`. Maven also receives `MAVEN_USER_HOME` and `MVNW_REPOURL`, Gradle
receives `GRADLE_USER_HOME`. Put memory settings into `.mvn/jvm.config` or `gradle.properties`.

Credentials from the environment do not reach the tests. If your Maven settings read a password from
there, download the libraries before Temrax runs.

## Limits

- **A Gradle test that ends its own process can hide other tests.** If a test calls
  `System.exit(0)`, Gradle reports success although the remaining tests never ran, and its report
  does not show it. Temrax cannot see it either. Maven reports this case as a failure.
- If a build moves the report folder or turns the XML reports off, the run is blocked. Change the
  report pattern in `temrax.config.json` or restore the default.
- On Linux and macOS the wrapper script must be executable. If it was committed on Windows, run
  `git update-index --chmod=+x gradlew` or the same for `mvnw`.
- On Windows Temrax finds `mvnw.cmd` and `gradlew.bat` only in small letters. If Git holds another
  spelling, such as `mvnw.CMD`, verification stops with `tool_missing`. Rename the file with
  `git mv`.
- Kotlin leaves the empty folder `.kotlin/sessions` beside your Gradle build. `git status` does not
  show it, and Temrax then reports `dirty_tree`. The command from `temrax init` avoids it. If you
  name your own Gradle command or run Gradle yourself in the same checkout, add `.kotlin/` to
  `.gitignore`.
