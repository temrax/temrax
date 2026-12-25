For contributors and integrators reading `@temrax/stack-node` internals. Most users install [`temrax`](../../packages/cli/README.md).

# @temrax/stack-node

The stack adapter for Node projects (REQ-STACK-001): it answers the six operations of the stack
protocol (`describe`, `layout`, `affected`, `steps`, `inventory`, `evidence`) about the checkout it
runs in. It depends on `@temrax/schema` and `@temrax/core` only (dependency table row 3) and starts
no process: static and test commands are data the core runs through the supervisor with the
project's own Node and compiler. Design:
[docs/design/stack-node.md](../design/stack-node.md).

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

## Static checks

The type check, build, format check and lint use TypeScript's `tsc`, Prettier and ESLint.
Commit one supported root lockfile with the project's tool declarations and resolutions.

| Package manager | Lockfile            | Version |
| --------------- | ------------------- | ------- |
| npm             | `package-lock.json` | 3       |
| pnpm            | `pnpm-lock.yaml`    | 9       |

Planning reads the lockfile without installing dependencies. Each step names its tool by
`pkg-` and 48 hex digits of the tool identity. At execution, `bindLaunchers(root, tools)`
checks the installed package's name, version, executable and integrity against that identity.
For npm it reads the installation record in `node_modules/.package-lock.json`.

If the adapter cannot identify a required tool, `checkSteps` reports `launcher_unknown` and
`describe` answers `unavailable`. Check the named target for an unsupported lockfile version,
missing declarations or mixed lockfiles. An npm lockfile alongside `npm-shrinkwrap.json`
or `pnpm-workspace.yaml` also blocks planning.

With a supported root lockfile the CLI also plans Vitest and Playwright before installation.
Listing cases and running them both require a matching install. Image checks still need
the browser and capture evidence. Without a lockfile the runners look for installed launchers.
The built-in Node test runner needs no installed launcher.

## Operations

| Operation   | Answer                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `describe`  | adapter `node` version 1, path classes, the runners and their test kinds, no risk classes, the fixed build and static steps (`checkSteps`: the type check per TypeScript configuration, and the build, format check and lint the trusted configuration requires; `unavailable` when they cannot be planned completely)                                                                              |
| `layout`    | `test`, `configuration`, `source`, `documentation` or unmapped per path                                                                                                                                                                                                                                                                                                                             |
| `affected`  | tier 1: every runner's whole suite as one group per runner, unmapped changed paths as `unknown`; an unreadable or empty suite is `unavailable`                                                                                                                                                                                                                                                      |
| `steps`     | one test step per obligation (at most 1,000 members per step for a runner that names them; a whole-suite runner only for all of its files) with the runner's command, its report source (`.temrax/reports/<step>.xml`, below the obligation's member folder when it names one, written by the command or saved from its stdout), qualification and listing (`<step>.list.json`, next to the report) |
| `inventory` | `listed` from the runner's listing report (found from the step's report path, never its label), `not_listable` for a runner without list mode, `failed` when the listing cannot be read                                                                                                                                                                                                             |
| `evidence`  | the runner's reading of the step's report with its other outputs and listing; a missing or refused report or output is `tool_failed`                                                                                                                                                                                                                                                                |

The report and listing names in the protocol are relative. The CLI supplies a private
`reportRoot` outside the checkout for one verification. With this option the adapter reads
only there, even if a file with the same name exists in the checkout.
