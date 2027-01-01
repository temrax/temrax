# Rust

**You need:** [Temrax prerequisites](../delivery/needs.md#what-it-needs) (Node.js 24.12+ or 26.x, Git 2.38+ / 2.41 on Windows, signed-in `gh`) plus stable Cargo and `cargo-nextest` on `PATH` with dependencies cached (for example `cargo fetch --locked`).

Run `npx temrax init` on your default branch, commit and land the setup files, then deliver pull requests from their branch with `npx temrax deliver` (use `npx.cmd` if PowerShell blocks `npx`; see [When setup or delivery stops](../delivery/when-it-stops.md)).

## Setup

Temrax runs Rust unit and integration tests with
[cargo-nextest](https://nexte.st/docs/installation/pre-built-binaries/) (one process per test) and
reads [nextest's JUnit report](https://nexte.st/docs/machine-readable/junit/).
**Doctests are excluded** and listed under `notRun` in `temrax init`'s JSON output (tests setup left
out) because they write no report; run `cargo test --workspace --doc` separately for documentation
examples. If a project passes with `cargo test` and fails here because tests share process-wide
state or temp names, add `"--test-threads", "1"` to the `args` of that package's command in
`temrax.config.json`.

For each Rust workspace it configures, `npx temrax init` creates a missing `.config/nextest.toml`
with these lines:

```toml
[profile.ci.junit]
path = "junit.xml"
```

Setup never changes a file you committed. It uses the report of an existing file
as it is: the one of the profile `ci`, or the one of `default`, which every
profile inherits. If the file has none, setup stops and names the two lines to add.

Commit the configuration and manifests. Ignore `target/` in Git. Setup reads
tracked files without starting Cargo or running build scripts. Before verification,
cache all dependencies, including private ones. With a tracked `Cargo.lock`,
run `cargo fetch --locked` and the preset uses `--frozen`. For a library that
leaves the lockfile untracked, run `cargo fetch`. The preset uses `--offline`
and Cargo can resolve a lockfile from the cache.

## What runs

A workspace with packages named `orders` and `tax` gets two commands.
For example, the command for `orders` is

```sh
cargo nextest run --frozen --profile ci --no-fail-fast --no-tests fail --ignore-default-filter --manifest-path orders/Cargo.toml
```

Using `--manifest-path <folder>/Cargo.toml` compiles and tests only that member
without `-p <name>` ambiguity against crates.io namesakes, so sibling workspace
members without tests or members that require nightly features never break the
build, while Cargo still reuses shared dependencies in `target/`. When a root
package runs alongside a `[workspace].default-members` list pointing to other
folders, setup uses `--workspace` (excluding any nightly-only siblings with
`--exclude`) and `-E package(=<name>)` instead. Each package is checked on its
own (`--no-tests fail`). A single-crate repository omits `--manifest-path`.
Existing projects keep their configured commands.

Each command needs a fresh `target/nextest/ci/junit.xml`. Temrax removes an old
report before the command and copies the new one before the next package runs.
A passing sibling cannot cover a missing report, an empty package, a failed
build or a failed test. The build cache can stay in place.

The preset ignores the profile's default filter. When Cargo's `default-members`
hold most of the tests, only they get a command, and setup names the other members
under `notRun`. A smaller set only says what `cargo run` starts, so all members count.

The commands use default features. Setup names under `notRun` the features that tests
wait for. To run these tests, add `"--features", "<names>"` to the `args` of the command
in `temrax.config.json`. Ignored tests stay ignored. Setup names a file under `notRun`
when all its tests are ignored. A package without any other test gets no command.
`"--run-ignored", "all"` in the `args` runs them.
See the [nextest test selection options](https://nexte.st/docs/running/).

## Custom test harnesses

A `[[test]]` target with `harness = false` runs its own program. If it does not
support the usual test listing, nextest cannot list it. In a package that also
has ordinary tests, exclude that binary from nextest and run it separately with
Cargo. The separate command counts as one required check.

For example, the `url` member of a workspace has an integration test called
`url_wpt`. In `temrax.config.json` on the default branch, replace that member's
entry in `evidence.stack.commands` with these two entries. Keep the other
members and settings. This example uses the `ci` profile and no tracked lockfile.

```json
[
  {
    "name": "rust-4",
    "tool": "cargo",
    "args": [
      "nextest",
      "run",
      "--offline",
      "--profile",
      "ci",
      "--no-fail-fast",
      "--no-tests",
      "fail",
      "--ignore-default-filter",
      "--manifest-path",
      "url/Cargo.toml",
      "-E",
      "not binary(=url_wpt)"
    ],
    "format": "junit-xml",
    "reports": [
      {
        "files": "target/nextest/ci/junit.xml"
      }
    ]
  },
  {
    "name": "url-wpt",
    "tool": "cargo",
    "args": ["test", "--offline", "--manifest-path", "url/Cargo.toml", "--test", "url_wpt"],
    "format": "exit-code",
    "reports": "stdout"
  }
]
```

## Setup limits

Use ordinary `[package]` tables with literal names, one workspace root, standard
target and report directories, and packages in the checkout. Setup looks for
test attributes such as `#[test]` and `#[tokio::test]` in tracked Rust files.
It lists packages without detected tests under `notCovered` in `temrax init`'s JSON output (folders
with no runnable tests), as well as standalone manifests without tests that are not members of the
workspace (such as `fuzz/Cargo.toml`).

Folders under `exclude` and other projects outside the workspace stay out. If they
hold tests, setup names them under `notRun` with the reason. It does the same for a
member whose files Git does not track, such as a submodule. When these projects hold
more files with tests than the workspace, setup stops and names them.

A workspace whose `Cargo.toml` asks for `cargo-features`, or whose only tested
crates enable unstable `#![feature(...)]` attributes during tests, needs a
nightly toolchain. Setup stops there unless Git tracks a `rust-toolchain.toml`
(or `rust-toolchain`) naming nightly. In a workspace where other members run on
stable Rust, nightly-only members are left out of the commands and named under
`notRun`.

A configured package
that later loses all its tests blocks verification. Review the commands after
adding or moving members. For generated tests or other settings, select the
packages yourself. First commit the [JUnit profile](#setup) in each workspace's
`.config/nextest.toml`. Repeat both options for each package. For a standalone
crate in `orders/`, put the profile in `orders/.config/nextest.toml` and use

```sh
npx temrax init --test-command "cargo nextest run --frozen --profile ci --no-tests fail --ignore-default-filter --manifest-path orders/Cargo.toml" --test-reports "orders/target/nextest/ci/junit.xml" --test-environment CARGO_HOME --test-environment RUSTUP_HOME
```

For a member of the root workspace, use `target/nextest/ci/junit.xml` instead.

Automatic setup adds `CARGO_HOME`, `RUSTUP_HOME`, `APPDATA`, `INCLUDE`, `LIB` and
`LIBPATH` to the platform environment. On Windows put the matching compiler
and linker tools on PATH. Verification uses the local Cargo cache.
The preset passes no registry credentials or Rust flags.

To reach **Verified**, assert each result first and report the measured value (never the expected
text itself) at the end of the test via `TEMRAX_PROOF`:
`if let Ok(p) = std::env::var("TEMRAX_PROOF") { use std::io::Write; writeln!(std::fs::OpenOptions::new().create(true).append(true).open(p).unwrap(), "balance-after={x}").unwrap(); }`.
See [Criteria and Verified](../delivery/criteria.md) for how **Verified** works and all
[reporting rules](../delivery/criteria.md#reporting-values-from-tests).
