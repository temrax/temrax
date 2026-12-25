# Go

**You need:** Node.js 24.12+ (or 26.x) with npm, Git 2.38+, GitHub CLI (`gh auth login`), a local clone of your GitHub repository, and Go on `PATH` outside the checkout with your module dependencies fetched.
Temrax runs your tests before a pull request merges, with no local install required (`npx` runs it directly; use `npx.cmd` if PowerShell blocks `npx`).

1. **Set up once on your default branch:** run `npx temrax init` at the repository root. It writes `temrax.config.json` and coding-agent instructions (`AGENTS.md`, `CLAUDE.md`, `.claude/`, `.agents/`, plus `GEMINI.md` if Gemini CLI is present) — or stops, explains why, and prints `--test-command` and `--test-reports` options or a starting command when setup cannot pick one automatically (if you ran `npx temrax`, prefix any printed `temrax ...` command with `npx`). Review, commit, and land those setup files on your default branch (via a normal pull request if it is protected).
2. **Deliver each pull request from its branch:** push your changes on a feature branch, open one ready (non-draft) pull request to your default branch, and from a clean checkout of that branch run `npx temrax deliver` (or ask your coding agent; Temrax detects the pull request automatically with no flags).

Delivery runs your configured tests on the pull request commit and merges it (`merged`), adds it to your GitHub merge queue (`enqueued`), or stops as `verified` on a protected branch without a queue (printing a merge command for the checked pull request head when a merge method is enabled, or stopping for you to merge on GitHub) — never merging if a test fails or no test passes.
When setup or delivery stops, see [When setup or delivery stops](../delivery/when-it-stops.md).

## Setup

Commit your module files and tests first; `npx temrax init` reads tracked files without starting Go.
Each `go.mod` with a `*_test.go` file defining a `Test`, `Example` or `Fuzz` function gets one
command in `temrax.config.json`. Modules with only benchmarks or helpers are listed under
`notCovered` in `temrax init`'s JSON output (folders with no runnable tests) and do not block setup. A nested module owns its own
tests, and setup skips vendored code, `testdata`, hidden names and names starting with an
underscore.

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
as `//go:build !noweb` beside `//go:build noweb`), setup adds `-tags` automatically and lists any
test files switched off by that tag under `notRun`. When a module has unit tests alongside a
smaller `e2e` or `test/bench` (`tests/bench`) folder, setup leaves that folder out of the package
list and lists it under `notRun` with the command to run it too. When a root `go.work` lists `use`
directories, setup runs only the modules listed in `go.work` and lists other tested `go.mod` folders
under `notRun` in `temrax init`'s JSON output (tests setup left out). Go selects the workspace and
the [vendor directory](https://go.dev/ref/mod#vendoring) in the usual way. Keep workspace members
inside the checkout; a module outside the checkout has no test command. Setup lists modules without
tracked tests in `notCovered` and continues with the other modules. Check the configured commands
when adding or moving modules. If a configured module loses all its tests, verification blocks until
the tests or `temrax.config.json` change. To select modules yourself, repeat these options for each
command in the project:

```sh
npx temrax init --test-command "go -C orders test -json -count=1 -run=. -skip= -short=false ./..." --test-format go-json --test-reports stdout
```

## Build tags and excluded folders

- **Custom build tags:** Tests guarded by a custom build tag such as `//go:build integration` are
  listed under `notRun` rather than skipped silently. To include them, specify a test command with
  `-tags integration`.
- **Untracked `//go:embed` stubs:** If a package embeds generated files that are not checked into
  Git behind a build tag (for example `//go:build !noweb` alongside a `//go:build noweb` stub),
  `temrax init` automatically passes `-tags noweb` so tests compile in a clean checkout, and lists
  any test files switched off by that tag under `notRun`.
- **Separate `e2e` and benchmark folders:** When a module has unit tests alongside a smaller `e2e`
  or `test/bench` (`tests/bench`) folder, setup leaves that folder out of the package list and
  lists it under `notRun` with the command to run it too.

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
