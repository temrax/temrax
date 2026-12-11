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
whether it runs its whole suite (`wholeSuite`), its obligations per group, its command, outputs and
report source, its listing (or `null`), the reader of its listing and `read`, which reads a
report with its other outputs against the listing. A definite claim takes a candidate; two
definite claims or two candidates refuse.
`serveStackRequest(text, stack)` answers one request text with one response text; a request the
protocol reader refuses is answered `invalid_request`. `stack.diagnose()` names each runner that
cannot read the project with its reason (the protocol answers such a project `unavailable`).

`checks` are the kinds the trusted configuration requires (`evidence.stack.checks` of the base,
none by default) and `workspaces` reads the project's workspace folders. `checkSteps({ root,
required, workspaces })` gives the build and static steps or the reason they cannot be planned;
`readBuildConfiguration(root, file)` reads a build configuration in its fixed form.

**Project tools by identity (row M7.6n).** The type check, the build, the format check and the lint
name their tool (TypeScript's `tsc`, Prettier, ESLint) by its identity in the project's
`pnpm-lock.yaml`, read as data (`readLockfile`, `launcherIdentity`): the step's tool is `pkg-` and
48 hex digits of the identity, and its arguments are the tool's own. Planning needs no installed
`node_modules`. `bindLaunchers(root, tools)` binds each planned tool to the launcher an install
wrote, after checking the installed package's name, version and `bin` and the integrity pnpm
recorded against the identity; otherwise it names `missing`, `version_mismatch`,
`integrity_mismatch`, `bin_mismatch` or `unreadable`, and the step's obligation blocks.

**Since row M7.6n a project without a pnpm lockfile of version 9 plans no static checks.** Before,
the adapter found the tools in `node_modules`; now their identity must come from the lockfile, and
a project with npm's `package-lock.json`, Yarn's lockfile, another lockfile version, or a lockfile
outside the read form gets the reason `launcher_unknown` (target `pnpm-lock.yaml`, or the folder)
from `checkSteps`. `describe` answers `unavailable`, so the plan blocks: `temrax verify` and the
queue run's job P answer `adapter_refused` and name `{ reason: "launcher_unknown", target }` (in
`detail.checks` and `checks`).
npm's `package-lock.json` version 3 follows as a package of its own before the next release. The
test runners `vitest` and `playwright` still find their launchers in `node_modules` when they
plan, so the queue run's job P cannot plan their test steps (a known limit; the `node` runner
needs none).

| Operation   | Answer                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `describe`  | adapter `node` version 1, path classes, the runners and their test kinds, no risk classes, the fixed build and static steps (`checkSteps`: the type check per TypeScript configuration, and the build, format check and lint the trusted configuration requires; `unavailable` when they cannot be planned completely)                                                                              |
| `layout`    | `test`, `configuration`, `source`, `documentation` or unmapped per path                                                                                                                                                                                                                                                                                                                             |
| `affected`  | tier 1: every runner's whole suite as one group per runner, unmapped changed paths as `unknown`; an unreadable or empty suite is `unavailable`                                                                                                                                                                                                                                                      |
| `steps`     | one test step per obligation (at most 1,000 members per step for a runner that names them; a whole-suite runner only for all of its files) with the runner's command, its report source (`.temrax/reports/<step>.xml`, below the obligation's member folder when it names one, written by the command or saved from its stdout), qualification and listing (`<step>.list.json`, next to the report) |
| `inventory` | `listed` from the runner's listing report (found from the step's report path, never its label), `not_listable` for a runner without list mode, `failed` when the listing cannot be read                                                                                                                                                                                                             |
| `evidence`  | the runner's reading of the step's report with its other outputs and listing; a missing or refused report or output is `tool_failed`                                                                                                                                                                                                                                                                |
