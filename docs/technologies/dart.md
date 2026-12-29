# Dart and Flutter

**You need:** [Temrax prerequisites](../delivery/needs.md#what-it-needs) (Node.js 24.12+ or 26.x, Git 2.38+ / 2.41 on Windows, signed-in `gh` on GitHub) plus the Dart or Flutter SDK on `PATH` outside the checkout with `junitreport` installed (Temrax resolves `dart` on `PATH` outside the checkout, and `tool/test_junit.dart` invokes `dart` or `flutter`).

Run `npx temrax init` on your default branch, commit and land the setup files, then deliver pull requests from their branch with `npx temrax deliver` (use `npx.cmd` if PowerShell blocks `npx`; see [When setup or delivery stops](../delivery/when-it-stops.md)).

## Setup with `junitreport`

`dart test` and `flutter test` write structured test results as JSON lines
(`--file-reporter json:<file>` / `--machine`), not JUnit XML. Because Temrax does not include a
built-in Dart JSON-lines reader yet, `npx temrax init` lists each tested Dart or Flutter package
under `notRun` in its JSON output (tests setup left out) with the `junitreport` command line to copy. Standalone Dart
or Flutter repositories stop with that reason; mixed repositories still configure their other
technologies and keep the Dart or Flutter packages visible in `notRun`.

1. Install `junitreport` globally:

   ```sh
   dart pub global activate junitreport
   ```

2. Add and commit a small tracked runner script (for example `tool/test_junit.dart`) that runs
   `dart test` (or `flutter test`) with `--file-reporter json:` and converts the JSON lines to JUnit
   XML with `junitreport:tojunit` without shell pipes. Commit the script before running `temrax init`
   because setup reads committed files only:

   ```dart
   import 'dart:io';

   Future<void> main(List<String> args) async {
     final output = args.single;
     final raw = '$output.jsonl';
     final testRun = await Process.run(
       'dart', // use 'flutter' for Flutter packages
       ['test', '--file-reporter', 'json:$raw'],
     );
     if (File(raw).existsSync()) {
       await Process.run('dart', [
         'pub',
         'global',
         'run',
         'junitreport:tojunit',
         '--input',
         raw,
         '--output',
         output,
       ]);
     }
     exit(testRun.exitCode);
   }
   ```

3. Commit `tool/test_junit.dart`. If you run `dart test --coverage=coverage`, add `/coverage/` to
   the package's `.gitignore` for the generated results and commit the rule.

4. Configure Temrax with the runner script and JUnit XML report (`{reports}` is a fresh temporary
   folder Temrax creates outside your checkout for each run):

   - **Pure Dart package:**

     ```sh
     temrax init --test-command "dart run tool/test_junit.dart {reports}/junit.xml" --test-reports "{reports}/junit.xml" --test-environment PUB_CACHE --test-environment DART_SDK
     ```

   - **Flutter package or app:**

     ```sh
     temrax init --test-command "dart run tool/test_junit.dart {reports}/junit.xml" --test-reports "{reports}/junit.xml" --test-environment PUB_CACHE --test-environment FLUTTER_ROOT --test-environment DART_SDK
     ```

   For Pub workspaces (`workspace:` in `pubspec.yaml`) or Melos monorepos, repeat `--test-folder`,
   `--test-command`, and `--test-reports` for each member package because neither `dart test` nor
   `flutter test` recurses into workspace members automatically.

## Flutter plugins with Android tests

In a generated plugin, Gradle started in `android/` alone may fail to resolve
`com.android.library`. The host app under `example/android/` supplies the Android build.
Check the native test task there. If both test suites are required, name both commands and their
report paths together during setup. The Flutter command above covers unit and widget tests only.
It does not run the native Android tests. If setup already wrote a configuration, edit
`evidence.stack` on the default branch to preserve any other commands.

For example, these commands cover a plugin named `flutter_plugin` with the standard example
app. Use the name from `pubspec.yaml` for the Gradle module and its output folder. Follow the
runner setup above using `flutter` in the Dart script. Use a compatible Gradle on PATH, a JDK
and an Android SDK with the required platforms installed. In each checkout run `flutter pub get`
and check that `example/android/local.properties` points `flutter.sdk` to your Flutter SDK.

```sh
gradle -p example/android :flutter_plugin:testDebugUnitTest
temrax init --test-command "dart run tool/test_junit.dart {reports}/junit.xml" --test-reports "{reports}/junit.xml" --test-environment PUB_CACHE --test-environment DART_SDK --test-environment FLUTTER_ROOT --test-command "gradle --no-daemon --console=plain --continue --no-build-cache -Pkotlin.compiler.execution.strategy=in-process -Pkotlin.project.persistent.dir={reports} -p example/android :flutter_plugin:testDebugUnitTest" --test-reports "example/build/flutter_plugin/test-results/testDebugUnitTest/TEST-*.xml" --test-environment JAVA_HOME --test-environment ANDROID_HOME --test-environment ANDROID_SDK_ROOT --test-environment GRADLE_USER_HOME
```

Check the JUnit XML file under `example/build/flutter_plugin/test-results/testDebugUnitTest/`.
Keep local SDK paths and build products out of Git.

## What counts

- Every generated `{reports}/junit.xml` file is verified by Temrax's `junit-xml` reader.
- A failed test or load/compile error is red. Zero executed tests or a missing report is blocked,
  never green.
- Dart or Flutter packages (`pubspec.yaml`) without `*_test.dart` files under `test/` or
  `integration_test/` return no command so they do not block mixed repositories. Packages under
  `example/`, `examples/`, `fixture/`, `fixtures/`, `testdata/`, `doc/`, and `docs/` are skipped
  during discovery.

To reach **Verified**, assert the result first and report the measured value (never a literal) as
the test's last line via `TEMRAX_PROOF`:
`if (Platform.environment['TEMRAX_PROOF'] case final p?) File(p).writeAsStringSync('balance-after=$x\n', mode: FileMode.append);`
— see [Criteria and Verified](../delivery/criteria.md#reporting-values-from-tests).

## Device integration tests and environment

- Flutter tests under `integration_test/` require a connected device or emulator and do not run
  under headless unit/widget test commands. `temrax init` notes `integration_test/` in the `notRun`
  entry when present.
- Pass `PUB_CACHE`, `DART_SDK`, and (for Flutter) `FLUTTER_ROOT` through `--test-environment` (and
  `CHROME_EXECUTABLE` if running browser tests).
- Ignore `.dart_tool/` and `build/` in `.gitignore` so temporary build artifacts do not trigger
  `dirty_tree` (uncommitted or unignored files in the checkout).
