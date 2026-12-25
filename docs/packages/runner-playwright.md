For contributors and integrators reading `@temrax/runner-playwright` internals. Most users install [`temrax`](../../packages/cli/README.md).

# @temrax/runner-playwright

The `playwright` runner plugin (REQ-STACK-006, REQ-STACK-010): `playwright test` read through
Playwright's own JSON reporter on stdout, its cases listed before the run with `--list
--reporter=json`, and image evidence only for an image obligation under proven capture conditions.
It depends on `@temrax/schema` and `@temrax/core` only (dependency table row 3) and runs inside a
stack adapter's process. Design: [docs/design/stack-runners.md](../design/stack-runners.md).

- **Tests:** for a project that lists `@playwright/test` (as a version string), the spec files
  below the configuration's `testDir`, read from the text in a static subset
  (`readConfiguration`; the root without a configuration); unknown when the configuration is
  outside it or changes which files are tests (`configuration_code`: configuration code is never
  evaluated), or the launcher cannot be identified. None only when the root manifest,
  the workspace declaration and every member's manifest were read, none declares Playwright and no
  undeclared folder holds a Playwright configuration file; a member that declares Playwright is
  unknown (only the root's is read). The listing must show the same folder and Playwright's default
  patterns for every project.
- **Obligations (whole suite):** a project without a `<spec>-snapshots/` folder runs all its cases
  in one step; a project with one gets a functional step (`--grep-invert=.@image`) and an image
  step (`--grep=.@image`, `needs.capture`).
- **Command:** the CLI uses the lockfile tool identity for the listing and the run when
  a root lockfile exists. Both require a matching installation. Otherwise it uses `playwright` with
  `test --reporter=json --retries=0 --forbid-only --update-snapshots=none` and the selection (report
  `<label>.json`); listing `test --list --reporter=json --forbid-only` and the selection; report
  and listing on stdout.
- **Qualification:** only the step of the project's own obligations; an image step also needs
  `captureConditions` proven (installed Playwright, its headless shell as a folder in the browser
  store, headless, a literal configuration of allowed settings `keepsCapture` accepts), else
  `capture_unproven`.
- **Evidence:** the report (Playwright's JSON, every attempt) must equal the listing case by case
  (file, titles, project); a listing or report with errors, a listing with no case, a case passed
  only on a retry (also next to a real failure), a run without a case or an exit code that
  contradicts the report refuses; image entries (case and capture digests) and the capture
  fingerprint only for an
  image step, each case with a baseline for the platform; anything else throws
  `PlaywrightReportRefusal`, which the adapter answers `tool_failed`.
