# Java and Kotlin

**You need:** [Temrax prerequisites](../delivery/needs.md#what-it-needs) (Node.js 24.12+ or 26.x, Git 2.38+ / 2.41 on Windows, signed-in `gh` on GitHub) plus a JDK matching what your build requires and Maven or Gradle on `PATH` outside the checkout (or tracked `./mvnw` / `./gradlew`; Android projects also need the Android SDK). Temrax passes `JAVA_HOME` and uses `mvn` or `gradle` from `PATH` without installing or switching JDK versions.

Run `npx temrax init` on your default branch, commit and land the setup files, then deliver pull requests from their branch with `npx temrax deliver` (use `npx.cmd` if PowerShell blocks `npx`; see [When setup or delivery stops](../delivery/when-it-stops.md)).

## Setup

By default, Temrax runs the configured suite using the Maven or Gradle test tasks in
`temrax.config.json`. Build filters can leave out tests. Projects can narrow commands with
declared paths. Temrax reads the JUnit XML reports both tools write by themselves. JUnit 4,
JUnit 5 and TestNG work the same way, with nothing extra to install.
(Temrax ignores repo-local binaries on `PATH` other than tracked
`mvnw`/`gradlew` wrappers, so an installed `mvn` or `gradle` must live outside the checkout.)

`npx temrax init` recognizes `pom.xml`, `settings.gradle(.kts)` and `build.gradle(.kts)` and writes
the test command into `temrax.config.json`:

- Maven:
  `mvn --batch-mode --no-transfer-progress --fail-at-end -Dkotlin.compiler.daemon=false -Dmaven.build.cache.enabled=false clean verify`
  (setup may also add `-Dgpg.skip=true` when it detects an active `maven-gpg-plugin` `sign` goal
  through `verify`)
- Gradle:
  `gradle --no-daemon --console=plain --continue --no-build-cache -Pkotlin.compiler.execution.strategy=in-process -Pkotlin.project.persistent.dir={reports} check`
- Android (default `debug`/`release` build types, no product flavors): `gradle ... testDebugUnitTest`
  (plus `:<module>:test` for any pure-JVM sibling module in the same build)
- Kotlin Multiplatform: `gradle ... jvmTest` for `jvm()` targets, `testAndroidHostTest` for
  `com.android.kotlin.multiplatform.library` with `withHostTest`, and `testDebugUnitTest` for
  legacy `androidTarget()` + `com.android.library`

A tracked `mvnw` or `gradlew` is used instead of the installed program. On Windows, `temrax init`
also warns when tracked `mvnw` or `gradlew` wrappers lack the executable bit (`100644`) for Linux
or macOS colleagues and prints `git update-index --chmod=+x`. The generated flags keep the Kotlin
compiler inside the build, put Kotlin's project folder in `{reports}` outside the checkout, and
disable Maven's build cache extension; setup also adds missing `.kotlin/` (Gradle Kotlin) and
`.quarkus/` (Quarkus) lines to `.gitignore`. Keep those generated
arguments if you edit `temrax.config.json`: a process that outlives the build blocks the run, and
a cached result is no test run.

If you run the command yourself in PowerShell, put quotes around every argument with a `-D` or
`-P` and an equals sign, such as `"-Dmaven.build.cache.enabled=false"`. PowerShell otherwise splits it
at the first dot.

Projects that need a choice:

- With build files for Maven and for Gradle, `temrax init` stops and prints one complete command
  line for each. Run the one for the build that counts. When configured with a generic
  `--test-reports` glob instead of per-module `modules` patterns, Temrax reads every report it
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
- A test that fails first and passes when Surefire repeats it counts as passed. The JSON output of
  delivery names it under `flaky`.

To reach **Verified**, assert each result first and report the measured value (never the expected
text itself) at the end of the test:

- **JUnit 5 with Gradle 9.4+** (`TestReporter reporter`):
  `reporter.publishEntry("balance-after", "" + x);`
- **Maven, older Gradle, JUnit 4, TestNG (Java 8+):**
  `String p = System.getenv("TEMRAX_PROOF"); if (p != null) Files.write(Paths.get(p), ("balance-after=" + x + "\n").getBytes(StandardCharsets.UTF_8), StandardOpenOption.CREATE, StandardOpenOption.APPEND);`
- **Kotlin:**
  `System.getenv("TEMRAX_PROOF")?.let { java.io.File(it).appendText("balance-after=$x\n") }`

See [Criteria and Verified](../delivery/criteria.md) for how **Verified** works and all
[reporting rules](../delivery/criteria.md#reporting-values-from-tests).

If a module has test sources but runs no tests on purpose, or only helpers for other modules, take it
out in `temrax.config.json`: add an entry that starts with `!` and names its folder, such as
`"!e2e"`, to each `modules` list inside `evidence.stack.commands[].reports`:

```json
{
  "evidence": {
    "stack": {
      "commands": [
        {
          "reports": [
            {
              "files": "{module}/target/surefire-reports/TEST-*.xml",
              "modules": ["{module}/src/test/java/**/*Test.java", "!e2e"]
            }
          ]
        }
      ]
    }
  }
}
```

## Tests your build leaves out

Temrax runs what `mvn verify` or `gradle check` runs. `temrax init` lists tests it finds that this
does not start, with the folder, the build file and the reason, under `notRun` in its JSON output
(tests setup left out):

- Maven: a module, or the parent it names, sets `skipTests`, `skipITs`, `maven.test.skip` or
  `maven.test.skip.exec` to `true`, switches Surefire or Failsafe off (also through a property of
  your own such as `skipE2E`), restricts tests via Surefire `<includes>`/`<excludes>`/`<includesFile>`/`<excludesFile>`/`<suiteXmlFiles>`,
  sets non-empty `<groups>` or `<excludedGroups>` in Surefire or Failsafe `<configuration>` outside `<profiles>`,
  or has `IT*`/`*IT`/`*ITCase` integration tests without `maven-failsafe-plugin` bound, omits a module from root
  `<modules>` (or places it in a non-default profile, keeping its Surefire reports optional;
  profiles with `<activeByDefault>true</activeByDefault>` stay required), sets `<testSourceDirectory>`
  to a property that cannot be resolved from the POM lineage, or uses Eclipse Tycho
  (`eclipse-test-plugin` or pomless Tycho with `MANIFEST.MF`). When Eclipse Tycho test bundles hold
  more test files than standard Maven modules, or no covered tests remain beside an unresolved
  `<testSourceDirectory>` property, `temrax init` refuses with a Maven command line.
- Gradle: a build added with `includeBuild` has tests (and is left out of the expected report
  modules so verification does not block on its missing reports; dynamic `includeBuild` expressions
  in mixed Android or Kotlin Multiplatform builds refuse with a command line to copy), a folder with
  `src/test/` is omitted from or only conditionally included in `settings.gradle(.kts)`, a `buildSrc/`
  folder has unit tests in an Android or Kotlin Multiplatform build, JUnit platform `excludeTags`
  in `useJUnitPlatform` filter tests out, a Cucumber task is not part of `check`, or a folder such as
  `src/integrationTest` is not. When `settings.gradle(.kts)` computes modules dynamically,
  `temrax init` keeps them required and prints a note naming them.
  For JUnit `includeTags`, direct `exclude`/`include`, and `filter { excludeTestsMatching / includeTestsMatching }`
  in `test` or `withType(Test)` blocks, setup names the tracked Gradle script that sets the filter.
  It does not list the affected modules or individual tests, nor deeper sub-blocks or other tasks.
- Android: instrumented device tests in `src/androidTest`, `src/androidInstrumentedTest`,
  `src/androidDeviceTest`, or `com.android.test` modules (`connectedAndroidTest` / `connectedCheck`)
  require a device or emulator and are not run by unit test tasks.
- Kotlin Multiplatform: platform-specific test folders such as `src/iosTest`, `src/jsTest`, or
  `src/nativeTest` are not run by `jvmTest` and are named under `notRun`.

To run them as well, let `verify` or `check` start them, or configure explicit commands with
`--test-command` and `--test-reports` (repeat both flags for multiple commands; see
[Project test commands](../design/test-commands.md)):

```sh
npx temrax init --test-command "mvn --batch-mode --no-transfer-progress verify" --test-reports "**/target/*-reports/TEST-*.xml" --test-environment JAVA_HOME --test-environment MAVEN_USER_HOME
```

If no other test is left, `temrax init` stops and says why.

Temrax reads the build files as text. It does not see a switch that a plugin, a profile or a
variable sets, nor every test-selection filter in the build tool's own configuration (see
[Gaps](../delivery/gaps.md)). Tests that need a running server are part of `check` like all others
and fail without it. Start the server locally before running delivery, or take the module out of
`check`.

## Environment

The tests receive `JAVA_HOME`. Maven also receives `MAVEN_USER_HOME` and `MVNW_REPOURL`, Gradle
receives `GRADLE_USER_HOME`, and Android projects also receive `ANDROID_HOME` and
`ANDROID_SDK_ROOT`. When Maven or Gradle (including Android and Kotlin Multiplatform builds)
declares Testcontainers or Quarkus (Dev Services), setup also adds `DOCKER_HOST` to `environment`.
Put memory settings into `.mvn/jvm.config` or `gradle.properties`.

Android local unit tests need the Android SDK installed and its licenses accepted (in Linux/macOS
CI: `yes | "$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" --licenses`; on Windows accept them
via Android Studio or `sdkmanager --licenses`), with `ANDROID_HOME` set or an untracked
`local.properties` naming `sdk.dir`. No emulator or device is required for local unit tests.

Credentials from the environment do not reach the tests. If your Maven settings read a password from
there, download the libraries before Temrax runs.

## Limits

- **A Gradle test that ends its own process can hide other tests.** If a test calls
  `System.exit(0)`, Gradle reports success although the remaining tests never ran, and its report
  does not show it. Temrax cannot see it either. Maven reports this case as a failure.
- If a build moves the report folder or turns the XML reports off, the run is blocked. When two
  Gradle test tasks in the same module would write into colliding XML report folders, `temrax init`
  splits them automatically by excluding the colliding task from the main `check` command
  (`-x <task>`) and adding a separate command for that task (or refuses with a command line if the
  build cannot be split safely). For checkout
  report patterns matching Gradle's `build/test-results/.../*.xml` layout, Temrax also cleans
  untracked `build/test-results/*/binary/` files before running and blocks if any module finishes
  with fewer XML task folders than test tasks that wrote `binary/` results (including when one test
  task overwrites another's XML folder). Custom Gradle build or binary directories outside
  `build/test-results/` are outside this check. Update the report pattern in `temrax.config.json`
  (see [Reports](../design/test-commands.md#reports)) or restore the default.
- On Linux and macOS the wrapper script must be executable. If it was committed on Windows, run
  `git update-index --chmod=+x gradlew` or the same for `mvnw`.
- On Windows Temrax finds `mvnw.cmd` and `gradlew.bat` only in small letters. If Git holds another
  spelling, such as `mvnw.CMD`, or tracks only the POSIX wrapper (`gradlew`/`mvnw`) without its
  Windows twin, `temrax init` prints a one-line note and verification on Windows stops with
  `tool_missing` (wrapper not found). Commit or rename the lowercase Windows twin with `git mv`.
- Kotlin writes `.kotlin/sessions` beside your Gradle build. An empty `.kotlin/sessions` directory
  no longer triggers `dirty_tree`, but any file written inside `.kotlin/` does. The command from
  `temrax init` redirects Kotlin's project folder outside the checkout and adds `.kotlin/` to
  `.gitignore`; if you name your own Gradle command, keep `.kotlin/` in `.gitignore`.
- When Maven configures `frontend-maven-plugin` or an included Gradle module configures frontend
  tasks alongside a detected JavaScript test command, `temrax init` prints a one-line note so you
  can pass skip flags (such as `-x :ui:test`) in `--test-command` if the build would otherwise run
  the same frontend tests twice.
