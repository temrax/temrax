# Test Rust packages with Temrax

The preset runs unit and integration tests. **Doctests are excluded.** Run
`cargo test --workspace --doc` separately for documentation examples.

Install [cargo-nextest](https://nexte.st/docs/installation/pre-built-binaries/)
alongside stable Cargo on PATH. Cargo's [JSON messages](https://doc.rust-lang.org/cargo/reference/external-tools.html#json-messages)
describe the build. Temrax reads individual test outcomes from
[nextest's JUnit report](https://nexte.st/docs/machine-readable/junit/).

Enable the report in the workspace's `.config/nextest.toml`.

```toml
[profile.ci.junit]
path = "junit.xml"
```

Commit the configuration, manifests and `Cargo.lock`. Ignore `target/` in Git.
Run `cargo fetch --locked` before verification to cache all dependencies, including
private ones. Run `temrax init` from the checkout root. Setup reads tracked files
without starting Cargo or running build scripts.

## What runs

A workspace with packages named `orders` and `tax` gets two commands.
For example, the command for `orders` is

```sh
cargo nextest run --frozen --profile ci --no-fail-fast --no-tests fail --ignore-default-filter --package orders
```

Each command needs a fresh `target/nextest/ci/junit.xml`. Temrax removes an old
report before the command and copies the new one before the next package runs.
A passing sibling cannot cover a missing report, an empty package, a failed
build or a failed test. The build cache can stay in place.

The preset includes members outside Cargo's `default-members` and ignores the
profile's default filter. Ignored tests stay ignored. The command uses default
features. Select additional features explicitly when naming custom commands.
See the [nextest test selection options](https://nexte.st/docs/running/).

## Setup limits

Use ordinary `[package]` tables with literal names, one workspace root, standard
target and report directories, and packages in the checkout. Setup looks for
test attributes such as `#[test]` and `#[tokio::test]` in tracked Rust files.
It lists packages without detected tests in `notCovered`. A configured package
that later loses all its tests blocks verification. Review the commands after
adding or moving members. For generated tests or other settings, select the
packages yourself. Repeat both options for each
package you want to cover.

```sh
temrax init --test-command "cargo nextest run --frozen --profile ci --no-tests fail --ignore-default-filter --package orders" --test-reports "target/nextest/ci/junit.xml"
```

Setup adds `CARGO_HOME`, `RUSTUP_HOME`, `APPDATA`, `INCLUDE`, `LIB` and
`LIBPATH` to the platform environment. On Windows put the matching compiler
and linker tools on PATH. Verification uses locked dependencies offline.
The preset passes no registry credentials or Rust flags.
