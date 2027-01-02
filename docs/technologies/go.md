# Go

**You need:** [Temrax prerequisites](../delivery/needs.md#what-it-needs) (Node.js 24.12+ or 26.x, Git 2.38+ / 2.41 on Windows, signed-in `gh` on GitHub) plus Go 1.20 or newer on `PATH` outside the checkout with module dependencies fetched.

Check the installed tool with `go version`. [Go 1.20](https://go.dev/doc/go1.20) added
`go test -skip`, the `-C` directory option and the package start event that Temrax
requires in JSON reports. You can keep an older language target in `go.mod` or `go.work`.

Run `npx temrax init` on your default branch, commit and land the setup files, then deliver pull requests from their branch with `npx temrax deliver` (use `npx.cmd` if PowerShell blocks `npx`; see [When setup or delivery stops](../delivery/when-it-stops.md)).

## Setup

Commit your module files and tests first; `npx temrax init` reads tracked files without starting Go.
Each `go.mod` with a `*_test.go` file defining a `Test` (other than `TestMain`), an `Example` with
an `// Output:` or `// Unordered output:` comment, or a `Fuzz` function normally gets one command in
`temrax.config.json` (long package pattern lists split across multiple commands, up to 64 commands
across the repository). Modules with only benchmarks, outputless examples, or helpers are listed
under `notCovered` in `temrax init`'s JSON output (folders with no runnable tests) and do not block
setup. A nested module owns its own tests, and setup skips `vendor`, `testdata`, `node_modules`,
hidden names and names starting with an underscore.

For a single root module, Temrax runs `go test -json -count=1 -run=. -skip= -short=false ./...`.
For a [workspace](https://go.dev/ref/mod#workspaces) containing `orders` and `tax`, Temrax runs one
command per module and requires a result from each:

```sh
go -C orders test -json -count=1 -run=. -skip= -short=false ./...
go -C tax test -json -count=1 -run=. -skip= -short=false ./...
```

A root module runs without `-C`. Tests guarded by a custom build tag such as
`//go:build integration` are listed under `notRun` (grouped into one line per tag with the number
of folders) rather than run silently; to include them, pass a test command with `-tags integration`.
When a package uses a negated tag with an untracked `//go:embed` beside a positive-tag stub (such
as `//go:build !noweb` beside `//go:build noweb`), or a module's `Makefile` / `GNUmakefile` exports
one unconditional literal `GOFLAGS` `-tags` value, setup adds `-tags` automatically and lists any
test files switched off by that tag under `notRun`. When a module has at least as many unit test files as excluded test files combined across `e2e`
folders (`e2e`, `e2e_*`, `e2e-*`, `e2etest`, `e2etests`, or direct subfolders `test/e2e*`,
`tests/e2e*`, `testing/e2e*`), `test/bench` (`tests/bench`, `testing/bench`), or `test/integration`
(`tests/integration`, `testing/integration`), setup leaves those folders out of the package list and
lists them under `notRun` with the command to run them too (a non-root module containing only such
folders is also left out under `notRun` with that command). A module detected as a Complement
(`github.com/matrix-org/complement`) container integration suite — including at the root — is left
out as a whole and listed under `notRun` as needing a built server image. When an enclosing `go.work` lists `use` directories, setup runs only the modules listed
in `go.work` and lists other tested `go.mod` folders
under `notRun` in `temrax init`'s JSON output (tests setup left out). Go selects the workspace and
the [vendor directory](https://go.dev/ref/mod#vendoring) in the usual way. If a local path in `go.work` or `go.mod`
points outside the checkout, Temrax asks Go offline which copy of a tracked module it selects.
If Go selects the other copy, correct the indicated line and run `temrax verify check`.
Keep workspace members
inside the checkout; a module outside the checkout has no test command. Setup lists modules without
tracked tests in `notCovered` and continues with the other modules. Check the configured commands
when adding or moving modules. If a configured module loses all its tests, verification blocks until
the tests or `temrax.config.json` change. To select modules yourself, repeat these options for each
command in the project:

```sh
npx temrax init --test-command "go -C orders test -json -count=1 -run=. -skip= -short=false ./..." --test-format go-json --test-reports stdout
```

## Build tags and excluded folders

- **Custom build tags:** Setup lists tests guarded by `//go:build integration` under `notRun`.
  It can miss conditions with parentheses. For example, `//go:build (linux || darwin) && integration`
  requires the tag on Linux and macOS, but setup does not list the omission. To include those tests
  on either system, specify a test command with `-tags integration`.
- **Untracked `//go:embed` stubs and `Makefile` `GOFLAGS`:** If a package embeds generated files
  that are not checked into Git behind a build tag (for example `//go:build !noweb` alongside a
  `//go:build noweb` stub), or a module's `Makefile` / `GNUmakefile` exports one unconditional
  literal `GOFLAGS` `-tags` value, `temrax init` automatically passes `-tags` so tests compile in a
  clean checkout, and lists any test files switched off by that tag under `notRun`.
- **Separate `e2e`, integration, benchmark, and Complement suites:** When a module has at least as
  many unit test files as excluded test files combined across `e2e` folders (`e2e`, `e2e_*`,
  `e2e-*`, `e2etest`, `e2etests`, or direct subfolders `test/e2e*`, `tests/e2e*`, `testing/e2e*`),
  `test/bench` (`tests/bench`, `testing/bench`), or `test/integration` (`tests/integration`,
  `testing/integration`), setup leaves those folders out of the package list and lists them under
  `notRun` with the command to run them too (a non-root module containing only such folders is also
  left out under `notRun` with that command). A module detected as a Complement
  (`github.com/matrix-org/complement`) container integration suite — including at the root — is left
  out as a whole and listed under `notRun` as needing a built server image.

## What counts

Temrax reads [Go test events](https://pkg.go.dev/cmd/test2json) directly from
standard output. Each named test or subtest counts once per execution. A module
needs exit code zero and at least one passing test. A package with no tests
contributes no pass. An empty run, an all-skipped run, an incomplete stream or
a cached result cannot pass. A failed test, a failed build or a package failure
such as a panic or timeout blocks delivery even if other packages passed.

[`-count=1`](https://pkg.go.dev/cmd/go#hdr-Test_packages) disables test result
reuse. Build and module caches remain available. Fetch private dependencies in
advance. Setup adds `GOPATH`, `GOMODCACHE`, `GOCACHE`, `GOPRIVATE`,
`XDG_CACHE_HOME` and `APPDATA` to the platform environment (and `DOCKER_HOST`
when `go.mod` declares Testcontainers or Dockertest). Windows also provides
`LOCALAPPDATA`. Temrax passes no proxy credentials or `GOFLAGS`.

The explicit run, skip and short options override persisted test filters.
Check [Go's user settings](https://pkg.go.dev/cmd/go#hdr-Environment_variables)
for other overrides such as build tags, overlays or a custom test launcher
before verification.

To reach **Verified**, assert each result first and report the measured value on the last line of
the test. Where supported, use `t.Attr("balance-after", fmt.Sprint(x))`. Otherwise, when
`TEMRAX_PROOF` is set, append one line per result (`balance-after=<value>\n`) to the file it
names. See [Criteria and Verified](../delivery/criteria.md) and the
[reporting rules](../delivery/criteria.md#reporting-values-from-tests).
