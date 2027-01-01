# C and C++

**You need:** [Temrax prerequisites](../delivery/needs.md#what-it-needs) (Node.js 24.12+ or 26.x, Git 2.38+ / 2.41 on Windows, signed-in `gh` on GitHub) plus CMake 3.21 or newer with your C/C++ compiler and build tool on `PATH` outside the checkout (`.cmake/temrax-ctest.cmake` looks for `ctest` beside `cmake` first and falls back to `PATH`).

Run `npx temrax init` on your default branch, commit and land the setup files, then deliver pull requests from their branch with `npx temrax deliver` (use `npx.cmd` if PowerShell blocks `npx`; see [When setup or delivery stops](../delivery/when-it-stops.md)).

## Check this first

- A test registered with one `add_test` is one case. **Temrax cannot see whether that program ran any
  test at all.** Use `gtest_discover_tests` or `catch_discover_tests`, so that every test counts.
- A `Release` build removes `assert`. **Tests that rely on it then pass without checking anything.**
  Without a preset, Temrax sets no build type and `assert` works.

## Setup

Temrax builds and tests C and C++ projects that use CMake 3.21 or newer and register their tests
with CTest, reading the JUnit XML report CTest writes. By default it runs the configured suite.
A CTest filter can leave out tests. Projects can narrow commands with declared paths.
GoogleTest, Catch2 and plain test programs work the same way. Ubuntu 20.04, Debian 11 and
Amazon Linux 2 ship older CMake versions. Meson,
Bazel, gyp and plain Makefiles have no automatic preset yet; [Other builds](#other-builds) shows how
to configure them.

In a CMake project, `npx temrax init` writes `.cmake/temrax-ctest.cmake` and this command into
`temrax.config.json` (`{reports}` is a fresh temporary folder Temrax creates outside your checkout
for each run):

```sh
cmake -P .cmake/temrax-ctest.cmake -- --build {reports}/build --generator "Unix Makefiles" \
  --test --output-on-failure --output-junit {reports}/ctest.xml
```

One command configures into `{reports}/build`, builds in parallel with `cmake --build --parallel`,
and runs CTest. Keep `{reports}/build`: Temrax deletes it after the run so a failed build cannot
leave stale binaries behind for CTest to run. If an older `temrax.config.json` still uses
`ctest --build-and-test`, delete `temrax.config.json` and run `npx temrax init` again to switch to
the parallel build command.

`temrax init` also reads the project:

- **One test preset in `CMakePresets.json`:** the command passes `--configure --preset=<name>`
  (omitting `--generator` when the configure preset specifies its own generator), adds `--config`
  (defaulting to `Debug` for multi-config generators such as Visual Studio, Xcode, or Ninja
  Multi-Config when no configuration is named), passes `--build-jobs` from a same-named
  `buildPreset` or a unique `jobs` limit across visible `buildPresets` targeting that configure
  preset, passes `--test-jobs` from `testPresets.execution.jobs`, and forwards
  `filter.include`/`filter.exclude` name and label filters (`-R`, `-L`, `-E`, `-LE`, naming those
  forwarded filters under `notRun`). Temrax requires the test preset to have the same name as its
  configure preset. Without any test preset the command builds the project without presets. If each
  configure preset names a toolchain file, that build would miss it, so `temrax init` stops. Then
  add a test preset:

  ```json
  "testPresets": [{ "name": "ci", "configurePreset": "ci" }]
  ```

- **Several test presets:** `temrax init` stops and prints one complete command line for each. Run the
  one that counts. The lines build with Ninja. To use another generator, change its name in
  `temrax.config.json`.
- **Swift CMake projects and mixed builds:** A CMake project that declares `Swift` chooses Ninja
  when no generator is specified. In a mixed repository that also has another test suite (such as
  Swift Package Manager), `include(CTest)` alone without registered tests (and without
  `TEST_INCLUDE_FILE(S)` or computed test hooks) leaves the other suite with a one-sentence note
  instead of blocking on zero CTest cases; a CMake-only project keeps its refusal unchanged.
- **An option such as `SHOP_BUILD_TESTS` that is off by default:** the command switches it on when no
  test is registered without it (including a parent switch enabled through `cmake_dependent_option`,
  such as `CATCH_DEVELOPMENT_BUILD` for `CATCH_BUILD_TESTING`). An option that skips tests, such as
  `JSON_FastTests`, stays off. When tests already run (for example `FMT_TEST` is on) and another
  option is off (such as `FMT_CUDA_TEST`), setup configures the project and lists the off option
  under `notRun` in `temrax init`'s JSON output (the list of tests setup left out). Options for
  GPU, fuzzing, or benchmarks (`CUDA`, `HIP`, `SYCL`, `GPU`, `FUZZ`, `BENCH`) count as additions,
  never as the main test switch. With several main switches, or when no test runs without an unclear
  off option, `temrax init` stops, names them and asks for one command that runs all suites and checks.
- **vcpkg on Windows (`vcpkg.json`):** `temrax init` prints a note for Windows: if vcpkg cannot
  find Visual Studio during verification, open a Developer Command Prompt beside `vcpkg.json`, run
  `vcpkg install` there in each worktree and after changing dependencies, and set
  `VCPKG_MANIFEST_INSTALL` to `"OFF"` and `VCPKG_INSTALLED_DIR` to `"${sourceDir}/vcpkg_installed"`
  in the configure preset under `cacheVariables`.
- **Conan without a preset:** `temrax init` prints `conan install . -s build_type=Release --build=missing`
  and a CMake setup line that uses the Conan toolchain file (including any deciding `-D<OPT>=ON`
  test switch) when `conanfile.txt` is present or `conanfile.py` declares Conan dependencies. A
  `conanfile.py` that only packages the project itself without declaring dependencies does not
  block plain CMake setup. Run `conan install` before Temrax when Conan dependencies are required.

Setup also checks for tests outside the configured CMake build. It stops and names the place if it
finds:

- test code, but no test that is registered with CTest
- tests that Bazel or gyp builds
- CMake projects of their own, in folders that no other `CMakeLists.txt` adds, with more tests than the
  project at the root. The printed line gives each project its own command. With fewer tests they stop
  nothing, and `temrax init` names them under `notRun`.
- tests in a Meson project
- unconditional required external path variables in CMake (printed with a `--test-command` line to configure)

A library of headers can have its only `CMakeLists.txt` in `test` or `tests`. Setup finds it there.

Copies of other projects in `third_party`, `third-party`, `3rdparty`, `external`, `extern`,
`vendor`, `deps`, `subprojects` or `node_modules` do not count as your tests.

If you change the test preset later, change the filter in `temrax.config.json` too.

### Other builds

The `#!/bin/sh` wrapper examples below use POSIX shell syntax (Linux and macOS); on native Windows,
commit a `.cmd` wrapper script (for Meson: `meson setup "%~1" && meson test -C "%~1"`) and replace
`./test.sh` with `./test.cmd`.

For Meson commit an executable script such as `test.sh` that gets a new folder for each run (when a
local Meson build folder already exists in the checkout, `temrax init` adds its line to the root
`.gitignore`; otherwise add and commit the rule yourself, since Meson hides the folder from Git
with its own `.gitignore`, which Temrax does not count):

```sh
#!/bin/sh
meson setup "$1" && meson test -C "$1"
```

```sh
npx temrax init --test-command "./test.sh {reports}/build" --test-reports "{reports}/build/meson-logs/testlog.junit.xml"
```

Bazel keeps its reports behind the link `bazel-testlogs`, outside the checkout, so the script copies them:

```sh
#!/bin/sh
bazel test //...
code=$?
(cd bazel-testlogs && find . -name test.xml | tar -cf - -T - | tar -xf - -C "$1")
bazel shutdown
exit $code
```

```sh
npx temrax init --test-command "./test.sh {reports}" --test-reports "{reports}/**/*.xml"
```

## What counts

- A project that does not configure or compile is red.
- A failed test, a crash and a test that exceeds its time limit are red.
- Disabled and skipped tests count as skipped. A run without a single passed test is blocked, even
  though CTest reports success.
- Only tests registered with CTest run. If some are registered, Temrax does not notice a test program
  that is not, nor tests hidden behind dynamic CMake logic or `DISABLED TRUE` test properties (see
  [Gaps](../delivery/gaps.md)).
- Catch2 3.4 reports a test that calls `SKIP()` as failed, and the run is red.

## Speed

Every run builds from the start.

- `.cmake/temrax-ctest.cmake` passes an explicit job count to `cmake --build --parallel <N>`
  (the host's logical core count unless overridden by `CMAKE_BUILD_PARALLEL_LEVEL` or a
  same-named or unique matching `buildPresets` job limit; `testPresets.execution.jobs` passes
  `--parallel` to CTest), avoiding unbounded `make -j` builds across Makefiles, Ninja, Visual
  Studio and Xcode.
- To keep compiler output between runs, install ccache and set `CMAKE_C_COMPILER_LAUNCHER=ccache` and
  `CMAKE_CXX_COMPILER_LAUNCHER=ccache`. For builds with debug information also set
  `hash_dir = false` in the ccache configuration.
- To run tests side by side, set `CTEST_PARALLEL_LEVEL`.
- `FetchContent` downloads its sources in every run. With CPM, set `CPM_SOURCE_CACHE`.

## Environment

The build and the tests receive `CC`, `CXX`, `CMAKE_BUILD_PARALLEL_LEVEL`, `CMAKE_PREFIX_PATH`,
`CMAKE_TOOLCHAIN_FILE`, `CMAKE_C_COMPILER_LAUNCHER`, `CMAKE_CXX_COMPILER_LAUNCHER`,
`CTEST_PARALLEL_LEVEL`, `CPM_SOURCE_CACHE`, `CCACHE_DIR`, `GNUMAKEFLAGS` (CTest strips `MAKEFLAGS`),
`VCPKG_ROOT`, `INCLUDE` and `LIB`. If your presets read others, add their names under `environment`
in `temrax.config.json`.

## Windows

Use a test preset with a Visual Studio generator. Without a preset the command needs GNU Make and GCC.

The Microsoft compiler starts `vctip.exe`, which sends usage data and keeps running after the build.
Temrax waits for it until the runtime limit. To keep the compiler from starting it, run this in the
developer prompt of Visual Studio:

```sh
vctip.exe -unstable:mark
```

This is a setting of your Windows account for this compiler version. Repeat it after an update of
Visual Studio.

With Ninja, start Temrax from the developer prompt too. Debug builds also start `mspdbsrv.exe`, which
stays as well. Set `CMAKE_MSVC_DEBUG_INFORMATION_FORMAT` to `Embedded` in the preset to avoid it.

To reach **Verified**, assert each result first and report the measured value (never the expected
text itself) at the end of the test via `TEMRAX_PROOF`. In C++, use the stream insertion operator.

`if (const char* p = std::getenv("TEMRAX_PROOF")) { std::ofstream(p, std::ios::app) << "balance-after=" << x << '\n'; }`.

In C, use `%s` when `x` is a null-terminated string, as shown here. For an `int`, use `%d` instead.

`const char *p = getenv("TEMRAX_PROOF"); if (p) { FILE *f = fopen(p, "ab"); if (f) { fprintf(f, "balance-after=%s\n", x); fclose(f); } }`.
See [Criteria and Verified](../delivery/criteria.md) for how **Verified** works and all
[reporting rules](../delivery/criteria.md#reporting-values-from-tests).
