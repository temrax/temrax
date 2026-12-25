# Java and Kotlin

Temrax runs the tests of Java and Kotlin projects that build with Maven or Gradle. By default it
runs the whole suite on every change (projects can narrow commands with declared paths) and reads
the JUnit reports both tools write by themselves. JUnit 4, JUnit 5
and TestNG work the same way. You install nothing extra.

## Setup

Run `temrax init` in the project folder. It recognizes `pom.xml`, `settings.gradle(.kts)` and
`build.gradle(.kts)` and writes the test command into `temrax.config.json`:

- Maven: `mvn --batch-mode --no-transfer-progress --fail-at-end clean verify`
- Gradle: `gradle --no-daemon --console=plain --continue --no-build-cache check`
- Android (default `debug`/`release` build types, no product flavors): `gradle ... testDebugUnitTest`
  (plus `:<module>:test` for any pure-JVM sibling module in the same build)
- Kotlin Multiplatform: `gradle ... jvmTest` for `jvm()` targets, `testAndroidHostTest` for
  `com.android.kotlin.multiplatform.library` with `withHostTest`, and `testDebugUnitTest` for
  legacy `androidTarget()` + `com.android.library`

A tracked `mvnw` or `gradlew` is used instead of the installed program. Further arguments keep the
Kotlin compiler inside the build, put Kotlin's project folder below `build/` and turn off Maven's
build cache extension. Keep them: a process that outlives the build blocks the run, and a cached
result is no test run.

If you run the command yourself in PowerShell, put quotes around every argument with a `-D` or
`-P` and an equals sign, such as `"-Dmaven.build.cache.enabled=false"`. PowerShell otherwise splits it
at the first dot.

Projects that need a choice:

- With build files for Maven and for Gradle, `temrax init` stops and prints one complete command
  line for each. Run the one for the build that counts. Set up this way, Temrax reads every report it
  finds but does not notice a single module that writes none.
- Android projects with `productFlavors` (and default `debug`/`release` build types) whose unit
  tests live only in shared `src/test` (no variant-specific `src/test<Variant>` folders) run
  `gradle ... test`. That runs every variant, so each test class is reported once per variant; name
  one variant task with `--test-command` to run it once. Flavors on modules without unit tests are
  ignored. When custom `buildTypes` or variant-specific test folders exist, `temrax init` lists the
  variant choices (including `testReleaseUnitTest`) and prints a command line to copy.
- Kotlin Multiplatform projects whose targets are hidden behind a convention plugin or have no JVM
  or Android host target cannot be picked automatically. `temrax init` lists the choices (`jvmTest`,
  `allTests`, `testDebugUnitTest`, `testAndroidHostTest`) and prints a command line to copy.

## What counts

- Every module with unit tests must write a report. For Maven these are classes named `Test*`,
  `*Test`, `*Tests` or `*TestCase` below `src/test` (or a custom `<testSourceDirectory>` declared in
  or inherited by `pom.xml`, including properties defined in the POM lineage), for Gradle all sources below `src/test`.
- A Kotlin file may hold a class of another name. So with Maven every module with a Kotlin file below
  `src/test` must write a report, from unit tests or from integration tests.
- Integration tests count when they run. Maven's Failsafe plugin runs them as part of `verify`.
  Gradle runs a further test suite only if your build adds it to `check`.
- A failed test is red, even if the build is set to ignore test failures.
- A test that fails first and passes when Surefire repeats it counts as passed. The result names it.

If a module has test sources but runs no tests on purpose, or only helpers for other modules, take it
out in `temrax.config.json`: add an entry that starts with `!` and names its folder, such as
`"!e2e"`, to each `modules` list whose report is missing.

## Tests your build leaves out

Temrax runs what `mvn verify` or `gradle check` runs. `temrax init` names the tests it finds that
this does not start, with the folder, the build file and the reason, under `notRun`:

- Maven: a module, or the parent it names, sets `skipTests`, `skipITs`, `maven.test.skip` or
  `maven.test.skip.exec` to `true`, switches Surefire or Failsafe off (also through a property of
  your own such as `skipE2E`), omits a module from root `<modules>` (or places it in a non-default
  profile, keeping its Surefire reports optional; profiles with `<activeByDefault>true</activeByDefault>`
  stay required), sets `<testSourceDirectory>` to a property that cannot be resolved from the POM
  lineage, or uses Eclipse Tycho (`eclipse-test-plugin` or pomless Tycho with `MANIFEST.MF`). When
  Eclipse Tycho test bundles hold more test files than standard Maven modules, or no covered tests
  remain beside an unresolved `<testSourceDirectory>` property, `temrax init` refuses with a Maven
  command line.
- Gradle: a build added with `includeBuild` has tests (and is left out of the expected report
  modules so verification does not block on its missing reports; dynamic `includeBuild` expressions
  in mixed Android or Kotlin Multiplatform builds refuse with a command line to copy), a folder with
  `src/test/` is omitted from or only conditionally included in `settings.gradle(.kts)`, a Cucumber
  task is not part of `check`, or a folder such as `src/integrationTest` is not. When
  `settings.gradle(.kts)` computes modules dynamically, `temrax init` keeps them required and prints
  a note naming them.
- Android: instrumented device tests in `src/androidTest`, `src/androidInstrumentedTest`,
  `src/androidDeviceTest`, or `com.android.test` modules (`connectedAndroidTest` / `connectedCheck`)
  require a device or emulator and are not run by unit test tasks.
- Kotlin Multiplatform: platform-specific test folders such as `src/iosTest`, `src/jsTest`, or
  `src/nativeTest` are not run by `jvmTest` and are named under `notRun`.

To run them as well, let `verify` or `check` start them, or name a second command with
`--test-command`. If no other test is left, `temrax init` stops and says why.

Temrax reads the build files as text. It does not see a switch that a plugin, a profile or a
variable sets. Tests that need a running server are part of `check` like all others and fail without
it. Start the server first, or take the module out of `check`.

## Environment

The tests receive `JAVA_HOME`. Maven also receives `MAVEN_USER_HOME` and `MVNW_REPOURL`, Gradle
receives `GRADLE_USER_HOME`, and Android projects also receive `ANDROID_HOME` and
`ANDROID_SDK_ROOT`. Put memory settings into `.mvn/jvm.config` or `gradle.properties`.

Android local unit tests need the Android SDK installed and its licenses accepted (in headless CI:
`yes | "$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" --licenses`), with `ANDROID_HOME` set or
an untracked `local.properties` naming `sdk.dir`. No emulator or device is required for local unit
tests.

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
- When Maven configures `frontend-maven-plugin` or an included Gradle module configures frontend
  tasks alongside a detected JavaScript test command, `temrax init` prints a one-line note so you
  can pass skip flags (such as `-x :ui:test`) in `--test-command` if the build would otherwise run
  the same frontend tests twice.
