# Design note: the `vitest` and `playwright` runners

Scope: REQ-STACK-002, -006 and the Vitest and Playwright part of -010; claim 18 at the runner
boundary (no result without usable cases; image evidence only for the image obligation); record
[0004](../architecture/adr/0004-stack-and-runner-adapters.md) decisions 2, 6 and 7. It extends
[`stack-node`](stack-node.md), whose entry layer now composes the `node`, `vitest` and `playwright`
runners into the one adapter `node`.

**Runner contract.** `StackRunner` (in `stack-node`, implemented structurally by every runner)
now has `tests()` with `definite` files (the runner's for sure) or candidates (a listing confirms
them), `obligations(members)` per group, `command(obligation, report)`, `listing(obligation,
report)`, and `read({ report, listing, step, exit })`, which reads a step's report against the
listing the core ran before it. A definite claim takes a candidate away; two definite claims, or
two candidates without one, leave the file without a command (`unavailable`). A runner that does
not apply to a project (it is not among the project's dependencies) has no tests and never blocks
the others. `@temrax/core/project-files` holds what stack and runner adapters share without
importing each other: `isInside`, `findPackageBin`, `readProjectManifest`, `dependsOn`.

**`vitest`.** Vitest's configuration is code, which the adapter never runs. The runner offers the
files Vitest's default pattern finds (`**/*.{test,spec}.?(c|m)[jt]s?(x)` without `node_modules`
and `.git`) as candidates; Vitest itself says which it runs. Command: `node
node_modules/vitest/vitest.mjs run --reporter=junit --outputFile.junit=<report> --retry=0
<members…>` (the members are Vitest's file filters; Vitest drops filters after `--`, so a member
that starts with `-` makes the suite unknown). Listing: `vitest list --json=<report> <members…>`.
The report is read with the JUnit reader: every case from a member; every listed file reported;
per file, the cases that ran at most the listed ones and the listed ones at most the reported ones;
a file the listing does not name may only fail (Vitest writes a file without a test as one failing
case); the exit code 1 exactly when a case failed.

**`playwright`.** Its test files are the spec files below the test folder its configuration
names as one plain string (`testDir`), read from the configuration text; a configuration that
changes which files are tests (`testMatch`, `testIgnore`, a computed or second `testDir`) is
unknown. Playwright's launcher lies below a scoped package, a path the step argument grammar does
not carry, so the command names the tool `playwright`, which the core resolves to the project's own
Node running the launcher `findPackageBin(root, '@playwright/test', 'playwright', { carried: false
})` gives. Playwright writes a report file only where an environment variable or its configuration
says, so the report and the listing come on stdout (the protocol's `stdout` report source):
`playwright test --reporter=junit --retries=0 --pass-with-no-tests --update-snapshots=none
--grep-invert=.@image -- <members…>`, and the listing `test --list --reporter=json … --`. The
report must equal the listing file by file (Playwright lists every test per project).

**Image obligations (record 0004 decision 6).** Image cases carry Playwright's tag `@image` (the
grep form `.@image`, since an argument value may not start with `@`). A spec with a baseline folder
`<spec>-snapshots/` gets, besides its functional step, an image step (`needs.capture`) that runs
only the tagged cases with `--update-snapshots=none`, so a missing baseline fails instead of being
written. It is qualified only under proven capture conditions: the installed `@playwright/test`,
the headless shell its `playwright-core` names installed in the browser store, no headed or debug
switch, and a configuration that does not change engine, executable, snapshots or headless mode;
otherwise `capture_unproven` blocks that obligation alone. Its evidence carries the capture
fingerprint (SHA-256 of those facts and the platform) and per passing case an image entry whose
`capture` digest binds the fingerprint and the spec's baselines for the platform. A functional
step carries no image evidence, so a spec with image and functional cases yields image evidence
only for its image cases.

**What the core does with it (later packages).** Resolve the tool `playwright` as above; save a
`stdout` report or listing at its path; run each listing before its step and keep it for the
evidence; give the adapter process the environment that names Playwright's browser store
(`PLAYWRIGHT_BROWSERS_PATH`, or on Windows the variable that names the local application data
folder).

**Threat model.** As for `stack-node`. In scope besides: a listing or report of one runner read
for another; a file run by Vitest or Playwright that the listing did not name, or a listed file that
did not run, counted as a result; image evidence for a functional step or under unproven capture
conditions; a baseline written during the run. Out of scope: whether a tagged case really compares
an image (test quality of the project), engines other than Chromium (unproven, never qualified).
