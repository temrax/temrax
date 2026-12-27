For contributors and integrators reading `@temrax/stack-python` internals. Most users install [`temrax`](../../packages/cli/README.md).

# @temrax/stack-python

The stack adapter for Python projects (REQ-STACK-001, REQ-STACK-008): it answers the six
operations of the stack protocol (`describe`, `layout`, `affected`, `steps`, `inventory`,
`evidence`) about the checkout it runs in. It depends on `@temrax/schema` and `@temrax/core` only
(dependency table row 3), starts no process and never runs Python: test commands are data the core
runs through the supervisor with the project's own Python. Design:
[docs/design/stack-python.md](../design/stack-python.md).

`pythonStack({ root, runners })` takes the runner plugins the entry layer composes. A runner meets
`PythonRunner`: the core's `RunnerPlugin` (`qualify`, `evidence`) plus its test kind, the project's
candidate test files (`tests()`), its whole-suite command, its listing and the readers of its
listing and report (`inventory`, `read`). `servePythonRequest(text, stack)` answers one request
text with one response text; a request the protocol reader refuses is answered `invalid_request`.

| Operation   | Answer                                                                                                                                                   |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `describe`  | adapter `python` version 1, path classes, the runners and their test kinds, no risk classes, no fixed steps                                              |
| `layout`    | `test`, `configuration`, `source`, `documentation` or unmapped per path                                                                                  |
| `affected`  | tier 1: every runner's whole suite as one group per runner, unmapped changed paths as `unknown`; an unreadable or empty suite is `unavailable`           |
| `steps`     | one whole-suite test step per group (the group must be the runner's whole file set) with its report `.temrax/reports/<step>.xml`, qualification, listing |
| `inventory` | `listed` from the runner's listing report at the path its listing names, `failed` without it or when it cannot be read                                   |
| `evidence`  | the runner's reading of the step's report against its listing; a missing or refused report or listing is `tool_failed`                                   |

The report and listing names in the protocol are relative. The CLI supplies a private
`reportRoot` outside the checkout for one verification. With this option the adapter reads
only there, even if a file with the same name exists in the checkout.
