# Design note: `stack-node` and the `node` runner

Scope: REQ-STACK-001 to -004, -006, -007 and the `node` part of -010; claim 8 at the adapter
response and claim 18 at the runner boundary; records
[0004](../architecture/adr/0004-stack-and-runner-adapters.md) decisions 1, 2, 6 to 11 and
[0001](../architecture/adr/0001-language-and-runtime.md) decisions 6 and 7. It builds on the
stack-adapter protocol and the evidence interfaces of [verify contracts](verify-contracts.md).

**Packages.** `@temrax/stack-node` (the five adapter parts) and `@temrax/runner-node` (the runner
plugin) are dependency table row 3: each depends on `schema` and `core` only, so neither imports the
other. The entry layer composes them: `temrax`'s `stacks.ts` names the installed adapters
(`node`), builds `nodeStack({ root, runners: [nodeRunner({ root })] })`, and its program
`stack-adapter.ts` answers one request from stdin on stdout in the bound tree's checkout.
`supervisedStackTransport` runs that program with a fixed argument vector (`<program> node`)
through the supervisor and returns stdout only after a confirmed end with exit code 0. The adapter
starts no process. `stack-node` asks a runner for more than `RunnerPlugin` (its `StackRunner`
contract, extended for the `vitest` and `playwright` runners in
[the runner note](stack-runners.md)); runners implement it structurally. The JUnit reader is shared
in `@temrax/schema/junit`.

**Tier 1 (REQ-STACK-003).** Every change affects every runner's whole suite: `affected` answers all
test files, one group per runner, and names the changed paths no layout rule maps as `unknown`.
A runner that cannot read the project, an empty suite or a file two runners claim is `unavailable`,
never an empty selection; so is a whole-suite runner whose obligation keeps no member. A runner
that cannot read the project names its reason: `nodeStack(...).diagnose()` lists each such runner
with it, for the operator, since the protocol answers only `unavailable`. Test steps take the whole
tree as input; the adapter offers no reuse. An obligation that names a workspace member `folder`
runs there, with its report and listing below `<folder>/.temrax/reports/`.
Tier 2 (runner-aware selection) and tier 3 (reuse, after bench evidence) are later packages.

**Layout.** `test` for a file a composed runner runs; `configuration` for manifests, lock files,
`.npmrc`, `.nvmrc`, `tsconfig*.json` and `*.config.*` files; `source` for JavaScript, TypeScript and
JSON; `documentation` for Markdown; anything else unmapped.

**Fixed steps (REQ-STACK-004, -007).** The build and static parts are fixed steps of `describe`:
the core puts them in the group `fixed`, which no approval may exclude (REQ-VERIFY-005), runs build
steps first and static steps next, and passes one only on exit code 0. Each runs a project tool
named by its identity (below), from the root (`cwd` `.`), with the whole tree as input; a
workspace's type check and build run the workspace's own compiler where its importer declares
`typescript`, else the root's where the root importer declares it (a hoisted compiler), else
`compiler_unavailable`. Project tools, the checks and the tests alike, run the project's
configuration and code with the run's permissions (record 0004 decision 10: no sandbox).

**Project tools by identity (row M7.6n).** The compiler, Prettier and ESLint are the project's
tools, not the adapter's dependencies (record 0004's consequence, record 0001 decisions 6 and 7):
record 0004 decision 10 binds the adapter's own command and interpreter, which stay the base's. The
plan names each tool by its identity and never by a path that only an installed `node_modules`
holds, so a plan is the same on a host with its dependencies installed and in the queue run's job
P, whose read-only tree of the group commit holds none and which installs nothing.

- **Identity, read as data.** From `pnpm-lock.yaml` with `lockfileVersion: '9.0'`, read line by line
  in a fixed subset of YAML and never evaluated: the importer of the target (the root `.` or the
  workspace folder) declares the package once among its `dependencies`, `devDependencies` or
  `optionalDependencies`, with a registry version (`7.0.2`, with peers `9.39.1(jiti@2.6.1)`); the
  `packages` section holds that package's entry once, with `resolution: {integrity: <SRI>}`. The
  identity is the importer, the package, the version, the integrity and the launcher's `bin` name
  (`tsc`, `prettier`, `eslint`). An alias to another package (a version that names a package,
  `typescript@5.9.3`; an `npm:` alias of the same name installs that very package and reads as it),
  a `link:`, `file:` or `workspace:` version, another resolution form, a missing or unsupported lockfile
  (Yarn, another version), or anything outside the subset is `launcher_unknown`, never an empty plan (REQ-VERIFY-003): the required check
  cannot be planned, `describe` is `unavailable`, and the plan blocks. A tool the importer does not
  declare keeps its reason (`compiler_unavailable`, `format_tool_unavailable`,
  `lint_tool_unavailable`).
  The planner refuses symlinked lockfiles, opens each lockfile with `O_NOFOLLOW` where available
  and uses the same handle to check the file type and size and read the contents.
- **npm version 3.** The same identity comes from `package-lock.json`. The JSON reader checks
  duplicate keys and the exact numeric `lockfileVersion`. In `packages`, the root (`""`) and each
  workspace folder must have an entry. For each declared tool the first `node_modules/<name>`
  entry from the importer up to the root must give a registry version, an HTTP(S) `resolved`
  URL and an SRI `integrity`. The importer stays the declaring folder even for a hoisted tool.
  A broken nearer entry blocks the lookup. Tools cannot be links. Workspace links must name
  project-relative entries. Mixing npm and pnpm lockfiles across the root and its members
  yields `mixed_lockfiles`, as does a root `package-lock.json` beside `pnpm-workspace.yaml`
  or `npm-shrinkwrap.json`. This and other npm gaps such as `version`, `missing_entry`, `duplicate`,
  `invalid_link`, `invalid_version`, `invalid_resolution` and `invalid_integrity` accompany
  `launcher_unknown` in `checkSteps`.
- **In the step.** The step's `command.tool` is `pkg-` and the first 48 hex digits of the SHA-256
  of the identity; its arguments are the tool's own (`--noEmit …`, `--check .`), never a launcher
  path. The tool is part of the step identity (REQ-VERIFY-007, record 0004 decision 4), so a
  changed version or integrity of the tool changes the step, and a change to another package of the
  lockfile does not. No schema changes: the tool name fits the identifier grammar.
- **Bound where it runs.** Only the run binds a tool to a launcher, after its own install
  (`bindLaunchers`): it reads the identity again from the checkout's lockfile, resolves the
  package from the importer's folder with Node's resolver (manifest and launcher really inside the
  checkout, the launcher a regular file), and requires the installed manifest's name, version and
  `bin` entry and the recorded integrity to equal the identity. pnpm records the installation in
  `node_modules/.pnpm/lock.yaml`. npm's `node_modules/.package-lock.json` omits the root importer,
  so the installed version and integrity must match at the exact package path the project lockfile
  names and Node resolves from the importer. A tool that binds runs as the profile's `node` with the launcher; one that does not is
  left unbound, so its obligation blocks with `tool_unresolved` (`runner_unqualified`) and the run
  names why: `missing`, `version_mismatch`, `integrity_mismatch`, `bin_mismatch` or `unreadable`.
  The bound launchers are a table of the run apart from the environment profile (the profile is
  bound in the plan and holds only the base's tools); the core, which knows no stack, only looks
  tools up. The dispatch's tool digest records the launcher that ran.
- **What each part of a command comes from.** The executable: the project's Node, the profile's
  tool `node` from the trusted settings or the run's option, never Temrax's. The launcher: the
  candidate's installed package, bound to the identity the plan names (REQ-STACK-007: the
  project's compiler; in the queue run's job V, candidate code, residual H-9). The arguments: this
  adapter's code (claim 11, REQ-STACK-005).
- **Known limits.** Only pnpm lockfile version 9 and npm lockfile version 3 support static checks.
  The test runners `vitest` and `playwright` still find their launchers in `node_modules` at
  planning, so the queue run's job P cannot plan their test steps; the `node` runner needs no
  launcher.

**Which checks run (claim 11, REQ-PROD-013, REQ-STACK-005).** The checker and its arguments are this
adapter's code; which kinds run beyond the type check is the trusted configuration's choice:
`evidence.stack.checks` of configuration version 4 (`build`, `format`, `lint`, `typecheck`), read
from the base commit through Git like every planning setting, never from the working tree. The
entry layer passes the kinds to the installed adapter program in one argument of fixed form
(`<program> node --checks=<kinds sorted, each once>`; without required kinds the vector stays
`<program> node`); any other vector, kinds for the `python` adapter included, starts no adapter.
The type check runs wherever the project has a TypeScript configuration, as before; `build`,
`format` and `lint` run only when required. A required kind must be planned completely: if it
cannot be, `describe` is `unavailable` and the plan blocks. The candidate's files decide only the
targets (which TypeScript configurations exist in the root and the workspaces) and are input the
tools read (`tsconfig` files, Prettier and ESLint configuration and ignore files); no script and no
tool configuration names a command, and an installed tool selects nothing.

| Kind        | Steps (labels)                                                | Command after the launcher                                                                      | Outputs            |
| ----------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ------------------ |
| `typecheck` | `typecheck` for the root, `typecheck-<folder>` per workspace  | `--noEmit --incremental false --composite false --pretty false -p <tsconfig>`                   | none               |
| `build`     | `build-<folder>` per workspace, or `build` without workspaces | `--incremental false --composite false --pretty false --noEmitOnError -p <build configuration>` | its output folders |
| `format`    | `format`                                                      | Prettier `--check .`                                                                            | none               |
| `lint`      | `lint`                                                        | ESLint `--max-warnings 0 .`                                                                     | none               |

The flags keep the compiler's build information out of the run (`--noEmit` alone still writes it for
an incremental project, and a composite one writes it even when the check fails); a build with them
writes only its output folders (probed with TypeScript 7.0.2). `--noEmitOnError` makes a build that
reports any error write nothing: without it TypeScript still emits an input that lies outside
`rootDir`, next to its source and over a tracked file there (probed with TypeScript 7.0.2 and 5.9.3;
a test runs both). Warnings fail the lint: a gate does not pass a finding the linter reports. The
targets are the root and each workspace folder of the workspace declaration (`readWorkspaces` of
`@temrax/core/workspaces`: its members, none without a declaration); a declaration not read
completely leaves the type check unknown, so `describe` is `unavailable`, never a check without
those workspaces. A project with workspaces builds them and not its root, which is then their shared
base.

**The build configuration.** Per target `tsconfig.build.json`, else `tsconfig.json`, read in a fixed
form: plain JSON (UTF-8, at most 1 MiB, no comments or trailing commas); top-level keys only
`compilerOptions`, `exclude`, `extends`, `files`, `include` (lists of strings), `references`
(objects with `path` and optionally the booleans `prepend` and `circular`); `compilerOptions` only
options of TypeScript 5.9's own table, each with a value of the type and, for an enumeration, one of
the values that table names (compared without case), without `outFile`, `out`, `generateTrace`,
`generateCpuProfile` (they write outside the output folders) and `noCheck` (a build that skips its
errors); `outDir` and `declarationDir` relative paths without `${configDir}` or a backslash;
`extends` one relative `.json` file inside the checkout, read the same way, at most 8 files in a
chain and no cycle. As TypeScript reads it, the nearest file decides an option and a path is
relative to the file that names it. Every file is a regular file reached without a link. A
configuration with `noEmit` has no build (the type check covers it). An emitting one names its
outputs: `outDir`, and `declarationDir` where set. Each output folder lies inside the checkout below
the root, fits the path grammar, is not and is not inside a folder named `.git`, `node_modules` or
`.temrax` (compared without case and trailing dots or spaces) and holds neither the configuration
files it was read from nor any target folder (so never a workspace); no two build steps share or
nest a folder (names compared without case), since the core removes a step's outputs before it runs.
The core refuses to write where a tracked entry lies (`output_unsafe`) and stops the run when any
step changes a tracked file, so build output never lands in tracked files.

**Refusals.** `describe` answers `unavailable`; `checkSteps` names the reason for the operator:
`workspaces_unknown`, `configuration_unreadable` (a `tsconfig` that is a link, a folder or
unreadable), `compiler_unavailable`, `typecheck_missing` (required, no TypeScript configuration),
`typecheck_incomplete` (required, no root configuration, and a workspace with TypeScript files but
no configuration of its own, or one whose files cannot be walked), `build_configuration_unread`
(with the gap: `unreadable`, `not_json`, `unknown_key`, `unknown_option`, `writes_elsewhere`,
`invalid_value`, `extends_unsupported`, `extends_cycle`), `build_output_missing` (emits without
`outDir`), `build_output_unsafe`, `build_output_shared`, `build_missing` (required, nothing emits),
`format_tool_unavailable`, `lint_tool_unavailable`, `launcher_unknown` (a tool's identity not read
exactly from the lockfile) and `target_not_carried` (a folder the argument grammar cannot carry).

**Limits.** Build steps run in the core's order (by identity), not in the order of workspace
dependencies: a workspace whose build needs another one's output may fail, never pass. One formatter
(Prettier) and one linter (ESLint); they run after the build and see what it wrote wherever the
project's ignore files do not leave it out. The tools are the project's installed packages, like the
compiler and the test runners (REQ-STACK-007); their configuration and ignore files are the
project's. With a required type check and no root configuration, a workspace that holds TypeScript
files (outside `node_modules` and hidden folders) must have its own configuration; a root
configuration is taken to cover the workspaces without one, so with it a candidate that deletes a
workspace's `tsconfig.json` removes that workspace's own check (the deletion is a changed path of
the plan).

**The `node` runner.** It runs `node --test` with `--test-reporter=junit`,
`--test-reporter-destination=<report>` and `--` before the step's members, and reads that report: Node's own JUnit reporter
(<https://nodejs.org/api/test.html#test-reporters>), so a project on `node --test` needs no other
test runner. Its test files are the ones its `test` script `node --test <patterns…>` names, found
as Node's test runner finds them (the same glob with `node_modules` excluded). The script
`node --test` with nothing behind it stands for Node's default patterns
(<https://nodejs.org/api/test.html#running-tests-from-the-command-line>), the same in 24.12 and later
and in 26: `test`, `test-*`, `*.test`, `*-test`, `*_test` and every file below a `test` folder, each
with `js`, `mjs`, `cjs`, `ts`, `mts` and `cts`. Node leaves the TypeScript names out only under
`--no-strip-types`, an option the script form does not carry. A file whose path
starts with `-` (Node hands each file to a child process, which would read it as an option), a
`node --test`
script of another shape, any other script or a broken manifest is unknown; only a project without
a `test` script, or whose script plainly runs the tool of another shipped runner (`vitest …`,
`playwright …`), has no tests of this runner, so a runner that does not apply never blocks the
others. In a workspace (`@temrax/core/workspaces`) the root's script alone says nothing about a
member: a declaration outside the fixed form is unknown (`workspace_unread`), and so is a member
whose own `test` script is anything but absent or plainly another shipped runner's tool
(`member_tests`: `node --test`, a wrapper or another tool); members' scripts are not run as steps of
their own. Unknown answers name their reason (`manifest_unread`, `script_unread`,
`option_like_file`, `workspace_unread`, `member_tests`). It qualifies only the exact step it builds (`runner_unqualified` otherwise,
`capture_unproven` for an image obligation) and has no list mode, so its inventory is
`not_listable` and the core compares case growth on the run's own report. Reading the report
(claim 18):

- Node writes a test file that registered no test, that ended its process early, or whose process
  failed, as one top-level `<testcase>` named after the file: that **file entry** is never a case;
  a failed file entry counts as one failed case of its file.
- A failing `todo` test (a case marked skipped with a failure) counts as skipped, as Node counts
  it; a skipped case with a failure of any other kind is no result.
- Every case must come from a member and every member must appear; the exit code must be 1 exactly
  when a case failed and 0 otherwise; anything else, or a missing or unreadable report, is no
  result (`tool_failed`). Node's report drops the failure of a test that fails after its passing
  subtests; the exit code then contradicts the report and the step is no result, never green.
- A `node --test` started with `NODE_TEST_CONTEXT` set, or with a report folder that does not
  exist, writes no report and exits without failure: no result, never green.
- The adapter reads a report only as a regular file reached without a link from the checkout
  root.

**JUnit reader (REQ-STACK-002).** `readJUnit(bytes)` accepts the subset Node, Vitest and Playwright
write: UTF-8 up to 32 MiB, an optional XML 1.0 declaration (lowercase names, XML white space),
comments, the ten JUnit elements with their allowed children, attributes, text, CDATA and the five
predefined and numeric references. A document type, processing instruction, namespace, unknown
element or reference, mixed content in a structural element, a case without a name, two skip marks
or two outcomes other than a skip with a failure (`skipped_failure`, the runner's reading) refuses
the whole report. So do counts that contradict the cases, as all three reporters write them: a
suite's `tests` is its number of direct cases and suites, its `failures` plus `errors` the
number of those that failed, its `skipped` at least its skipped cases; the root's counts, where
written, are totals; `disabled` is 0.

**Local execution.** The verification CLI defaults `--node` to `process.execPath`, the
runtime running Temrax. Supply a trusted executable outside the checkout when the project
requires a different Node. The caller is responsible for that choice. Launcher checks use
recorded install integrity and do not rehash the whole installation.

Before dispatch, create each step's output folders and remove stale outputs, including
committed reports. Use an explicit environment without `NODE_TEST_CONTEXT`. Block on
`tool_failed`, `unavailable` or failed qualification.

**Threat model.** External boundary, read exactly: request text (the protocol reader), the JUnit
report bytes, the project's `package.json` (`JSON.parse`, scripts by grammar), `pnpm-lock.yaml` or
`package-lock.json` (the fixed subsets), and at the run the installed manifests and install
record. In scope: a run with no cases or an unreadable report counted green; a
runner started outside the supervisor, an argument passed through to a
tool or a shell; an adapter that calls back into the core; evidence of one runner used for another
obligation; image evidence beyond the image obligation. Internal boundary, trusted: values between
Temrax modules; hostile objects from own callers are out of scope. Out of scope: test quality of
the project, performance.
