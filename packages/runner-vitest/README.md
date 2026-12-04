# @temrax/runner-vitest

The `vitest` runner plugin (REQ-STACK-006, REQ-STACK-010): `vitest run` read through Vitest's own
JUnit reporter, its executable cases listed before the run by `vitest list --json`. It depends on
`@temrax/schema` and `@temrax/core` only (dependency table row 3) and runs inside a stack adapter's
process; the entry layer composes it with `@temrax/stack-node`. Design:
[docs/design/stack-runners.md](../../docs/design/stack-runners.md).

- **Tests:** for a project that lists `vitest` among its dependencies (as a version string), the
  files Vitest's default pattern finds, as candidates; none for any other project; unknown for a
  broken manifest, a Vitest that is not installed inside the checkout, or a Vitest that applies but
  finds no candidate.
- **Command (whole suite):** `node node_modules/vitest/vitest.mjs run --reporter=junit
--reporter=json --outputFile.junit=<report> --outputFile.json=<label>.results.json --retry=0
--allowOnly=false`; listing `… list --json=<listing> --allowOnly=false`. Vitest's configuration
  selects the files; each listed file must be a member, else the inventory fails.
- **Qualification:** only the exact step it builds; an image obligation is `capture_unproven`.
- **Evidence:** read against the listing case by case; a missing or empty listing, a listed case
  that did not run, a passed case that was not listed, a case that passed on a retry or JSON results
  that end a case otherwise than the report, a case outside the members, a run without a case or an
  exit code that contradicts the
  report throws `VitestReportRefusal`, which the adapter answers `tool_failed`.
