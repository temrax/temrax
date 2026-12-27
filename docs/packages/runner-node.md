For contributors and integrators reading `@temrax/runner-node` internals. Most users install [`temrax`](../../packages/cli/README.md).

# @temrax/runner-node

The `node` runner plugin (REQ-STACK-006, REQ-STACK-010): `node --test` read through Node's own
JUnit reporter (<https://nodejs.org/api/test.html#test-reporters>). It depends on `@temrax/schema`
and `@temrax/core` only (dependency table row 3) and runs inside a stack adapter's process; the
entry layer composes it with `@temrax/stack-node`. Design:
[docs/design/stack-node.md](../design/stack-node.md).

- **Tests:** the files the project's `test` script `node --test <patterns…>` names, found as Node's
  test runner finds them. The script `node --test` alone stands for
  [Node's default patterns](https://nodejs.org/api/test.html#running-tests-from-the-command-line),
  the TypeScript names included. Any other script or a broken manifest is unknown; only a project without
  a `test` script, or whose script plainly runs `vitest` or `playwright`, has none of its tests.
  In a workspace (`@temrax/core/workspaces`) an unread declaration, or a member whose own `test`
  script is anything but absent or plainly another runner's tool, is unknown (`member_tests`): the
  root's script alone never answers for the members.
- **Command:** `node --test` with `--test-reporter=junit`, `--test-reporter-destination=<report>`,
  `--` and the members; tool `node`, which the core resolves to the project's own Node. A test
  file whose path starts with `-` makes the suite unknown (Node's child process would read it as
  an option).
- **Qualification:** only the exact step it builds; an image obligation is `capture_unproven`.
- **Inventory:** no list mode; the case inventory is the run's own report.
- **Evidence:** leaf `<testcase>`s per member; Node's entry for a whole file is never a case, and a
  failed one counts as one failed case; a case outside the members, a member without an entry, an
  exit code that contradicts the report, or a missing or unreadable report throws
  `NodeReportRefusal`, which the adapter answers `tool_failed`.
