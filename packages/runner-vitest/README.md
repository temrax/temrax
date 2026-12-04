# @temrax/runner-vitest

The `vitest` runner plugin (REQ-STACK-006, REQ-STACK-010): `vitest run` read through Vitest's own
JUnit reporter, its executable cases listed before the run by `vitest list --json`. It depends on
`@temrax/schema` and `@temrax/core` only (dependency table row 3) and runs inside a stack adapter's
process; the entry layer composes it with `@temrax/stack-node`. Design:
[docs/design/stack-runners.md](../../docs/design/stack-runners.md).

- **Tests:** for a project that lists `vitest` among its dependencies, the files Vitest's default
  pattern finds, as candidates its listing confirms; none for any other project; unknown for a
  broken manifest, a Vitest that is not installed inside the checkout, or a file whose path starts
  with `-`.
- **Command:** `node node_modules/vitest/vitest.mjs run --reporter=junit
--outputFile.junit=<report> --retry=0 <members…>`; listing `… list --json=<report> <members…>`.
- **Qualification:** only the exact step it builds; an image obligation is `capture_unproven`.
- **Evidence:** read against the listing; a missing listing, a listed file that did not run, a
  passing file that was not listed, a case outside the members or an exit code that contradicts the
  report throws `VitestReportRefusal`, which the adapter answers `tool_failed`.
