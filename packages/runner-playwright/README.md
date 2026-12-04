# @temrax/runner-playwright

The `playwright` runner plugin (REQ-STACK-006, REQ-STACK-010): `playwright test` read through
Playwright's own JUnit reporter on stdout, its cases listed before the run with `--list
--reporter=json`, and image evidence only for an image obligation under proven capture conditions.
It depends on `@temrax/schema` and `@temrax/core` only (dependency table row 3) and runs inside a
stack adapter's process. Design: [docs/design/stack-runners.md](../../docs/design/stack-runners.md).

- **Tests:** for a project that lists `@playwright/test`, the spec files below the configuration's
  `testDir` (one plain string; the root without a configuration); unknown when the configuration
  changes which files are tests, or Playwright is not installed inside the checkout.
- **Obligations:** a functional step per group (`--grep-invert=.@image`) and, for specs with a
  `<spec>-snapshots/` folder, an image step (`--grep=.@image`, `needs.capture`).
- **Command:** tool `playwright` (the core resolves it to the project's Node and launcher) with
  `test --reporter=junit --retries=0 --pass-with-no-tests --update-snapshots=none <grep> --
<members…>`; report and listing on stdout.
- **Qualification:** only the exact step it builds; an image step also needs `captureConditions`
  proven (installed Playwright, its headless shell in the browser store, headless, no engine,
  executable or snapshot change in the configuration), else `capture_unproven`.
- **Evidence:** the report must equal the listing file by file; image entries (case and capture
  digests) and the capture fingerprint only for an image step, each case with a baseline for the
  platform; anything else throws `PlaywrightReportRefusal`, which the adapter answers `tool_failed`.
