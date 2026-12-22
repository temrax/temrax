# Design note: the `vitest` and `playwright` runners

Scope: REQ-STACK-002, -006 and the Vitest and Playwright part of -010; claim 18 at the runner
boundary (no result without usable cases; image evidence only for the image obligation); record
[0004](../architecture/adr/0004-stack-and-runner-adapters.md) decisions 2, 6 and 7. It extends
[`stack-node`](stack-node.md), whose entry layer now composes the `node`, `vitest` and `playwright`
runners into the one adapter `node`.

**Runner contract.** `StackRunner` (in `stack-node`, implemented structurally by every runner)
has `tests()` with `definite` files (the runner's for sure) or candidates (a listing confirms
them), `wholeSuite`, `obligations(members)` per group, `command(obligation, report)`,
`outputs(report)` (every file the command writes, sorted), `listing(obligation, report)`, and
`read({ report, outputs, listing, step, exit })`, which reads a step's report, with its other
outputs, against the listing the core ran before it. A definite claim takes a candidate away; two
definite claims, or two candidates without one, leave the file without a command (`unavailable`).
A runner that does not apply to a project (it is not among the project's dependencies) has no tests
and never blocks the others. A whole-suite runner names no member in its commands: the tool's own
configuration selects what runs, a group must be all of the runner's files (else
`invalid_request`), it is never split into chunks, and its listing says which files run, each of
which must be a member. The listing of a step lies next to its report (`<label>.xml`,
`<label>.list.json`), and both inventory and evidence find it from the report path, which the step
identity binds, never from the label, which it does not. `@temrax/core/project-files` holds what
stack and runner adapters share without importing each other: `isInside`, `findPackageBin`,
`readProjectManifest`, `dependsOn` (a dependency entry must be a version string, else unknown);
`findPackageBin`'s option `folder` resolves a workspace member's own tool. An obligation may name a
`folder` (a workspace member): its commands run there and use logical names below
`<folder>/.temrax/reports/`. The CLI resolves those names in a private directory for one verification,
outside the checkout. It binds the installed reporters' destinations at dispatch, saves stdout listings
and reports there and gives the adapter the same directory. No Git exclusion is needed for these files.

**Where a runner is declared (claims 4 and 18).** A runner that answers "no tests" lets every test
file it would run count as source, so a changed test would run nowhere: that answer needs the
complete reading. `@temrax/core/workspaces` reads it: `readDeclarations(root, package)` reads the
root manifest, the workspace declaration (`readWorkspaces`) and every member's manifest, and answers
`unknown` for a broken manifest, a package named as a peer or optional dependency, or a declaration
outside its fixed form. The fixed form: `pnpm-workspace.yaml` read line by line in a small YAML
subset (every line blank, a comment, a `key: value` entry or a `- value` item, an entry or item
optionally followed by a comment after a space; values plain words on one line or quoted strings
without escapes; indentation by spaces only, no control character, no document marker or
directive; unique plain top-level keys, under which every other key may hold indented lines of
the same shapes; `packages` with no value of its own and an indented block list of at least one
pattern, all items at one indentation and nothing below them, an unquoted item never a word YAML
reads as no string: null, a boolean, a number, an infinity or a date), or the manifest's `workspaces` field as
a non-empty array of strings; a pattern is a relative path of literal names and `*` segments only;
a member is a matched folder holding a regular `package.json`, read without following a link. Both
declarations, `lerna.json` or `rush.json`, a hidden, ignored or uncarried folder that would lead to a
member, a literal name that differs only in case, or a link on the way are `unknown`.

**`vitest`** (whole suite). Vitest's configuration is code, which the adapter never runs. "No Vitest
tests" only when the root manifest, the workspace declaration and every member's manifest were read,
none declares Vitest, and no folder that does not declare it holds a Vitest configuration or
workspace file (`vitest.config.*`, `vitest.workspace.*`) or has a script that names `vitest` as a word
(a hoisted Vitest may run there). When only the root declares Vitest, its
suite runs at the root over the candidates below the root. When only members declare it, each
declaring member is a suite of its own, with its candidates below the member, its own Vitest and its step
run with the member as working folder. Its report, results and listing have logical paths below
`<member>/.temrax/reports/` (obligation `w<n>`, step `vitest-w<n>`, members sorted). The adapter reads the report's
file names, which Vitest writes relative to its root, below the member. Anything else is
`unknown` with a reason: `manifest_unread`, `workspace_unread`, `two_declarations` (root and a member:
which suite runs the member's tests is configuration code), `configuration_without_declaration`,
`nested_members`, `launcher_missing`, `version_unread`, `no_candidate`. Candidates are the files Vitest's default
pattern finds (`**/*.{test,spec}.?(c|m)[jt]s?(x)` without `node_modules` and `.git`) below the
suite's folder; a suite that finds no candidate is unknown, since its configuration may select files
of another pattern that no step would list, and so is one whose candidates all belong to Playwright
(`stack-node`: a whole-suite runner whose obligation keeps no member). Command: `node node_modules/vitest/vitest.mjs run
--root=. --reporter=junit --reporter=json --outputFile.junit=<report> --outputFile.json=<label>.results.json
--retry=0 --allowOnly=false`; listing: `vitest list --json --allowOnly=false`, its JSON on stdout,
which the core saves at `<label>.list.json` next to the report. From Vitest 4.1.0 on the listing also
gets `--staticParse=false`. Vitest 5 otherwise only reads the test files and lists a case of
`test.each` or `describe.each` once by its template (`case %s`), while the report names each case.
With the option it loads the files, as every earlier version does. Versions before 4.1.0 refuse the
option and do not need it. The version is the one of the installed package that Node finds from the
suite's folder. Without a lockfile, a package that names no version leaves the suite unknown
(`version_unread`). With a lockfile, a plan needs no installed package. The listing then has no
option, and nothing starts it: the CLI binds the tool only to an installed package of the lockfile's
version, else the run blocks (`inventory_missing`). The test command binds Vitest's root
to the working folder: Vitest resolves the report and results against its root, so a configuration
naming another `root` would move them out of the folder. The listing keeps the configuration's own
root and writes no file: it shows every file the configuration selects, wherever its root lies,
and the report, run under the bound root, must equal it case by case; a configuration whose root
lies elsewhere lists files outside the members (refused) or a suite the bound run does not match (no
result), never a narrower green run. So a file
Vitest's configuration runs outside the candidates (another pattern, or a Playwright spec Vitest
would also run) is a listed file outside the members: the inventory fails and the start blocks. The
listing must name at least one case; the report is read with the JUnit reader against it case by
case (file and titles joined by `>`): every listed case reported, every passed case listed, a case
outside the listing only failed or skipped (Vitest writes a file that fails to load as one failing
case). A test may set its own retry, which `--retry=0` does not override and the JUnit report does
not show: the JSON results do (a passed case with failure messages), so such a case refuses. The
JSON results must end every case as the report does, case by case (file, `ancestorTitles` and
`title` joined by `>`; passed, failed, skipped); only a failing case of the report may be missing
from them (a file that fails to load). The exit code is 1 exactly when a case failed;
a run without a case is no result.

**`playwright`** (whole suite). It reads the root's Playwright only: a member that declares
`@playwright/test` (`member_declaration`, or `two_declarations` beside the root), a folder that does
not declare it but holds a Playwright configuration file (`playwright.config.*`,
`playwright-ct.config.*`) or has a script that names `playwright` (`configuration_without_declaration`;
a member finds the root's Playwright through Node's resolver and the package manager's `.bin`, so
this holds beside a root declaration too),
or a declaration the reading cannot complete (`manifest_unread`, `workspace_unread`) is `unknown`;
"no Playwright tests" only after every manifest was read. Its test files are the spec files below the test folder its
configuration names, read from the configuration text in a small static subset of JavaScript
(strings without escapes; no template literal, regular expression, arithmetic or comparison
operator, and no escape or character beyond ASCII outside strings and comments): the
configuration takes nothing from another module than `@playwright/test`, has no `require`, dynamic
import or re-export, no spread but Playwright's own `devices[…]`, no computed key, no `testMatch`
or `testIgnore`, and names `testDir` at most once, in its top-level object, as a plain string;
anything else is unknown (`configuration_code`). This is intended product behaviour: a
configuration that is code is never evaluated, so the adapter answers such a project `unavailable`
and the plan blocks `adapter_refused`; `stack-node`'s `diagnose()` names the runner and the reason
for the operator (`playwright: configuration_code`, the Playwright configuration is code the
adapter does not evaluate). The text reading proposes; the listing proves: every project in it must
show that test folder and Playwright's default `testMatch` and empty `testIgnore`, else the
listing is refused and the start blocks. For Vitest and Playwright the CLI names the tool by
its lockfile identity and binds the installed launcher before both listing and execution.
An unreadable root lockfile leaves the suite unknown. Without a lockfile, Vitest needs a local
launcher in each declaring folder and Playwright uses the project tool `playwright`.
Playwright writes a report file only
where an environment variable or its configuration says, so the report and the listing come on
stdout (the protocol's `stdout` report source), both in Playwright's own JSON shape, read by one
reader: `playwright test --reporter=json --retries=0 --forbid-only --update-snapshots=none
<selection>` (report `<label>.json`), and the listing `test --list --reporter=json --forbid-only
<selection>`. Playwright's JUnit report cannot tell a case that passed on a retry it set itself from
a first-attempt pass; its JSON report keeps every attempt. A listing or report with errors (a spec
that fails to load, a focused case) refuses. The report must equal the listing case by case: file,
titles joined by `›` and project, each as often; every describe block and spec names the file of its
file suite; every case belongs to a project whose settings the document proves; a case passes only
as `expected` after exactly one attempt that ended as expected (a `flaky` case, or a pass after more
attempts, refuses, also next to a real failure); an attempt status Playwright does not write, or a
summary its attempts contradict, refuses; the report's own counts must be its cases.

**Image obligations (record 0004 decision 6).** Image cases carry Playwright's tag `@image` (the
grep form `.@image`, since an argument value may not start with `@`). A project without a baseline
folder (`<spec>-snapshots/`) runs all its cases in one step, so an image case without a baseline is
never hidden: its comparison fails, because no step writes snapshots (`--update-snapshots=none`).
A project with one gets a functional step without the image cases (`--grep-invert=.@image`) and an
image step with only them (`needs.capture`, `--grep=.@image`), both over the whole suite; each must
list at least one case. The image step is qualified only under proven capture conditions: the
installed `@playwright/test`, the headless shell its `playwright-core` names (a revision of digits)
installed as a folder in the browser store (an absolute path), no headed or debug switch, and a
configuration proven to keep engine, executable, headless mode and snapshot paths as Playwright's
defaults: it reads as a literal (`import { defineConfig } from '@playwright/test'` at most, then
`export default` an object literal, bare or as the one argument of `defineConfig`; values only
strings, numbers, booleans, arrays and objects with bare unique keys other than `__proto__`; no
name, call, member access, spread or operator), and every setting is one of a fixed shape (top
level, `expect`, `use` with `browserName` only `'chromium'`, projects with name, `use`, timeout and
retries); otherwise `capture_unproven` blocks that step alone. Its
evidence carries the capture fingerprint (SHA-256 of those facts and the platform) and per passing
case an image entry whose `capture` digest binds the fingerprint and the spec's baselines for the
platform; a passing image case of a spec without baselines refuses. A functional step carries no
image evidence.

**What the core does with it (later packages).** Resolve the tool `playwright` as above; save a
`stdout` report or listing at its path; run each listing before its step, treat a listing that
exits non-zero as a failed inventory, and keep it for the evidence; prepare the report folder; give
the adapter process the environment that names Playwright's browser store
(`PLAYWRIGHT_BROWSERS_PATH`, or on Windows the variable that names the local application data
folder).

**Threat model.** As for `stack-node`. In scope besides: a listing or report of one runner read
for another; a case run by Vitest or Playwright that the listing did not name, or a listed case
that did not run, counted as a result; a case that passed on a retry; a listing found through the
label; image evidence for a functional step or under unproven capture conditions; a baseline
written during the run; "no tests" or a narrower suite while a declaration, the workspace
declaration or a configuration file was not read completely; a changed test file classified as
source; configuration code evaluated; a workspace outside the fixed form treated as known. Out of
scope: whether a tagged case really compares an image (test quality of the project), engines other
than Chromium (unproven, never qualified), further configuration or workspace forms, and the
`node` runner's reading of members' `test` scripts (it reads the root's).
