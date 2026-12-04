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

**Fixed steps (REQ-STACK-004, -007).** With a `tsconfig.json`, the static step `tsc --noEmit
--incremental false --composite false --pretty false -p tsconfig.json`: the `bin.tsc` launcher of
the `typescript` package that Node's resolver finds from the project root, through the tool
`node`. The flags keep the compiler's build information out of the run (`--noEmit` alone still
writes it for an incremental project, and a composite one writes it even when the check fails).
The manifest and the launcher must really lie inside the checkout (a package folder linked inside
it, as pnpm links it, is inside; another drive or share is outside), the launcher must be a regular
file and fit the argument grammar; otherwise `describe` is `unavailable`, never a project without
its check. The project's build is not proposed in this package: where it writes is in the
project's TypeScript configuration, which the adapter does not evaluate, and no script text reaches
a command. Project tools, the check and the tests alike, run the project's configuration and code
with the run's permissions (record 0004 decision 10: no sandbox); what they write is not the
adapter's to bound.

**The `node` runner.** It runs `node --test` with `--test-reporter=junit`,
`--test-reporter-destination=<report>` and `--` before the step's members, and reads that report: Node's own JUnit reporter
(<https://nodejs.org/api/test.html#test-reporters>), so a project on `node --test` needs no other
test runner. Its test files are the ones its `test` script `node --test <patterns…>` names, found
as Node's test runner finds them (the same glob with `node_modules` excluded); a file whose path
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

**What the core does with it (later packages).** Resolve the tool `node` to the project's own Node
from trusted settings, never Temrax's; create each step's output folders and remove stale outputs
(a report the candidate committed included) before dispatch; run with an explicit environment
without `NODE_TEST_CONTEXT`; treat `tool_failed`, `unavailable` and a blocked qualification as
blocking.

**Threat model.** External boundary, read exactly: request text (the protocol reader), the JUnit
report bytes, the project's `package.json` (`JSON.parse`, scripts by grammar), the TypeScript
manifest the resolver finds. In scope: a run with no cases or an unreadable report counted green; a
runner started outside the supervisor or with Temrax's own Node; an argument passed through to a
tool or a shell; an adapter that calls back into the core; evidence of one runner used for another
obligation; image evidence beyond the image obligation. Internal boundary, trusted: values between
Temrax modules; hostile objects from own callers are out of scope. Out of scope: test quality of
the project, performance.
