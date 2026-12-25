# Test Go modules with Temrax

Install Go on PATH outside the repository. Run `temrax init` from the root
after committing your module files and tests. Setup reads tracked names without
starting Go. Each `go.mod` with a `*_test.go` file defining a `Test`, `Example` or `Fuzz`
function gets one command; modules with only benchmarks or helpers are listed
under `notCovered`. A nested module owns its own tests. Setup skips vendored code, `testdata`, hidden names
and names starting with an underscore.

For example, with a [workspace](https://go.dev/ref/mod#workspaces) containing
`orders` and `tax`, Temrax runs both commands and requires a result from each.
When a root `go.work` lists `use` directories, setup runs only the modules
listed in `go.work` and names other tested `go.mod` folders under `notRun`.

```sh
go -C orders test -json -count=1 -run=. -skip= -short=false ./...
go -C tax test -json -count=1 -run=. -skip= -short=false ./...
```

A root module runs without `-C`. Tests guarded by a custom build tag such as
`//go:build integration` are named under `notRun` (grouped into one line per
tag with the number of folders) rather than run silently; to
include them, specify a test command with `-tags integration`. When a package
uses a negated tag with an untracked `//go:embed` beside a positive-tag stub
(such as `//go:build !noweb` beside `//go:build noweb`), setup adds `-tags`
automatically and names any test files switched off by that tag under `notRun`.
When a module has unit tests alongside a smaller `e2e` or `test/bench`
(`tests/bench`) folder, setup leaves that folder out of the package list and
names it under `notRun` with the command to run it too. Go selects the workspace and the
[vendor directory](https://go.dev/ref/mod#vendoring) in the usual way. Keep
the workspace members in the checkout. A module outside the checkout has no
test command. Check the configured commands when adding or moving modules.
Setup lists modules without tracked tests in `notCovered` and continues with
the other modules. If a configured module loses all its tests, verification
blocks until the tests or the configuration change. To select modules yourself,
repeat the following options for each command in the project.

```sh
temrax init --test-command "go -C orders test -json -count=1 -run=. -skip= -short=false ./..." --test-format go-json --test-reports stdout
```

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
`XDG_CACHE_HOME` and `APPDATA` to the platform environment. Windows also
provides `LOCALAPPDATA`. Temrax passes no proxy credentials or `GOFLAGS`.

The explicit run, skip and short options override persisted test filters.
Check [Go's user settings](https://pkg.go.dev/cmd/go#hdr-Environment_variables)
for other overrides such as build tags, overlays or a custom test launcher
before verification.
