# C and C++

**You need:** Node.js 24.12+ (or 26.x) with npm, Git 2.38+ (2.41 on Windows), GitHub CLI (`gh auth login`), a local clone of your GitHub repository, and CMake 3.21 or newer with your C/C++ compiler and build tool on `PATH`.
Temrax runs your CTest suite before a pull request merges (all commands by default, or narrowed with declared `paths`), with no local install required (`npx` runs it directly; use `npx.cmd` if PowerShell blocks `npx`).

1. **Set up once on your default branch:** run `npx temrax init` at the repository root. It writes `temrax.config.json` and coding-agent instructions (`AGENTS.md`, `CLAUDE.md`, `.claude/`, `.agents/`, plus `GEMINI.md` if Gemini CLI is present) — or stops, explains why, and prints `--test-command` and `--test-reports` options or a starting command when setup cannot pick one automatically (if you ran `npx temrax`, prefix any printed `temrax ...` command with `npx`). Review, commit, and land those setup files on your default branch (via a normal pull request if it is protected).
2. **Deliver each pull request from its branch:** push your changes on a feature branch, open one ready (non-draft) pull request to your default branch, and from a clean checkout of that branch run `npx temrax deliver` (or ask your coding agent; Temrax detects the pull request automatically with no flags).

Delivery runs your configured tests on the pull request commit and merges it (`merged`), adds it to your GitHub merge queue (`enqueued`), or stops as `verified` on a protected branch without a queue (printing a merge command for the checked pull request head when a merge method is enabled, or stopping for you to merge on GitHub) — never merging if a test fails or no test passes.
When setup or delivery stops, see [When setup or delivery stops](../delivery/when-it-stops.md).

## Check this first

- A test registered with one `add_test` is one case. **Temrax cannot see whether that program ran any
  test at all.** Use `gtest_discover_tests` or `catch_discover_tests`, so that every test counts.
- A `Release` build removes `assert`. **Tests that rely on it then pass without checking anything.**
  Without a preset, Temrax sets no build type and `assert` works.

## Setup

Temrax builds and tests C and C++ projects that use CMake 3.21 or newer and register their tests
with CTest, reading the JUnit XML report CTest writes. GoogleTest, Catch2 and plain test programs
work the same way. Ubuntu 20.04, Debian 11 and Amazon Linux 2 ship older CMake versions. Meson,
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

- **One test preset in `CMakePresets.json`:** the command uses it with its generator, configuration,
  variables, `buildPresets` / `testPresets.execution` job limits (`jobs`), and test filter. The test
  preset must have the same name as its configure preset, or CTest does not find it. Without any
  test preset the command builds the project without presets. If each configure preset names a
  toolchain file, that build would miss it, so `temrax init` stops. Then add a test preset:

  ```json
  "testPresets": [{ "name": "ci", "configurePreset": "ci" }]
  ```

- **Several test presets:** `temrax init` stops and prints one complete command line for each. Run the
  one that counts. The lines build with Ninja. To use another generator, change its name in
  `temrax.config.json`.
- **An option such as `SHOP_BUILD_TESTS` that is off by default:** the command switches it on when no
  test is registered without it (including a parent switch enabled through `cmake_dependent_option`,
  such as `CATCH_DEVELOPMENT_BUILD` for `CATCH_BUILD_TESTING`). An option that skips tests, such as
  `JSON_FastTests`, stays off. When tests already run (for example `FMT_TEST` is on) and another
  option is off (such as `FMT_CUDA_TEST`), setup configures the project and lists the off option
  under `notRun` in `temrax init`'s JSON output (the list of tests setup left out). Options for
  GPU, fuzzing, or benchmarks (`CUDA`, `HIP`, `SYCL`, `GPU`, `FUZZ`, `BENCH`) count as additions,
  never as the main test switch. With several main switches, or when no test runs without an unclear
  off option, `temrax init` stops, names them and prints the lines to choose from.
- **Conan without a preset:** `temrax init` prints a line that uses the toolchain file when
  `conanfile.txt` is present or `conanfile.py` declares Conan dependencies. A `conanfile.py` that
  only packages the project itself without declaring dependencies does not block plain CMake setup.
  Run `conan install` before Temrax when Conan dependencies are required.

It never leaves out tests without a word. It stops and names the place if it finds:

- test code, but no test that is registered with CTest
- tests that Bazel or gyp builds
- CMake projects of their own, in folders that no other `CMakeLists.txt` adds, with more tests than the
  project at the root. The printed line gives each project its own command. With fewer tests they stop
  nothing, and `temrax init` names them under `notRun`.
- tests in a Meson project

A library of headers can have its only `CMakeLists.txt` in `test` or `tests`. Setup finds it there.

Copies of other projects in `third_party`, `3rdparty`, `external`, `extern`, `vendor`, `deps` or
`subprojects` do not count as your tests.

If you change the test preset later, change the filter in `temrax.config.json` too.

### Other builds

The `#!/bin/sh` wrapper examples below use POSIX shell syntax (Linux and macOS); on Windows, commit
a `.cmd` wrapper script and use double quotes in `cmd.exe`.

For Meson commit a script such as `test.sh` that gets a new folder for each run:

```sh
#!/bin/sh
meson setup "$1" && meson test -C "$1"
```

```sh
npx temrax init --test-command './test.sh {reports}/build' --test-reports '{reports}/build/meson-logs/testlog.junit.xml'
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
npx temrax init --test-command './test.sh {reports}' --test-reports '{reports}/**/*.xml'
```

## What counts

- A project that does not configure or compile is red.
- A failed test, a crash and a test that exceeds its time limit are red.
- Disabled and skipped tests count as skipped. A run without a single passed test is blocked, even
  though CTest reports success.
- Only tests registered with CTest run. If some are registered, Temrax does not notice a test program
  that is not.
- Catch2 3.4 reports a test that calls `SKIP()` as failed, and the run is red.

## Speed

Every run builds from the start.

- `.cmake/temrax-ctest.cmake` passes an explicit job count to `cmake --build --parallel <N>`
  (the host's logical core count unless overridden by `CMAKE_BUILD_PARALLEL_LEVEL` or `jobs` in
  `CMakePresets.json` `buildPresets` / `testPresets.execution`), avoiding unbounded `make -j`
  builds across Makefiles, Ninja, Visual Studio and Xcode.
- To keep compiler output between runs, install ccache and set `CMAKE_C_COMPILER_LAUNCHER=ccache` and
  `CMAKE_CXX_COMPILER_LAUNCHER=ccache`. For builds with debug information also set
  `hash_dir = false` in the ccache configuration.
- To run tests side by side, set `CTEST_PARALLEL_LEVEL`.
- `FetchContent` downloads its sources in every run. With CPM, set `CPM_SOURCE_CACHE`.

## Environment

The build and the tests receive the variables above except `MAKEFLAGS`, and `CC`, `CXX`,
`CMAKE_BUILD_PARALLEL_LEVEL`, `CMAKE_PREFIX_PATH`, `CMAKE_TOOLCHAIN_FILE`, `CCACHE_DIR`,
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
