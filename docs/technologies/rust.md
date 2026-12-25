# Rust

**You need:** Node.js 24.12+ (or 26.x) with npm, Git 2.38+, GitHub CLI (`gh auth login`), a local clone of your GitHub repository, and stable Cargo and `cargo-nextest` on `PATH` with dependencies cached (for example, `cargo fetch --locked`).
Temrax runs your tests before a pull request merges, with no local install required (`npx` runs it directly; use `npx.cmd` if PowerShell blocks `npx`).

1. **Set up once on your default branch:** run `npx temrax init` at the repository root. It writes `temrax.config.json` and coding-agent instructions (`AGENTS.md`, `CLAUDE.md`, `.claude/`, `.agents/`, plus `GEMINI.md` if Gemini CLI is present) — or stops, explains why, and prints `--test-command` and `--test-reports` options or a starting command when setup cannot pick one automatically (if you ran `npx temrax`, prefix any printed `temrax ...` command with `npx`). Review, commit, and land those setup files on your default branch (via a normal pull request if it is protected).
2. **Deliver each pull request from its branch:** push your changes on a feature branch, open one ready (non-draft) pull request to your default branch, and from a clean checkout of that branch run `npx temrax deliver` (or ask your coding agent; Temrax detects the pull request automatically with no flags).

Delivery runs your configured tests on the pull request commit and merges it (`merged`), adds it to your GitHub merge queue (`enqueued`), or stops as `verified` on a protected branch without a queue (printing a merge command for the checked pull request head when a merge method is enabled, or stopping for you to merge on GitHub) — never merging if a test fails or no test passes.
When setup or delivery stops, see [When setup or delivery stops](../delivery/when-it-stops.md).

## Setup

Temrax runs Rust unit and integration tests with
[cargo-nextest](https://nexte.st/docs/installation/pre-built-binaries/) (one process per test) and
reads [nextest's JUnit report](https://nexte.st/docs/machine-readable/junit/) alongside Cargo's
[JSON messages](https://doc.rust-lang.org/cargo/reference/external-tools.html#json-messages).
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
cargo nextest run --frozen --profile ci --no-fail-fast --no-tests fail --ignore-default-filter --workspace -E package(=orders)
```

Using `--workspace` (with `--exclude <member>` for any workspace member without
tests so untested crates are never compiled) and `-E package(=<name>)` compiles
shared workspace dependencies once with unified features while still testing and
checking each package on its own (`--no-tests fail`). A single-crate repository
omits `--workspace` and `--package`. Existing projects keep their configured
commands; to switch an existing Rust workspace to the faster command, replace
`--package <name>` with `--workspace -E package(=<name>)` (adding `--exclude`
for untested members) in `temrax.config.json` (or remove `temrax.config.json`
and run `temrax init` again).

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

A workspace whose `Cargo.toml` asks for `cargo-features` needs a nightly Cargo. Setup
stops there unless Git tracks a `rust-toolchain.toml` beside it.

A configured package
that later loses all its tests blocks verification. Review the commands after
adding or moving members. For generated tests or other settings, select the
packages yourself. Repeat both options for each
package you want to cover.

```sh
npx temrax init --test-command "cargo nextest run --frozen --profile ci --no-tests fail --ignore-default-filter --package orders" --test-reports "target/nextest/ci/junit.xml"
```

Setup adds `CARGO_HOME`, `RUSTUP_HOME`, `APPDATA`, `INCLUDE`, `LIB` and
`LIBPATH` to the platform environment. On Windows put the matching compiler
and linker tools on PATH. Verification uses the local Cargo cache.
The preset passes no registry credentials or Rust flags.
