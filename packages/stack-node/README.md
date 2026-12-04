# @temrax/stack-node

The stack adapter for Node projects (REQ-STACK-001): it answers the six operations of the stack
protocol (`describe`, `layout`, `affected`, `steps`, `inventory`, `evidence`) about the checkout it
runs in. It depends on `@temrax/schema` and `@temrax/core` only (dependency table row 3) and starts
no process: static and test commands are data the core runs through the supervisor with the
project's own Node and compiler. Design:
[docs/design/stack-node.md](../../docs/design/stack-node.md).

`nodeStack({ root, runners })` takes the runner plugins the entry layer composes (`node`, `vitest`,
`playwright`). A runner meets `StackRunner`: the core's `RunnerPlugin` (`qualify`, `evidence`) plus
its test kind, the project's test files (`tests()`, definite or candidates its listing confirms),
its obligations per group, its command and report source, its listing (or `null`), the reader of
its listing and `read`, which reads a report against the listing. A definite claim takes a
candidate; two definite claims or two candidates refuse.
`serveStackRequest(text, stack)` answers one request text with one response text; a request the
protocol reader refuses is answered `invalid_request`.

| Operation   | Answer                                                                                                                                                                                                           |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `describe`  | adapter `node` version 1, path classes, the runners and their test kinds, no risk classes, the fixed type check with the project's compiler and no build information (`unavailable` without the compiler)        |
| `layout`    | `test`, `configuration`, `source`, `documentation` or unmapped per path                                                                                                                                          |
| `affected`  | tier 1: every runner's whole suite as one group per runner, unmapped changed paths as `unknown`; an unreadable or empty suite is `unavailable`                                                                   |
| `steps`     | one test step per group (at most 1,000 members per step) with the runner's command, its report source (`.temrax/reports/<step>.xml`, written by the command or saved from its stdout), qualification and listing |
| `inventory` | `listed` from the runner's listing report, `not_listable` for a runner without list mode, `failed` when the listing cannot be read                                                                               |
| `evidence`  | the runner's reading of the step's report; a missing or refused report is `tool_failed`                                                                                                                          |
