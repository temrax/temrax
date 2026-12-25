For contributors and integrators reading `@temrax/runner-vitest` internals. Most users install [`temrax`](../../packages/cli/README.md).

# @temrax/runner-vitest

The `vitest` runner plugin (REQ-STACK-006, REQ-STACK-010): `vitest run` read through Vitest's own
JUnit reporter, its executable cases listed before the run by `vitest list --json`. It depends on
`@temrax/schema` and `@temrax/core` only (dependency table row 3) and runs inside a stack adapter's
process; the entry layer composes it with `@temrax/stack-node`. Design:
[docs/design/stack-runners.md](../design/stack-runners.md).

- **Tests:** read from where Vitest is declared (`@temrax/core/workspaces`): the root manifest, the
  workspace declaration in its fixed form and every member's manifest. When only the root declares
  `vitest`, the files Vitest's default pattern finds below the root, as candidates; when only
  members do, the same per declaring member, each its own suite run in the member with its own
  Vitest; none only when every manifest was read, none declares Vitest and no undeclared folder
  holds a Vitest configuration or workspace file. Anything else is unknown with a reason
  (`readVitestSuites`): a broken manifest, an unread workspace declaration, Vitest at the root and
  in a member, a configuration file without a declaration, nested members, an unresolved Vitest
  launcher, one that names no version, or a suite that finds no candidate. With a root lockfile the
  CLI plans the tool from the declaring project and checks the installation before listing and
  running cases.
- **Command (whole suite, in the suite's folder):** `node node_modules/vitest/vitest.mjs run --root=.
--reporter=junit --reporter=json --outputFile.junit=<report> --outputFile.json=<label>.results.json
--retry=0 --allowOnly=false` (root bound to the folder, so its outputs stay there); listing `… list
--json --allowOnly=false` on stdout under the configuration's own root, from Vitest 4.1.0 on with
  `--staticParse=false`, so that Vitest 5 names every case of `test.each` as the report does.
  Vitest's configuration selects the files; each listed file must be a member, else the inventory
  fails, and the report must equal the listing case by case.
- **Listing format.** Vitest 5.1.2 can add a source location. Accept it only with both
  `line` and `column` as non-negative safe integers. Coordinates do not identify a case.
  Unknown fields in an entry or location invalidate the listing.
- **Qualification:** only the exact step it builds; an image obligation is `capture_unproven`.
- **Evidence:** read against the listing case by case; a missing or empty listing, a listed case
  that did not run, a passed case that was not listed, a case that passed on a retry or JSON results
  that end a case otherwise than the report, a case outside the members, a run without a case or an
  exit code that contradicts the
  report throws `VitestReportRefusal`, which the adapter answers `tool_failed`.
