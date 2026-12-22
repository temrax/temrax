# C and C++

Temrax builds and tests C and C++ projects that use CMake and register their tests with CTest. It
runs the whole suite on every change and reads the JUnit report CTest writes. GoogleTest, Catch2
and plain test programs work the same way.

You need CMake 3.21 or newer. Ubuntu 20.04, Debian 11 and Amazon Linux 2 ship older versions.
Meson, Bazel and plain Makefiles have no setup yet. For those, name one command that builds and
tests, and its reports.

## Setup

Run `temrax init` in the project folder. It writes this command into `temrax.config.json`:

```sh
ctest --build-and-test . {reports}/build --build-generator "Unix Makefiles" \
  --test-command ctest --output-on-failure --output-junit {reports}/ctest.xml
```

One command configures, builds and tests. Keep `{reports}/build`: it is a new folder for each run,
outside your checkout, and Temrax deletes it afterwards. If a build fails in a folder you use again,
the old programs are still there, and CTest runs them and reports success.

`temrax init` also reads the project:

- **One test preset in `CMakePresets.json`**, or one configure preset and no test preset: the
  command uses it with its generator, configuration and test filter.
- **Several presets:** `temrax init` stops and prints one complete command line for each. Run the
  one that counts. The lines build with Ninja. To use another generator, change its name in
  `temrax.config.json`.
- **An option such as `SHOP_BUILD_TESTS` that is off by default:** the command switches it on. With
  several such options, `temrax init` stops and names them.
- **Conan without a preset:** `temrax init` prints a line that uses the toolchain file. Run
  `conan install` before Temrax.

If you change the test preset later, change the filter in `temrax.config.json` too.

## What counts

- A project that does not configure or compile is red.
- A failed test, a crash and a test that exceeds its time limit are red.
- Disabled and skipped tests count as skipped. A run without a single passed test is blocked, even
  though CTest reports success.
- A test registered with one `add_test` is one case. **Temrax cannot see whether that program ran any
  test at all.** Use `gtest_discover_tests` or `catch_discover_tests`, so that every test counts.

## Speed

Every run builds from the start.

- GNU Make builds one file after the other. Set `GNUMAKEFLAGS=-j8`, or install Ninja and change the
  generator to `Ninja`. CTest ignores `MAKEFLAGS`.
- To keep compiler output between runs, install ccache and set `CMAKE_C_COMPILER_LAUNCHER=ccache` and
  `CMAKE_CXX_COMPILER_LAUNCHER=ccache`. For builds with debug information also set
  `hash_dir = false` in the ccache configuration.
- To run tests side by side, set `CTEST_PARALLEL_LEVEL`.
- `FetchContent` downloads its sources in every run. With CPM, set `CPM_SOURCE_CACHE`.

## Environment

The build and the tests receive the variables above except `MAKEFLAGS`, and `CC`, `CXX`,
`CMAKE_PREFIX_PATH`, `CMAKE_TOOLCHAIN_FILE`, `CCACHE_DIR`, `VCPKG_ROOT`, `INCLUDE` and `LIB`. If your
presets read others, add their names under `environment` in `temrax.config.json`.

## Limits

- A `Release` build removes `assert`. Tests that rely on it then pass without checking anything.
  Without a preset, Temrax sets no build type and `assert` works.
- Variables in a test preset would be lost, so `temrax init` refuses it. Move them to the configure
  preset. The tests get them from there.
- Catch2 3.4 reports a test that calls `SKIP()` as failed, and the run is red.
- Windows is not tested yet. `Unix Makefiles` does not work there. Use a preset with Ninja or Visual Studio. With Ninja,
  start Temrax from the developer prompt of Visual Studio.
