# Changelog

All notable changes to the published Temrax packages are recorded here: the CLI `temrax` and the
`@temrax/*` packages it ships with. Each release gets a section `## <version>` with the date of its
tag. From 1.0.0 on, a change that breaks a [stable interface](docs/delivery/compatibility.md) needs a
new major version. A release of 0.x could break compatibility in a new minor version. Every break
names how to move over. The first published version was 0.4.0.

Every release section carries the four release items of REQ-DIST-013: the guarantees, each labelled
as mechanics (enforced and tested) or as a text rule (a rule people and agents follow, not
enforced), the non-promises, the qualified environments and the gaps.

## 1.5.0

- Run `temrax verify check` after `temrax init` to try the configured commands
  in your working tree before committing the configuration. Use
  `--command <name>` to run just one.
- `temrax init` recognises more JavaScript and TypeScript test scripts,
  including scripts that forward options to a test runner. It can distinguish
  documentation sites from test projects and flag a second test suite in a
  different language. When it cannot choose a command safely, it can print
  a command example or a template to complete.
- For projects with both Go and Python tests, `temrax init` can suggest a
  Python entry for `temrax.config.json` alongside the Go commands.
  Long Go package lists can span several test commands.
  The Go report reader now accepts test attributes from `go test -json`.
- When a custom test command uses Python, `temrax init` recognises the
  interpreter in a project virtual environment. The team workflow template
  also sets up Python for commands that call `python` or `python3`.
- `temrax agents apply` suggests a newer reviewer for some new setups.
  Existing reviewer choices stay in place. Check the
  [data retention requirements](packages/cli/README.md#temrax-agents-apply)
  before adopting the suggestion.
- `temrax init` and `temrax doctor` give more specific corrections for option
  errors. `temrax verify run --help` lists the subcommand's options.
  `temrax deliver` gives separate advice for a branch that moved, a protected
  branch or a sign-in problem. A GitHub host mismatch now points you to the
  remote or host setting to check.
- `temrax verify run` and `temrax slot run` explain a wait for a slot after
  three seconds. Brief waits stay quiet.
- `temrax review run` and `temrax observe` tell you when a stored record
  requires a newer reader. If collection is still running, the terminal tells
  you when to try `temrax observe` again.
- `temrax ui` separates comparisons by review level, keeps shared work
  together and shows how many deliveries contributed to a time comparison.
  The first visit also gives more guidance when the page has no data.
- The guides cover common setup and delivery stops, rechecks and installation
  requirements. The issue forms ask for tool versions and redacted diagnostics.

### Packages

All 25 published packages move together on 2026-12-30. To update from 1.4.1, install
`temrax@1.5.0` in the same place. Keep your configuration and local records.

### Guarantees

**Setup, test results and reporting (mechanics)**

- `temrax verify check` reads the working-tree configuration and uses the
  supervised test runner. It writes no reusable delivery evidence. A tracked
  or staged report blocks the affected command before cleanup. An unconfirmed
  process exit or failed slot release blocks a successful result.
- A non-zero command exit cannot give a passing setup check. A report that
  identifies failing tests still shows those failures when another required
  report is missing.
- Go test attributes carry metadata. An attribute cannot turn a failed or
  unfinished test into a passing one.
- If recorded usage has no price, the cost page keeps known amounts visible
  and omits the cost ranking and numeric cost difference. Adding a price
  cannot assign shared work to a single setup. Comparisons require matching
  recorded review levels.

The [stable interfaces](docs/delivery/compatibility.md) keep their meaning (text rule).

### Non-promises

The setup check covers the selected commands. It cannot tell you whether
the configuration includes every suite in your project. A suggested command
may need local tools, dependencies or a running service. Use
`temrax verify run` or `temrax deliver` for delivery evidence.

### Qualified environments

Node.js 24.x from 24.12.0 and 26.x. Delivery requires Git 2.38 or later, or 2.41
when line endings differ between the checkout and the commit. Other Git servers
use HTTPS or SSH.

### Gaps

See [known limits](docs/delivery/gaps.md).

## 1.4.1

- On Windows, two `temrax observe` runs can start together. One can report
  `busy` while the other finishes and saves its results.
- When setup has more skipped tests than it can list, it shows more of the
  affected technologies before repeating one.
- In Windows administrator terminals, verification prepares the new job
  folder for your account. An empty folder left by a failed setup could
  previously block the next attempt.
- On GitLab, Gitea and other supported Git servers, `temrax observe --fetch`
  can fetch the main branch over HTTPS or SSH.
- The cost page separates work in sessions marked for several projects.
  Responses it cannot assign are reported separately without a charge.

### Packages

All 25 published packages move together on 2026-12-29. To update from 1.4.0, install
`temrax@1.4.1` in the same place. Keep your configuration and local records.
Setup leaves existing commands in place. To replace a mistaken test command,
move `temrax.config.json` to a safe place, run `temrax init` again and restore
any custom settings from the saved copy.

### Guarantees

**Verification, delivery and observation (mechanics)**

- When two observation reports share a timestamp, Temrax writes the second
  report to a separate file. Releasing an old collector lock leaves a new
  collector's lock in place.
- Setup distinguishes helper files from tests in more projects. It recognises
  additional Go build tags and Maven suite filters. It uses Hatch when the
  default environment declares pytest and flags Playwright suites that need
  a separately started server in more configurations.
- Outside GitHub, setup names the branch if it can read the remote tip and
  the local tip differs. Setup, verification and delivery make it easier to
  spot links in submodules that point outside the project. When setup rejects
  a nested JavaScript test command, it shows which scripts called it.
- When the Windows helper folder fails its ownership or access check, Temrax
  names that folder. The [planning guide](docs/delivery/plan-a-larger-request.md)
  shows how to divide a larger request into changes that can ship separately.
- On other Git servers, delivery can recognise a concurrent push when a
  rejected update and a second check both show that the main branch moved.
  The message tells you how to update your branch and try again.
- If preparing a new empty job folder fails before reservation, Temrax tries
  to remove it. Existing unsafe folders and jobs with an uncertain end still
  block reuse. An adapter error during planning points to the failed step.
- For older direct deliveries outside GitHub, Temrax explains when a missing
  merge decision prevents counting. It can count new deliveries normally.
- After you merge the main branch into a topic and deliver by fast-forward,
  the cost page uses the correct changes for both adjacent deliveries.
  It also shows a minimum count of direct commits on the main branch since
  the first recorded delivery.

The [stable interfaces](docs/delivery/compatibility.md) keep their meaning (text rule).

### Non-promises

A busy collector can still ask you to try again. Cost estimates depend on the
session data and project marks available on this computer.

Temrax uses the local Git history to identify direct commits. A direct commit
whose title looks like a pull request, such as `Fix the cache (#27)`, is
not counted as a direct commit.

### Qualified environments

Node.js 24.x from 24.12.0 and 26.x. Delivery requires Git 2.38 or later, or 2.41
when line endings differ between the checkout and the commit. Other Git servers
use HTTPS or SSH.

### Gaps

An incomplete history can leave a delivery or its cost out of a report.
See [known limits](docs/delivery/gaps.md).

## 1.4.0

- In projects with a long history, Temrax can skip repeated work when it starts
  a job or collects test results for the cost page.
- On a busy Windows computer, the first verification could stop when a helper
  took more than five seconds to start. It now has 15 seconds.
- When a build stops before tests run, the first sentence says so. If a local
  Git path is the delivery target, the message explains how to verify locally
  or use an HTTPS or SSH address for delivery.

### Packages

All 25 published packages move together on 2026-12-29. To update from 1.3.0, install
`temrax@1.4.0` in the same place. Keep your configuration and local records.

### Guarantees

**Verification, delivery and observation (mechanics)**

- Temrax reads stored decisions in larger batches and still checks earlier
  entries before adding a decision. Within one command it can reuse the contents
  of files already checked in a pinned submodule. Local changes and untracked
  files still stop verification.
- With a confirmed earlier store tip, the queue can check the history since that
  point. It still reads the records at the current tip. If a read of a GitHub
  Actions result fails temporarily, the queue can retry up to twice within its
  deadline. Invalid results still stop the check.
- With enough timing data, the queue can divide a Node test suite across workers
  even when it grows from 1,000 to 1,001 files.
- For a new job without a request ID, Temrax checks the sequence of jobs and
  reads the latest request. With a supplied ID it still checks earlier requests.
- On repeat runs, `temrax observe` and `temrax ui` can skip unchanged verification
  results they already recorded. When a Git read times out, the cost page
  identifies gaps in the history of delivery decisions or process changes.
- Temrax can read version 5 review verdicts with shared file lists. It still
  writes version 4. Adding the reader first lets a later release write version 5
  without shutting out colleagues who are still on 1.4.0.

**Planning (text rule)**

SPEC keeps separate session instructions out of saved requirements. DEFINE
chooses routine details and asks about decisions that need the owner.

The [stable interfaces](docs/delivery/compatibility.md) keep their meaning (text rule).

### Non-promises

A check can still take longer as a project grows. Cost estimates use list
prices and the session data available on this computer.

### Qualified environments

Node.js 24.x from 24.12.0 and 26.x. Delivery requires Git 2.38 or later, or 2.41
when line endings differ between the checkout and the commit. Other Git servers
use HTTPS or SSH.

### Gaps

An incomplete history can leave a delivery or its cost out of a report.
See [known limits](docs/delivery/gaps.md).

## 1.3.0

- On GitLab, Bitbucket and other supported Git servers, 1.2.0 could deliver a change
  yet show no delivery or cost. In the same clone, run `git fetch origin` and
  `temrax observe`. In `temrax ui` the commit identifies the change and the cost
  includes work from matching sessions.
- On GitHub.com, 1.2.0 could stop when `main` advanced after you opened a pull
  request and GitHub still showed its old base. For eligible independent edits,
  `temrax deliver` can now fetch the update, test the combined change and deliver
  it in one run. This needs a clean single-user checkout, one installed npm
  project with a single Vitest suite and an unprotected main branch without
  required approvers or a merge queue.
- On your own Git server, 1.2.0 rejected short SSH addresses with an absolute
  path. You can now deliver to an address such as `git@host:/srv/git/project.git`.

### Packages

All 25 published packages move together on 2026-12-28. To update from 1.2.0, install
`temrax@1.3.0` in the same place. Keep your configuration and existing local records.

### Guarantees

**Delivery and verification (mechanics)**

- Temrax records a direct Git delivery locally after the server confirms the
  verified commit on the default branch. The decision names the host, port,
  project, branch, base, head, tree and verification result.
- In a clone with a known `origin/HEAD`, you can run `temrax verify plan` and
  `temrax verify run` without options. If the base cannot be resolved, set
  `origin/HEAD` or pass `--repository` and `--base`.
- Verification and direct delivery for one user can use initialized, clean
  submodules when their pinned commits stay unchanged. Temrax reads their
  objects locally. Pushing the change still needs a connection to the server.
- For configured test commands, the JSON answer can show the first lines of a
  reported failure alongside the test name in `commands[].reasons`. The built-in
  Vitest and pytest runners still list failed tests without those message lines.
- Observation reads commit ancestry in batches. Preparing a review reads fewer
  earlier records when they are unrelated to the change.

**Measured on Windows**

In one run per version on one computer, matching costs to 900 branch commits
took 0.71 seconds, down from 52.2 seconds in 1.2.0. The preliminary gate and
review status together took 23.5 seconds, down from 56.4 seconds on a project
with many earlier review rounds.

The [stable interfaces](docs/delivery/compatibility.md) keep their meaning (text rule).

### Non-promises

Direct delivery requires permission to update the default branch. It does not
check server CI, pull requests or approvals. Teams, required review or QA,
approvers and merge queues still need GitHub.
Cost estimates use list prices and the session data available on this computer.

### Qualified environments

Node.js 24.x from 24.12.0 and 26.x. Delivery requires Git 2.38 or later, or 2.41
when line endings differ between the checkout and the commit. Other Git servers
use HTTPS or SSH.

### Gaps

- Direct deliveries made with 1.2.0 cannot be recovered from verification alone
  because the same result can precede a manual push.
- A missing local decision leaves a confirmed push out of the cost history.

## 1.2.0

You can now use Temrax on your own Git server. If you work alone on GitLab, Bitbucket,
Gitea or another supported HTTPS or SSH host, you can set up your project, deliver a
change and see what it cost without the GitHub CLI.

On GitHub.com, someone may have changed `main` while you were working. In a small npm
project with a single Vitest suite, `temrax deliver` can now take in an independent
change, test the combined result and push your branch when the checks pass.

### Packages

All 25 packages move together on 2026-12-28. To update from 1.1.0, install
`temrax@1.2.0` in the same place. Keep your configuration and delivery history.
The npm package page now links to the project and its issue tracker.

### Guarantees

**Delivery (mechanics)**

- On other supported Git servers, push your branch first. In a clean checkout,
  `temrax deliver` verifies that commit. It asks Git to advance the default branch
  directly to that commit only from the exact base it checked, then checks the result.
- On GitHub.com, Temrax can take in a newer `main` once. This covers independent edits
  to existing JavaScript or TypeScript files under `src/` and existing Markdown files
  under `docs/`. It requires
  an unprotected default branch in single-user mode without approvers or a merge queue.
  If tests fail, the merge may remain on your local branch.
- Without a terminal, `temrax verify run` and `temrax deliver` report progress on
  standard error at the start and every 55 seconds while you wait. When uncommitted
  changes block you, the message points to `git status`.
- In Rust, changes to modules reached through grouped imports or module attributes
  can require a new review.

**Setup and tests (mechanics)**

- When a JavaScript project runs lint and then calls a separate test script, Temrax
  can give the report options to the inner script. Setup tells you when it leaves
  lint out. Run lint separately if you need it.
- For one recognized negative pytest marker such as `-m "not slow"` in unchanged
  settings, Temrax checks the selected tests against the list it collected. Selected
  and deselected cases must add up to the total.
- Setup avoids counting the same tests in subprojects or the same Bazel targets
  twice. Setup advice now accounts for accepted Python environments that use a
  link to the interpreter.
- When Temrax recognizes a sandbox refusal on macOS or Linux, it names the
  blocked command. You can keep verification records in place. On macOS, launch
  advice also covers executables built for a different processor.

**Cost and time (mechanics)**

- When GitHub takes your branch as it stands, Temrax uses the recorded merge time
  where available. Work up to that point counts once.
- Concurrent observations preserve the link between a refused change and its pull
  request. Missing information about who worked on a change stays unknown.
- Verification starts fewer processes and reports read fewer files. Windows
  continues to check folder permissions afresh.
- Temrax now reads Git references together when identifying a GitHub project.
  In a Windows comparison before and after that change, a repeat `init` went from
  1.45 to 0.72 seconds, `observe` from 1.91 to 1.19 seconds and `review status` from
  0.89 to 0.16 seconds. These times describe individual calls on one machine.

The [stable interfaces](docs/delivery/compatibility.md) keep their meaning (text rule).

### Non-promises

Direct Git delivery requires permission to advance the default branch. It does not open
or check merge requests, read server CI results or collect approvals. Team mode,
required review or QA, approvers and merge queues still need GitHub.

Temrax sees only the tests your commands run. Cost estimates use list prices.

### Qualified environments

Node.js 24.x from 24.12.0 and 26.x. Delivery needs Git 2.38 or later, or Git 2.41
when the checkout and the commit use different line endings. Direct delivery to
other Git servers uses HTTPS or SSH.

### Gaps

- A link to a pull request lost by an earlier observation cannot be restored from
  the journal alone. Without a recorded merge time, the time remains an estimate.
- Unusual project layouts and test wrappers may still need a command of your own.
  Rust documentation tests need a separate run.
- The [other limits](docs/delivery/gaps.md) still apply.

## 1.1.0

Temrax is no longer limited to Node.js and Python. In any language you can name the command that runs your tests and writes a JUnit XML or TRX report. `temrax init` often writes that command for the common build tools. A blocked verification reports the reason. After a delivery you can see an estimate of what the change cost.

Keep the configuration of a project set up with 1.0.0. Run `temrax init` once more to add the commands for your agent. The steps stand under Packages.

### Packages

All 25 packages move together on 2026-12-27. The price catalog adds one Google model, whose calls had an unknown cost until now.

**Windows upgrade note:** On Windows, if an older version of Temrax reports `occupied` during a review, a QA run or `temrax route` after a newer version has run, update every installation of Temrax on that computer.

**Updating from 1.0.0**

Update the `temrax` package to `1.1.0`. Keep your configuration and open pull requests.

1. Run `temrax doctor` to check your computer. Then run `temrax init` once on your default branch, so that Temrax renews its section in `AGENTS.md` and installs the commands for your agent, and commit those files.
2. Go on delivering open and new pull requests with `temrax deliver`. An open one may have to take in the default branch first, and the answer says so. The first delivery tests the change afresh, because runs of 1.0.0 are not reused. For a readable failure report, Temrax names up to 20 failed tests and points to the report.
3. Run `git fetch`, then `temrax observe` or `temrax ui` in the project folder to see your cost and your history. Your earlier deliveries from this checkout appear by themselves.
4. When you want another model to review each change before the merge, run `temrax agents` to see your setup and `temrax agents apply --setup review --writers <client>` to turn review on. Then bring `temrax.config.json` to your default branch. From then on `temrax deliver` tells you to run `temrax review run` first. After the approval run `temrax deliver` again.

None of these steps asks you to change `schemaVersion` by hand.

To go back to `1.0.0`, install `temrax@1.0.0`. A verification-only project with configuration version 7 can still deliver. If you turned review on, or if your configuration has version 10 (test commands of your own, the collection switched off), put your `temrax.config.json` of 1.0.0 back on the default branch, so that 1.0.0 can merge again. Version 1.0.0 lacks `temrax ui`, `temrax agents`, `temrax review run` without options, the new failure details, and `temrax observe` without options. Your Git history and the setup files stay. On Windows 1.0.0 cannot read the job folder that 1.1.0 used last. Before you run a review or a QA plan with 1.0.0 again, wait until no job runs and move `git` and `native` in `.temrax/state/slots` of your home folder aside.

In detail:

- Open approvals for Go, Java, Kotlin or Rust changes may need one new review after the update when the reviewer now sees additional direct imports in the content key.
- Check the selected version with `npx temrax --version`. To request this release explicitly, use `npx temrax@1.1.0`.
- Run `temrax init` again and review the changes before committing. It installs missing agent commands and renews a recognised Temrax section in `AGENTS.md` in place. Review the listed files, including any new `.gitignore` rules. Setup can add a `GEMINI.md` import for Gemini CLI. An untouched Java default from 1.0.0 can move to version 10 with test commands. A section you edited stays in place and stops setup with `init_conflict`. Existing custom test commands stay in place.
- Check `schemaVersion` in `temrax.config.json`. Both versions read 7. Use Temrax 1.1.0 for version 10, which supports project test commands. With 10, Temrax 1.0.0 can report `base_changed` on delivery or `stack_unknown` or `init_conflict` at setup.
- To disable collection after delivery, set `"schemaVersion"` to 10 and add `"observation": { "collectAfterDelivery": false }`.
- Changed answers of experimental commands: `temrax observe` names a change by the number of its pull request and counts it as verified when everything the project requires has passed. With `--delivery-pattern` you keep your own names. `temrax verify run` without a change ends with `no_change` and exit code 1.

### Guarantees

**Any language**

- A project names its own test commands in `evidence.stack.commands`. Temrax takes them from the base commit and runs the selected commands in order until one fails or the set is complete, unless it can reuse a matching pass. It reads their JUnit XML, TRX, `jest-json`, `rspec-json` or Go reports. A command that ends red, a required report that is missing or a run without a passed case never counts as green (mechanics).
- In the usual project layouts `temrax init` writes the commands for Java and Kotlin (Maven, Gradle, with the unit tests of Android and Kotlin Multiplatform that run on the computer), .NET (xUnit, NUnit, MSTest in C#, F# and Visual Basic), C and C++ (CMake with CTest), PHP (PHPUnit, Pest), Go, Rust (`cargo-nextest`), Scala (sbt), Swift packages and for Jest, Mocha, Yarn and Bun. Setup can combine supported languages in one repository. Setup can skip a side project and list it under `notRun` when it covers at least as many test files as it skips. For Dart, Flutter and Elixir, supply the test command yourself (mechanics).
- Setup recognises Python projects using uv or Poetry and Ruby projects using Bundler and RSpec. For supported unittest projects without pytest, setup adds `.config/temrax-unittest.py` to report the individual cases in JUnit XML. RSpec uses its built-in JSON formatter (mechanics).
- In a JavaScript project `temrax init` sets up each test script, test runner and Vitest project it recognizes, or names it as not run. It follows pnpm scripts that call others by a pattern, omits `--silent` on file-reporting commands so package-manager errors stay visible, adds `DOCKER_HOST` for Testcontainers, and sets up the unit tests of a Vitest project that has browser tests beside them. JavaScript folders without tests are named (mechanics). Scripts whose name says nothing about tests can stay unseen. Bun workspace members run in their own working directory (mechanics).
- Generated commands suppress automatic version downloads with standalone pnpm 10. For offline use with pnpm 11, install the matching pnpm version or set `pnpm_config_pm_on_fail=ignore` (mechanics).
- .NET Framework 4.6.2 to 4.8.1 in SDK-style projects on Windows (including dotted targets and MSBuild `IsOSPlatform` conditions), with per-project `dotnet restore` setup notes (mechanics).
- Setup gives Windows vcpkg advice for CMake projects with `vcpkg.json` and `CMakePresets.json`, and test script examples for Meson. Java, Kotlin, Android, JavaScript and Go setups forward `DOCKER_HOST` for detected Testcontainers or Dockertest dependencies (mechanics). Swift CMake projects choose Ninja when no generator is given, and mixed Swift Package Manager plus `include(CTest)` projects without registered CTest cases keep SwiftPM with a note (mechanics).
- `temrax init` reports detected gaps in Maven and Gradle test coverage and can split Gradle tasks whose XML reports would collide (mechanics).
- Use `paths` to assign files or folders to test commands. The protected base determines which commands apply, including both sides of a rename. Commands with no list or with `"paths": "repository"` always run. An unowned path, a changed declared wrapper or a changed configuration selects all commands. A partial run cannot advance the repository-wide marker. The gate independently checks the selection and rejects missing commands (mechanics).
- `temrax init` shows up to 20 entries across `notCovered` and `notRun`. Use `--json` for the full lists (mechanics).
- The default branch need not be called `main`. Temrax asks GitHub for its name at the start of a delivery and once more before the merge. Use up to 255 ASCII letters, digits, dots, underscores, hyphens or slashes. Temrax rejects `..` and empty path segments with `branch_unsupported` (mechanics).
- One user can work with a repository on `*.ghe.com` or on GitHub Enterprise Server 3.21 and newer. The configuration of the default branch names the host, and `origin` has to match it (mechanics). Built against recorded answers, not yet proven on a real server.
- Verification accepts exact Windows symlink stubs, long paths where Windows and Git allow them, and the `lfs.repositoryformatversion` setting. Folders containing only files ignored by committed rules no longer make the checkout dirty (mechanics).

**Setting up**

- `temrax init` adds its entries to an existing `.claude/settings.json` and leaves everything else as it is. Where it cannot, it names them under `addByHand`. It also works when `AGENTS.md` and `CLAUDE.md` are one file under two names. It preserves recognised Markdown licence headers and consistent line endings (mechanics).
- `temrax init` installs three commands for the agent: `temrax-spec`, `temrax-define` and `temrax-ship`. They are marked so that Claude Code, Codex and Antigravity start them only when you call them (mechanics). What the agent does with them follows their text (text rule).
- A `test` script that is exactly `node --test` is verified, and Vitest 4.1 and newer works with `test.each` (mechanics).
- Matching the path in a TypeScript `extends` entry takes time proportional to its length (mechanics).
- `temrax init` adds missing `.gitignore` entries for self-hiding tool folders such as `.pytest_cache/` and `.venv/`. It also covers `**/.claude/settings.local.json` and reports unknown self-hiding folders under `open`. It warns when Git ignores setup files (mechanics).
- External PEP 405 environments can use interpreter links. A project environment must be active or uniquely detected. It must be untracked and ignored by a committed `.gitignore`. Its `pyvenv.cfg` home and any interpreter link must resolve outside the checkout. TRX reports count MSTest data rows in `InnerResults`. Configurations accept up to 64 test commands (mechanics).
- On Windows, Temrax also finds Git installed without administrator rights in the Windows account folder (`AppData\Local\Programs\Git` and `scoop\apps\git\current`), and delivery distinguishes proxy HTTP 407 (`HTTPS_PROXY`), SAML/SSO HTTP 403 (`gh repo view`) and GitHub rate limits (mechanics).
- The installed instructions tell agents to put worktrees beside the project folder and to open a ready pull request where GitHub has no drafts (text rule). On Windows, `temrax init` warns when tracked `mvnw` or `gradlew` wrappers lack the executable bit (`100644`), and a newer `schemaVersion` advises upgrading Temrax (mechanics).
- When a tool works in your shell (such as via `nvm`, `pyenv` or Homebrew on macOS) but not in Temrax, the hint tells you to start Temrax with the same `PATH` (mechanics).
- Empty build folders no longer block verification (mechanics).
- [When the first check stops](docs/delivery/first-check.md) explains ten first-run problems. [Remove Temrax](docs/delivery/remove.md) covers Linux and Windows.

**Delivering**

- For a readable failure report, Temrax names up to 20 failed tests and points to the report. Temrax keeps up to the last MiB of output from a failed project test command. A retry replaces the earlier output.
- Several checkouts can verify at the same time on one computer (mechanics).
- `temrax qa` and reviews with Claude on a subscription can run without `router.maxBudgetUsd`. The default stop policy requires a budget for paid API calls (mechanics).
- A default branch with rules works. Where they let Temrax move the branch, it merges as before. Elsewhere it tests and judges the change, merges nothing and answers `verified`. Where available, the suggested command pins the head of the pull request. The base may still move and GitHub may create a new commit (mechanics).
- A review that asked for changes can run again after a correction in any file of the pull request, as long as a round is left (mechanics).
- A QA plan can survive an unrelated edit on the default branch. Changes to a file under assessment, a direct dependency, the order or the applicable QA settings can require a new plan. The gate checks validity again before delivery (mechanics).
- For ordinary version 4 approvals, an unrelated base edit to an unprotected import can leave the approval valid (mechanics).
- An unchanged delivery reuses its passing run also when several test commands write files that Git ignores, if each passed at its first attempt and nothing changed in between (mechanics).
- `temrax deliver` supports a GitHub merge queue, also in a project with its own test command (tried with a stand-in for GitHub, not yet with a real queue). It puts nothing there without a passing run (mechanics).
- The Windows package no longer carries OpenSSL and SQLite. Temrax used neither (mechanics).
- On Windows the helper is put in place while a virus scanner holds its new files for a moment. When the files stay held, the refusal names the folder (mechanics).
- Git, GitHub CLI and the other programs that Temrax itself looks up are never taken from the project folder. Your test commands still use the tools of your project (mechanics).

**Agents and reviews**

- `temrax agents` shows who reviews whom, with which model and effort, and what would stop a review. `temrax agents apply` turns review and QA on with one command (mechanics).
- Claude Code, Codex and Antigravity get an empty folder of their own for temporary files in each review and QA plan. Only a client in WSL keeps the one of its Linux system. The reading test before a review asks for one more file, below the folder for temporary files that the user has (mechanics).
- `temrax keys set <vendor>` accepts an Anthropic, Google or OpenAI API key through hidden terminal input. Temrax checks the key with the vendor before saving it privately. `temrax keys` lists available keys without showing their values. Unknown `TEMRAX_` names in the shared file are skipped (mechanics).
- With review enabled, `temrax review run` and `temrax review status` can find the reviewer and pull request from the checkout of a pushed branch. The pull request supplies the order. Declare any authors missing from the local session history (mechanics).
- When a delivery waits for a review or a QA plan, the answer names the one line to type. An unknown option brings up the accepted options (mechanics).
- On macOS a review no longer stops because a folder that nobody touched seemed changed (mechanics).
- A review over the OpenAI API no longer has a shorter time limit of its own. The limit of its job counts, `router.timeoutMs` (mechanics).
- Temrax streams Git objects and bounds the files it prepares for reviews and QA in large repositories.
- Configuration version 10 accepts up to 50 review rounds. Version 9 keeps its limit of 10 (mechanics).
- `temrax image check` asks a model whether pictures show what you expect. Its answer is evidence for that question only and never replaces a test (mechanics).

**Cost and time**

- `temrax observe` runs without options and ends with the cost per verified outcome, an estimate at API list prices. Its data stay in your own `.temrax` folder, unless you name another. Reviews and QA plans count by themselves where their records are on this computer. What is unknown is called unknown (mechanics).
- `temrax ui` shows the same figures on one local page. It loads nothing from the network (mechanics).
- With the names of the GitHub repository and the pull request, `temrax observe` also reads the times in CI and in the merge queue. Times that GitHub does not give stay unknown (mechanics).
- After a delivery decision, Temrax normally collects cost and time locally in the background. Antigravity agents get instructions to collect separately. Collection can ask GitHub for merge times and never decides the delivery. After a fetch times out, the collector waits at most another five seconds for cleanup. In version 10, `"observation": { "collectAfterDelivery": false }` switches it off (mechanics).
- The working and waiting time of an author is measured without a hook, for Claude Code and Codex, where their session belongs to the change. Tokens of Antigravity count as well (mechanics).
- When a session also worked on something else before the branch of its change existed, that earlier work counts for no change, and `temrax ui` names the amount. It counts when the session named the pull request (mechanics). Amounts of sessions that ran before the update to 1.1.0 can change.
- What planning cost counts for the pull request it was done for (mechanics), when the agent names that pull request as its instructions say (text rule).
- The upgrade keeps earlier priced entries that Temrax can match to the same delivery under its new default name (mechanics).
- For manual GitHub merges, Temrax credits time and cost where local records identify the work and its author (mechanics).
- Strict Codex CLI profiles can require a fresh read-access check after the update (mechanics).

`init` and `deliver` without flags and the other [stable interfaces](docs/delivery/compatibility.md) keep their meaning (text rule).

### Non-promises

By default a change runs all configured test commands, one after the other until one is red. Only a passing run of exactly the same state is reused. Tests that no command starts stay unseen. `temrax init` names those it recognizes and can miss some. A project can name the folders of its test commands. It owns that list, and a folder it forgets can leave a failure unseen.

Some projects need manual setup. In our Linux trial, 100 of 137 projects showed a command starting. We inferred three further starts from timeouts. In all, 57 reached a build or test tool and 17 passed.

Temrax installs no language tools or test libraries. It checks the command’s exit status and test report. New single-user projects require verification and the gate. Review is optional. The other non-promises of [1.0.0](#100) stay.

The cost is an estimate from the records of the clients, never an invoice.

### Qualified environments

Node.js 24.x from 24.12.0 and 26.x. Delivery needs Git 2.38 or later. Checkouts with different line endings from the commit need Git 2.41. The installation runs with an agent in [1.0.0](#100) used 0.10.x. A packed preview updated a Vitest project from 1.0.0 on hosted Windows, Linux and macOS. Scripted deliveries merged on hosted Linux arm64 and in Ubuntu, Debian, Fedora and Alpine containers. In our Linux trial, 100 of 137 projects showed a command starting. We inferred three further starts from timeouts. In all, 57 reached a build or test tool and 17 passed. On hosted Apple Silicon macOS, 11 of 20 projects started a command against 15 of the same 20 on Linux. Installing Go, PHP and `uv` closed the gap.

We merged changes on GitHub in small projects with Java, Kotlin, C#, Go, Rust, C++, PHP, Scala and Swift. We tested plain C, F# and Visual Basic through verification and checked only setup for Dart, Flutter and Elixir.

### Gaps

- In a merge queue, use your own CI for project test commands. We tested `temrax deliver` with a stand-in for GitHub. A live queue trial remains open.
- C and C++ on Windows: a build with the Microsoft compiler can seem to hang after it has ended unless one switch is set. The [C++ page](docs/technologies/cpp.md) names it.
- Tests on an Android device and targets of Kotlin Multiplatform other than the JVM are not set up. Setup names those it finds. Rust's documentation tests need a separate run.
- **GitHub only:** Temrax 1.1.0 works only with GitHub repositories (`github.com`, plus single-user `*.ghe.com` and GitHub Enterprise Server 3.21+ verified against recorded answers, not yet on a real Enterprise server).
- **Git submodules:** verification refuses repositories with Git submodules early by name (`unsupported_submodule`). Repositories whose own Git configuration sets Git LFS filters are also refused.
- **Linked worktree inside an ignored folder:** Vitest and Jest count tests in a linked worktree placed inside an ignored folder of the checkout (such as `.worktrees/`, `worktrees/` or `.claude/worktrees/`), and `node --test` does the same in an ignored folder without a leading dot, so a commit without tests of its own can look green. Put worktrees beside the project folder (`git worktree add ../<name> -b <branch>`).
- Saved results and retained command output in your `.temrax` folder can contain private data.

Still open: deliveries with an agent on macOS and on native Linux, a run on a private Mac, and a live merge in team mode. See [documented gaps](docs/delivery/gaps.md).

## 1.0.0

The first stable release. Set a project up once with `temrax init`. After that your coding agent
delivers a ready pull request with `temrax deliver`: Temrax runs the project's tests on the pushed
commit, checks the result at the gate and merges the change, or says why it did not. A project set
up with 0.10.x needs no configuration change.

### Packages

All 25 packages move together on 2026-12-22. The price catalog adds two current Claude models,
whose calls had an unknown cost until now.

### Guarantees

A delivery merges only when the required evidence matches the exact commit and proposed merge
(mechanics).

A passing run is reused only while its tree, contract, plan, inputs, tools and environment still
match. The current inputs are now compared with those recorded right after the command, so a test
runner that rewrites its own ignored cache no longer forces a second run. What a test step wrote
into its private report folder counts by its stored records, so the second report of the Vitest
step no longer forces one either. Several project test commands can each write ignored files
when each passes on its first attempt and their recorded inputs match between commands.
For other plans only the first step may change its inputs (mechanics).

A required review meets the family policy that the protected base sets for its role. Under
`other-family` the reviewer's family differs from every author's. In the explicit single-family mode
another model of the authors' family can count, and the gate discloses a same-family review. The
policies `other-model` and `any` can admit a reviewer of the same family without that disclosure
(mechanics).

`temrax review run` adds the answer format to the reviewer's prompt. A job without
`router.timeoutMs` now ends after 30 minutes instead of 60 seconds (mechanics). The
[CLI manual](packages/cli/README.md#turn-on-review) shows how one user turns review on.

`init` and `deliver` without flags and the other
[stable interfaces](docs/delivery/compatibility.md) keep their meaning across 1.x (text rule).

### Non-promises

New single-user projects require verification and the gate, not a review. Temrax does not promise
byte-exact evidence, defect-free changes, full regression or cross-browser testing on every
delivery, isolation outside the qualified environments, that an agent follows instructions, or
better quality, time or cost. Experimental commands, `review run` among them, can change between
minor releases.

### Qualified environments

Node.js 24.x from 24.12.0 and 26.x. Installation runs with 0.10.x releases cover Windows 11 x64
with Smart App Control on and WSL2 x64 with Windows interop disabled. CI covers process handling on
Windows Server 2025 and Linux x64. macOS is supported on hosted evidence from 0.10.x releases and is
not yet qualified: a scripted delivery on macOS 26 and 27 and a product check on macOS 26 and 15, all
with administrator accounts and system integrity protection off. No release names Windows or macOS
qualified for normal installation before signed helpers ship. See the
[measurements](docs/delivery/guarantees.md#installation-runs).

### Gaps

A delivery on a private Mac with a standard account and system integrity protection on is still
open, as is the macOS background notice. Agents do not reliably stop on a refusal: in three of four
refusals on earlier releases they changed the project and delivered again. A team merge through a
GitHub App is not yet proven live. Native Linux has no installation run, Linux arm64 and containers
are not qualified, Intel Macs are best effort and Windows on arm64 is unsupported. `init` and
`deliver` find GitHub CLI only in its usual folders. The effect on delivery quality, time and cost
is not measured. See [all gaps](docs/delivery/gaps.md).

## 0.10.6

### Packages

All 25 packages move together on 2026-12-21.

### Guarantees

In the same repository, `deliver` can skip test discovery and execution
when a passing run covers the same tree and contract and its plan, inputs,
environment and receipts still match. An unrelated base advance can land
on unprotected GitHub main without a queue if it has no test impact and
GitHub confirms the exact merge tree and parents (mechanics).

Reviews remain valid across commits with unchanged review inputs. Rounds
count changes to the reviewed files. A listed approver can authorize one
extra check after the limit. Planning rejects mixed rule and product
changes early (mechanics).

### Qualified environments

Node.js 24.x from 24.12.0 and 26.x. Process evidence covers Windows 11 and
Server 2025 x64, Linux x64 in CI and WSL2 x64 without Windows interop.

### Non-promises

The server verifies independently. Publication still checks the exact base,
head and proposed merge tree.

### Gaps

The Windows client trials used 0.10.4. A full macOS delivery as a standard
user remains unverified.

## 0.10.5

### Packages

All 25 packages move together on 2026-12-21.

### Guarantees

For a single user, the instructions from `init` treat a setup or delivery
request as permission for those steps.
Run `deliver` first and request a missing review only on `assignment_missing`
(text rule). The CLI now explains how to select GitHub when a checkout fails
the local adapter's bare repository check (mechanics). In `temrax/temrax`, the single-user
gate skips review and QA for a reproducible patch version update alone.
Any other edit retains the usual checks (mechanics).

### Qualified environments

Node.js 24.x from 24.12.0 and 26.x. Process evidence covers Windows 11 and
Server 2025 x64, Linux x64 in CI and WSL2 x64 without Windows interop.

### Non-promises

Client permissions and branch protections still apply. Setup instructions
cannot grant a client more access.

### Gaps

The Windows client trials used 0.10.4. A full macOS delivery as a standard
user remains unverified.

## 0.10.4

Use `temrax --version` to check which version you are running. If you mistype
a command, the CLI points you to `temrax --help`. On Windows, a file with both
LF and CRLF can now pass verification when Git would commit the same content.
[PR 453](https://github.com/temrax/temrax/pull/453) and
[PR 454](https://github.com/temrax/temrax/pull/454) are the only product
changes since [0.10.3](#0103).

### Packages

The same 25 packages move to 0.10.4 together. No external dependency changes.

### Guarantees

<!-- prettier-ignore -->
| Guarantee | Kind | Evidence |
| --- | --- | --- |
| `temrax --version` and `temrax -v` print the installed package version on one line and exit 0. | Mechanics | [CLI tests](packages/cli/test/commands.test.ts) and [packed installation](test/packed-install.test.mjs) |
| A tracked file passes the content check if its bytes match the committed blob directly or after Git's built-in check-in conversion. For mixed LF and CRLF, the result depends on the commit's `text` and `eol` attributes and the effective `core.autocrlf` and `core.eol` settings. | Mechanics | [Checkout tests](packages/verify/test/checkout-eol.test.ts) and [delivery results](packages/cli/test/verify-run.test.ts) |
| Stop on a refusal. Inspect the differences before retrying and keep the project's protections in place. | Text rule | [First pull request](README.md#first-pull-request) |

### Non-promises

Mixed endings can still fail. A remaining LF versus CRLF difference gives
`dirty_tree_line_endings`. An edit, a lone CR, a missing final newline, a
staged change or an untracked file gives `dirty_tree`. Live attributes,
external filters, encoding changes and ident expansion cannot authorize a
different file.

### Qualified environments

- Node.js 24.x from 24.12.0 and 26.x remain supported. The
  [PR workflow](.github/workflows/release-candidate.yml) builds a
  disposable version (`<run ID>.0.0`). Only the candidate and final tag
  runs provide release evidence for 0.10.4. Both require the packed suite
  and the [Windows install check](docs/delivery/releasing.md#windows-install-proof)
  on each Node line.
- Process evidence covers Windows 11 and Server 2025 x64, Linux x64 in CI
  and WSL2 x64 with Windows interop disabled. The [hosted macOS checks](https://github.com/temrax/temrax/actions/runs/50499293024)
  used 0.10.0 with administrator rights, system integrity protection disabled
  and no quarantine attribute on the keeper.

### Gaps

- Client trials on 0.10.4 are pending. The checkout tests cover verification
  only. A first delivery with a desktop client still needs a trial.
- Neither macOS architecture is qualified. Apple Silicon is the target.
  Intel remains best effort. Quarantine handling and the visible background
  notice on a protected desktop remain untested.
- The [other platform, team and review gaps](docs/delivery/gaps.md) still
  apply. The two hand-published macOS packages at 0.10.0 lack provenance.
  Both have trusted publisher records from 0.10.1 through 0.10.3.

## 0.10.3

On Windows, `temrax deliver` could report `dirty_tree` in a clean checkout
because Git had written CRLF instead of LF. Temrax now checks the line endings
Git would write for each tracked file. Keep your normal Git settings.
[PR 450](https://github.com/temrax/temrax/pull/450) is the only product change
since [0.10.2](#0102).

### Packages

The same 25 packages move to 0.10.3 together. No external dependency changes.

### Guarantees

<!-- prettier-ignore -->
| Guarantee | Kind | Evidence |
| --- | --- | --- |
| File contents must match the committed bytes or Git's exact checkout line endings for that path. The check reads the commit's attributes and the effective `core.autocrlf` and `core.eol` settings. It leaves the working files untouched. | Mechanics | [Checkout tests](packages/verify/test/checkout-eol.test.ts) |
| A remaining LF versus CRLF mismatch gives `dirty_tree_line_endings`. A lone CR, a missing final newline, a staged change or an untracked file gives `dirty_tree`. Verification records either refusal as `blocked` with the specific reason. | Mechanics | [CLI results](packages/cli/test/verify-run.test.ts) and [record tests](packages/schema/test/verify-result.test.ts) |
| Stop on a refusal. Inspect the differences before retrying. Keep the project's protections in place. | Text rule | [First pull request](README.md#first-pull-request) |

### Non-promises

The comparison accounts for Git's built-in line ending conversion. Attributes
outside the commit, external filters, encoding changes and ident expansion
cannot authorize different bytes. A clean Git status alone is insufficient.
Readers of stored results should accept [verify-result v2](packages/schema/verify-result-v2.schema.json)
for both tree refusals. Other results still use v1.

### Qualified environments

- The supported Node.js lines remain 24.x from 24.12.0 and 26.x.
  The [PR workflow](.github/workflows/release-candidate.yml) builds a
  disposable version (`<run ID>.0.0`). Only the candidate and final tag
  runs provide release evidence for 0.10.3. Both require the packed suite
  and the [Windows install check](docs/delivery/releasing.md#windows-install-proof)
  on each Node line.
- Process evidence covers Windows 11 and Server 2025 x64, Linux x64 in CI
  and WSL2 x64 with Windows interop disabled. The [hosted macOS checks](https://github.com/temrax/temrax/actions/runs/50499293024)
  used 0.10.0 on administrator accounts with system integrity protection
  disabled and no quarantine attribute on the keeper.

### Gaps

- Client trials on 0.10.3 are pending. The Windows checkout tests cover
  verification. A first delivery with a desktop client still needs a trial
  with the host's default Git settings.
- Neither macOS architecture is qualified. Apple Silicon is the target.
  Intel remains best effort. Quarantine handling and the visible background
  notice on a protected desktop remain untested.
- The [other platform, team and review gaps](docs/delivery/gaps.md) still
  apply. The two hand-published macOS packages at 0.10.0 lack provenance.
  Both have trusted publisher records at 0.10.1 and 0.10.2.

## 0.10.2

[PR 448](https://github.com/temrax/temrax/pull/448) is the only product change
since [0.10.1](#0101). On Windows, another application can give additional
accounts write access to new folders under `%TEMP%`. That could stop
`temrax init` before it wrote any project files. Setup now checks the launcher
in a private work folder under `~/.temrax/state/tmp`, independent of the system
temporary folder. The ownership check still applies.

Run `temrax <command> --help` for usage. For example, `temrax deliver --help`
explains the command without verifying or merging a change.

### Packages

The same 25 packages move to 0.10.2 together. No external dependency changes.

### Guarantees

<!-- prettier-ignore -->
| Guarantee | Kind | Evidence |
| --- | --- | --- |
| The launcher check uses a private work folder. A redirected work root or unsafe write access stops the check. Temrax checks the root again on the next use. | Mechanics | [Folder tests](packages/cli/test/disposable.test.ts) and [diagnostics](packages/cli/test/doctor.test.ts) |
| A known command with only `--help` prints usage without running the command. Unknown commands remain refusals. | Mechanics | [Command tests](packages/cli/test/commands.test.ts) |
| Review the setup files before committing them. Stop on a refusal and keep the project's protections in place. | Text rule | [First delivery](README.md#first-pull-request) |

### Non-promises

A private work folder does not isolate the entire client. The change also
moves scratch work for record fetching, merge preparation, Git index checks
and the macOS supervisor channel. Other tools can still use the system
temporary folder. A green local gate cannot prevent a separate push to
an unprotected branch.

### Qualified environments

- The supported Node.js lines remain 24.x from 24.12.0 and 26.x.
  The [PR workflow](.github/workflows/release-candidate.yml) builds a
  disposable version (`<run ID>.0.0`). Only the candidate and final tag
  runs provide release evidence for 0.10.2. Both require the packed suite
  and the [Windows install check](docs/delivery/releasing.md#windows-install-proof)
  on each Node line.
- Process evidence covers Windows 11 and Server 2025 x64, Linux x64 in CI
  and WSL2 x64 with Windows interop disabled. The [hosted macOS checks](https://github.com/temrax/temrax/actions/runs/50499293024)
  used 0.10.0 on administrator accounts with system integrity protection
  disabled and no quarantine attribute on the keeper.

### Gaps

- Client trials on 0.10.2 are pending. A Windows smoke test does not establish
  that setup and delivery work with a desktop sandbox on a user's machine.
- Neither macOS architecture is qualified. Apple Silicon is the target.
  Intel remains best effort. Quarantine handling and the visible background
  notice on a protected desktop remain untested.
- The [other platform, team and review gaps](docs/delivery/gaps.md) still
  apply. The two hand-published macOS packages at 0.10.0 lack provenance.
  Both have trusted publisher records at 0.10.1.

## 0.10.1

This patch fixes two failures during the first delivery in an existing project.
Temrax now reads test locations from Vitest 5.1.2 and keeps its verification
reports outside the checkout. You can leave the project's ignore rules intact.

### Packages

The same 25 packages as in [0.10.0](#0100) ship together at 0.10.1. The
supervisor selects the optional Windows or macOS keeper for the host and
includes the Linux helpers. The supported Node.js lines are unchanged.

### Guarantees

<!-- prettier-ignore -->
| Guarantee | Kind | Evidence |
| --- | --- | --- |
| On the current default branch of a supported project, setup writes the client instructions even if no client command is on PATH. Successful interactive setup shows the next step. Repeat setup preserves the previous unedited instructions and refuses conflicts. | Mechanics | [Setup](packages/cli/README.md#temrax-init) |
| Vitest locations require a line and a column. Neither changes test identity. Unknown fields still invalidate the listing. | Mechanics | [Listing and report tests](packages/runner-vitest/test/runner.test.ts) |
| Installed test steps keep reports outside the checkout. A dirty tree can still stop verification. | Mechanics | [First verification](packages/cli/test/verify-first.test.ts) |
| New single-user projects require verification and the local gate. Delivery passes the verified revision to the gate. Interrupted verification provides no green result. An active job retains its slot until its end is confirmed. | Mechanics | [Delivery](packages/cli/README.md#temrax-deliver) |
| The CLI withholds a QA plan from a reviewer whose provider lacks access to the required inputs. Editing only the Evidence section of an unambiguous pull request template keeps the order intact. | Mechanics | [CLI checks](packages/cli/README.md#cli-protection-checks) and [plan validity](docs/design/gate.md#the-judgement) |
| The gate discloses a counted same-family review or non-strict read review. A wider read profile requires permission at the base. | Mechanics | [Review limits](docs/delivery/guarantees.md#contracts-and-reviews) |
| Inspect the setup files before committing. Stop on a refusal and preserve the original acceptance criteria. | Text rule | [Delivery instructions](packages/cli/src/procedure.ts) |

### Non-promises

A green local delivery covers the selected checks and revision. It cannot
enforce a protected merge on GitHub or prove that an agent followed instructions.
Neither a process test nor a packaged installation check qualifies a complete
desktop workflow.

### Qualified environments

- Use Node.js 24.x from 24.12.0 or 26.x. Process evidence covers Windows 11 and
  Server 2025 x64, Linux x64 in CI and WSL2 x64 with Windows interop disabled.
  The [release workflow](docs/delivery/releasing.md#workflows) tests the packed
  suite on Node.js 24.12 and 26. Its [Windows installation proof](docs/delivery/releasing.md#windows-install-proof)
  is a smoke test. For [PR 447](https://github.com/temrax/temrax/pull/447), the [candidate workflow](.github/workflows/release-candidate.yml)
  builds a disposable version (`<run ID>.0.0`). Only the candidate and final tag
  runs provide release evidence for 0.10.1. Fresh installation trials measure
  the first verified merge separately.
- The [hosted macOS run](https://github.com/temrax/temrax/actions/runs/50499293024)
  used the published **0.10.0** packages. Apple Silicon on macOS 26 and 15 and
  Intel on macOS 26 each passed first launch and all 18 applicable process checks.
  Each account was an administrator with system integrity protection disabled.
  The keeper had no quarantine attribute. The standalone policy assessment
  rejected it even though the actual launch succeeded.

### Gaps

- Fresh installations of 0.10.1 still need timed deliveries on each client and
  platform. Desktop apps can be absent from the detected command list and can
  prompt for permission. The [assisted trials](docs/delivery/client-runs.md)
  cover earlier builds.
- Apple Silicon is the macOS target. Intel remains best effort. A standard
  account with system integrity protection enabled and the visible background
  notice still need a desktop trial. A logged-in desktop and two undocumented
  kernel interfaces are required.
- Native Linux lacks a live client review. Linux arm64 and containers remain
  unqualified. Windows arm64, WSL1 and WSL2 with interop enabled are unsupported.
  A first live team merge with the app account remains open.
- Windows probes cover specific operations. Interactive apps and
  [Antigravity reads](docs/design/work-path.md#antigravity) have gaps.
  Non-strict review permits reads outside the supplied view.
- Both macOS keeper packages were first published by hand at 0.10.0.
  Those versions lack trusted publisher provenance. Their first trusted
  publication requires [two publisher connections](docs/delivery/releasing.md#publisher-setup).

## 0.10.0

In a single-user GitHub project, run `temrax init` on the current default branch.
The agent runs `temrax deliver` on the ready pull request. Temrax passes the
verification result to the gate without asking the user to copy a digest.

### Packages

All 23 packages from [0.9.0](#090) remain. The optional macOS packages
`@temrax/keeper-darwin-arm64` and `@temrax/keeper-darwin-x64` bring the total to 25.
All ship at 0.10.0. The supervisor includes static Linux executables for x64 and
arm64. A packaged installation on Linux no longer needs a compiler or C headers.

### Breaking changes and migration

- Run [flag-free setup](packages/cli/README.md#temrax-init) from a trusted GitHub
  checkout on the current `main` with one supported stack and a working launcher.
  For an explicit directory use `init --repository`. Existing projects can keep
  their verification and gate commands. To use `deliver`, require both checks
  in the single-user base and keep the tool installation outside the checkout.
- Refresh stored client probes with [doctor](packages/cli/README.md#temrax-doctor).
  Probe criteria version 5 checks both denied targets. On Linux, use the helper
  check instead of relying on compiler and header fields in the doctor report.
- Upgrade readers before adopting [configuration](packages/schema/README.md)
  version 8 for QA or version 9 for budget policy. A project using `qa.required`
  must obtain the matching plan on the draft before building. Keep `stop` for
  budget enforcement. Choosing `warn` allows paid requests above the threshold.
- When tracking review limits, count the first head and each change of head in
  record order. Record numbers still increase on a fresh review of the same head.

### Guarantees

<!-- prettier-ignore -->
| Guarantee | Kind | Evidence |
| --- | --- | --- |
| Flag-free setup checks the stack, current branch and host before writing. A new single-user project requires verification and the local gate. | Mechanics | [Setup](packages/cli/README.md#temrax-init) |
| Delivery requires one ready pull request to the same repository's main branch. The gate receives evidence for the checked head only after required verification passes. | Mechanics | [Delivery](packages/cli/README.md#temrax-deliver) |
| For protected paths the gate checks the required QA plan against the base and the order. | Mechanics | [Planning QA](docs/design/review-command.md#planning-qa) |
| A stale GitHub review can be refreshed on an unchanged head after disjoint base changes. A hidden delta path prevents a shortened review from omitting required changes. | Mechanics | [Review scope](docs/design/review-command.md#rounds-and-the-delta-review) |
| An unknown API price still blocks the job under either project budget policy. | Mechanics | [Budget policy](packages/router/README.md#limits-and-budgets) |
| The supervisor checks the platform helper before use. Cancellation needs confirmation before a replacement can occupy the same slot. | Mechanics | [Supervision](packages/supervisor/README.md) and [slots](packages/slots/README.md) |
| Agents inspect setup changes and follow the expected QA results when writing tests. | Text rule | [Delivery instructions](packages/cli/src/procedure.ts) |

### Non-promises

- A green gate covers the selected checks and revision. It cannot establish the
  quality of an untested behavior or the outcome of a later merge group.
- A budget warning is not a spending cap. API equivalents do not establish the
  amount paid. Client instructions alone cannot enforce file isolation.
- The [compatibility list](docs/delivery/compatibility.md) describes the 1.0
  target. Expert commands remain experimental.

### Qualified environments

- The release targets Node.js 24.x from 24.12.0 and 26.x. Recorded process
  supervision evidence covers Windows 11 and Windows Server 2025 x64, Linux x64
  in CI and WSL2 x64 with Windows interop disabled.
- The [client runs](docs/delivery/client-runs.md) and [Windows writing probes](docs/delivery/router-evidence.md#writing-probes)
  cover the recorded builds, operations and launchers. Google review and
  Antigravity work routes are enabled in this repository.

### Gaps

- Full fresh-host qualification remains open. The [Windows installation proof](docs/delivery/releasing.md#windows-install-proof)
  checks startup and supervision. Linux arm64 and containers lack full evidence.
  Native Linux lacks a live client review. Windows arm64, WSL1 and WSL2 with
  Windows interop enabled are unsupported.
- The [macOS proof](docs/delivery/macos-process-proof.md#limits) covers hosted
  macOS 26 runners. Apple Silicon is the target and Intel is best effort.
  A logged-in desktop and two undocumented kernel interfaces are required.
  The previous major version and a standard account with system integrity
  protection enabled remain untested. Neither architecture is qualified.
- A live team merge remains open. The Windows probes do not establish coverage
  of interactive apps or all [Antigravity reads](docs/design/work-path.md#antigravity).
  Non-strict review can read host files. Use strict confinement for read isolation.
- Both new macOS names require [first publication](docs/delivery/releasing.md#a-release-with-new-names)
  by hand. Those versions lack trusted publisher provenance.

## 0.9.0

A single user can set up a project with `temrax init` and land a verified pull request on
GitHub without a merge queue. Teams still use the queue.

### Packages

The same 23 packages as in [0.8.0](#080) ship together at 0.9.0. The release includes the
`temrax` CLI, `@temrax/router`, their dependencies and the optional Windows x64 keeper.

### Breaking changes and migration

- Replace checks for `command_not_in_phase` on `render` with `unknown_command`. Remove
  `--operation qa` from CLI calls. It now returns `invalid_option`. The router library
  retains its restricted writing operation.
- Call `runEnvironmentProbes(probes, clock)` without a client version table. Remove imports
  of `ClientCapability` and stop reading `qualified` in probe and doctor output. Check the
  [read-profile probe](packages/cli/README.md#temrax-doctor) for the actual launcher.
- Before the first review, supply `--authors` to `review status`. To check a current record,
  use the same authors and selected profile as `review run`. A mismatch stops with
  `record_mismatch`.
- For a single-user project that previously relied on `queue_required`, check branch
  protection before running `gate`. An eligible unprotected `main` can now advance.
  Keep a required queue to enforce server checks.

### Guarantees

<!-- prettier-ignore -->
| Guarantee | Kind | Evidence |
| --- | --- | --- |
| `init` sets up required verification and a required local gate for a new single-user project. It detects conflicting files before writing and leaves a matching setup unchanged. | Mechanics | [Setup](packages/cli/README.md#temrax-init) |
| The single-user GitHub gate runs verification or rechecks the supplied green record before landing. | Mechanics | [Gate command](packages/cli/README.md#temrax-gate) |
| Without a queue, the gate can update an unprotected default branch `main` only from the checked head of a ready same-repository pull request that includes the current base. A changed base stops the update. | Mechanics | [GitHub adapter](docs/design/vcs-github.md) |
| SPEC asks the author to map a broad request to usable deliveries and name remaining work. | Text rule | [SPEC](AGENTS.md#spec) |
| DEFINE asks the author to state the acceptance check, refusal and valid counterpart before changing a public contract or protective function. | Text rule | [DEFINE](AGENTS.md#define) |
| With a supported lockfile, verification plans Vitest and Playwright before installation and checks the installed launchers before listing or running tests. | Mechanics | [Node adapter](packages/stack-node/README.md) |
| `review run --profile` checks the chosen profile against the role and authors. `review status` can check an existing record without starting another job. | Mechanics | [Review](packages/cli/README.md#temrax-review) |

In single-user mode, `verify run` executes the full selection without a separate plan
approval. `doctor` reports drift in the delivery instructions without changing files.

The project configuration recognizes the Google credential name. The router includes a
Google review adapter with per-request budget checks. The
[price catalog](packages/pricing/README.md) accounts for cached input. The
[result reader](packages/schema/README.md) accepts versions 1 and 3. Version 3 separates
measured usage from billable usage and marks partial costs. The [observer](packages/telemetry/README.md)
records the gap. The repository pins the review tools containing these changes.
No Google review profile is enabled in this project.

### Non-promises

- A local decision does not establish what a future queue group will contain. Verification
  covers the selected checks. Projects choose their own required reviews and server checks.
- The [three assisted first merges](docs/delivery/client-runs.md) do not establish the effect
  of SPEC or DEFINE on quality, time or cost. A partial cost is a lower bound. An API
  equivalent does not establish the amount paid.
- Non-strict review can read the host file system. Use strict confinement for read isolation.

### Qualified environments

- Node.js 24.x from 24.12.0 and 26.x. Process supervision covers Windows 11 and Windows
  Server 2025 on x64, Linux x64 in CI and WSL2 with Windows interop disabled.
- The [first merges](docs/delivery/client-runs.md) used local packages on Windows x64
  with Node.js 24.14.0, Vitest 4.1.10 and npm lockfile version 3. The [client probes](docs/delivery/router-evidence.md#client-qualification)
  apply to the recorded launchers and environments.

### Gaps

- Google review is not enabled or qualified for live use here. The adapter, cost accounting
  and profile selection alone do not authorize project data or establish a live review.
- Vitest and Playwright need installed tools for listing and execution. Image checks still
  need browser and capture evidence. A live team merge on GitHub remains unproven.
- Linux and WSL need `cc` and C library headers. Native Linux lacks a live client review.
  Linux arm64 and containers lack qualification. Windows arm64, WSL1, WSL2 with Windows
  interop enabled and macOS are refused before reservation.
- The [Windows install proof](docs/delivery/releasing.md#windows-install-proof) covers
  startup and supervision. Full qualification of the shipped keeper under
  [record 0017](docs/architecture/adr/0017-platform-scope-and-installation.md) remains open.

## 0.8.0

Versions 0.5.0, 0.6.0 and 0.7.0 were skipped. No packages were published under those
versions. This release adds pull request reviews and merge decisions to the CLI.

### Packages

The 23 packages share version 0.8.0. Install `temrax` for the CLI. The four new names
are `@temrax/review`, `@temrax/gate`, `@temrax/vcs-github` and `@temrax/vcs-local`.
The other packages below use the `@temrax/` scope.

- Routing and execution use `router`, `pricing`, `supervisor`, `slots`, `resources` and the
  optional Windows x64 package `keeper-win32-x64`.
- Verification uses `verify`, `ci-github-actions`, `stack-node`, `stack-python`, `runner-node`,
  `runner-vitest`, `runner-playwright` and `runner-pytest`.
- Shared types, configuration and observation use `core`, `schema`, `observer` and `telemetry`.

### Breaking changes and migration

- Commit the [provider data release](docs/design/config-v6-provider-data.md#the-release-of-a-route)
  in the project's base configuration (version 6 or 7). Set `security.providerData` for the
  permitted providers, operations and sides. Without it the router stops before any call with
  `provider_data_missing`. An unreleased operation gives `provider_data_unreleased`.
  With `route --config-dir` the installation supplies job settings. The project whose code is
  sent must authorize the data release.
- Mark a [personal host](packages/router/README.md#personal-host) for each provider whose
  subscription it may use. Servers use API billing.
- For Node static checks, commit **npm `package-lock.json` version 3** or **pnpm `pnpm-lock.yaml`
  version 9**. The [Node adapter](packages/stack-node/README.md) plans TypeScript, Prettier
  and ESLint from the lockfile and checks the installed tools at execution. Missing, mixed or
  unsupported resolutions give `launcher_unknown`. Approve any stored plans again when the
  tool identities change.

### Guarantees

<!-- prettier-ignore -->
| Guarantee | Kind | Evidence |
| --- | --- | --- |
| The gate discloses same-family review, non-strict read review and the absence of a merge guarantee when observing. | Mechanics | [Gate decisions](docs/design/gate.md) |
| Acceptance requires a listed approver and binds the head, tree, contract and accepted image. | Mechanics | [Gate command](docs/design/gate-command.md) |
| In single-user mode, `gate accept` reads the listed account at an interactive terminal. No option supplies it in advance. | Mechanics | [Acceptance](docs/design/gate-command.md) |
| The person entering the account must be that approver. | Text rule | [Acceptance](docs/design/gate-command.md) |
| Only a current, open decision of a required gate can authorize a merge. The gate checks verification and required verdicts for the decided base, head and tree. An observing gate cannot merge. | Mechanics | [Gate evidence](docs/delivery/review-gate-evidence.md) |
| When supplying `--contract`, the operator must choose the contract for this pull request. | Text rule | [Gate command](docs/design/gate-command.md) |
| The single-user GitHub adapter judges a locally computed merge and enqueues only the decided head. The standalone adapter keeps records and reports local. | Mechanics | [GitHub adapter](docs/design/vcs-github.md) |
| The pinned submission path publishes evidence. The required server gate checks the actual group commit, its plan and the execution receipts. | Mechanics | [Queue evidence](docs/delivery/m7-evidence.md) |
| The single-user queue runs the complete selection with repository scope by default. Teams bind an authorized contract and a confirmation to the selection. | Mechanics | [Verification](docs/design/verify-command.md) |
| The author keeps the single-user PR faithful to the order. A team architect confirms the selection outside the implementer's session. | Text rule | [Delivery scope](docs/delivery/contract-heads.md) |
| The router restricts data by the project's release for the provider, operation, sides, files and attachments. | Mechanics | [Project release](docs/design/config-v6-provider-data.md) |
| An unconfirmed process end blocks replacement. A slot with uncertain job state stays held. | Mechanics | [Supervision](packages/supervisor/README.md) and [capacity](docs/delivery/slots-evidence.md) |
| Missing or unreadable observation sources leave gaps and cannot block verification. | Mechanics | [Observer](docs/delivery/observer-evidence.md) |

### Non-promises

- A local judgement cannot establish what a later queue group contains. A project needs its
  own [required checks](docs/design/operating-presets.md) for a server merge guarantee.
- A non-strict review can read the host file system. Use strict confinement for read isolation.
- Verification covers its planned obligations. A green result says nothing about omitted
  checks. The CLI has no adapter grant for reusing earlier results.
- Reported times and costs cover only the supplied sources. An API equivalent cannot establish
  the amount charged. The effect on delivery quality, time and cost remains unmeasured.

### Qualified environments

| Environment                        | Evidence                                                                                                                                  |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Node.js                            | 24.x from 24.12.0 and 26.x                                                                                                                |
| Windows x64                        | Process supervision on Windows 11 and Windows Server 2025. The clean installation proof exercises the packaged keeper on a hosted runner. |
| Linux x64                          | Process supervision in CI with the keeper compiled at first start.                                                                        |
| WSL2 with Windows interop disabled | Process supervision with the compiled keeper and a review through the WSL launcher.                                                       |

The [client probes](docs/delivery/router-evidence.md#client-qualification) apply to the
recorded launchers and environments.

### Gaps

- Linux and WSL need `cc` and C library headers. Linux arm64 and containers lack qualification.
  Windows arm64, WSL1, WSL2 with Windows interop enabled and macOS are refused before reservation.
- The [Windows installation proof](docs/delivery/releasing.md#windows-install-proof) covers
  startup and supervision. Full qualification of the shipped keeper under
  [record 0017](docs/architecture/adr/0017-platform-scope-and-installation.md) remains open.
- Native Linux lacks a live client review. The team exercise demonstrated refusal and
  invalidation. A live team merge on GitHub remains unproven.
- Vitest and Playwright need installed launchers during test planning. A server checkout
  without `node_modules` cannot plan those tests. This limit is independent of npm v3
  support for static checks.

## 0.4.0

The first release. It takes over everything since the start of the repository. Versions 0.1.0 to
0.3.0 were skipped: nothing was published under them, and the first published version is 0.4.0. The
release set is the CLI `temrax` and `@temrax/router` with every workspace package they depend on,
in one version: 19 packages, listed below. `@temrax/bench`, `@temrax/suite-format` and `@temrax/vcs-local` are
workspace packages outside the release set and are not published.

The release commit also carries the first parts of the next milestone, which landed on `main`
before the version was set. They are mixed content of this release, not a promise of review or
gate:

- The version control and CI contracts in `@temrax/core`, with the local adapter bound to the
  base, the head and the tree of a merge. They are interfaces and a local implementation; they add
  no merge guarantee.
- Configuration version 5 (`review`, `mergeGovernance`, `operation.mode` and `contractRef`;
  versions 1 to 4 still load) and the verify contract head version 2 with the contract store. They
  are readers, schemas and storage; nothing in this release decides a merge from them.
- The router debts: the recorded probe exception, the guarded version call of a client and the
  wait for the native job slot.
- The tests of the Python keeper on the Windows host: a host skip applies only to the tests that
  compile a toy executable.

### Packages

- `temrax`, the command line:
  - `route` runs one router job standalone and writes its `result.json`.
  - `doctor` qualifies the host: the supervisor's helper with one supervised job, the native
    launcher, clients, the WSL distribution, jobs whose end is not confirmed, slot state, verify
    state and the remembered read-profile qualifications.
  - `observe` journals the telemetry of a repository on this host and writes its observation
    report.
  - `slot` runs a command in a load slot or the exclusive window of this host, with `status`,
    `cancel`, `reap` and the operator's release.
  - `verify` plans, approves and runs the verification of a checkout against its base, with
    recheck, the aggregate run and the CI shard job.
  - `gate`, `review` and `render` answer `command_not_in_phase`.
- `@temrax/router`: one operation (`review`, `qa`, `role`) routed to a model through the providers
  `openai-agents-api`, `claude-cli` and `codex-cli`, with a billing rule, a fallback only on
  unavailability, key names from configuration and redacted key values. The OpenAI channel runs the
  Responses API without storage and keeps the job budget from the usage reported per model
  response. A review view built from verified Git objects with visible omissions; the data release
  (exclusions, secret patterns, read profiles, profile probe) holds on every route, billing switch
  and fallback. The Codex CLI runs under the read confinement `strict` (the default, with a
  remembered qualification) or the opt-in `non-strict`. `result.json` per job, verdict and finding
  parsing, and the `qa` writing job under the restricted-writer rule.
- `@temrax/schema`: the versioned readers of every boundary: `result.json` v1, configuration,
  observer events and journal entries, verify plans, step records, green records, markers and
  results, the stack protocol and the CI dispatch and shard results.
- `@temrax/core`: the restricted-access rule, router result readers, external-format dispatch,
  environment-probe orchestration, the configuration loader, and the interfaces of execution,
  observation, VCS, CI and stacks.
- `@temrax/pricing`: the dated price catalog shared by routing and observation, the cost estimate
  and the valuation of observed usage.
- `@temrax/supervisor`: supervised jobs with a confirmed end on Windows, Linux and WSL; one
  versioned helper per user and platform in the helper store, checked before every call. On
  Windows the keeper is `keeper.py`, run by the unchanged, signed `python.exe` of the pinned
  CPython embeddable runtime; nothing is compiled on the user's host.
- `@temrax/keeper-win32-x64`: the platform package of the Windows keeper, an optional dependency
  of the supervisor that npm installs on Windows x64 only. It carries `keeper.py` and the files of
  the CPython embeddable runtime 3.15.2, unchanged; the supervisor checks each against its pinned
  SHA-256 before every start and refuses any other file.
- `@temrax/slots`: N load slots and one exclusive window per state location; protected runs go
  through the supervisor, and after a crash only `reap` releases a slot.
- `@temrax/verify`: verification in the evidence context: the base plan, impact selection, plan
  approval as a Git object, the start rule, checker provenance, the mixed-change guard, execution
  with its journal, reuse of original results, case growth, whole verification runs with their
  green record, the recheck, the marker store and the aggregate run.
- `@temrax/observer`: the local inbox, journal and storage of observation events with the privacy
  filter, their analysis, and the observation report per stream.
- `@temrax/telemetry`: versioned telemetry adapters that read client records into observer events.
- `@temrax/resources`: the resource providers `none` and `postgres-docker`.
- `@temrax/ci-github-actions`: the CI adapter for GitHub Actions (dispatch, run lookup, shard
  results and evidence) and the CI-artifact destination of the evidence store.
- `@temrax/stack-node` and `@temrax/stack-python`: the stack adapters for Node and Python projects
  (`describe`, `layout`, `affected`, `steps`, `inventory`, `evidence`).
- `@temrax/runner-node`, `@temrax/runner-vitest`, `@temrax/runner-playwright` and
  `@temrax/runner-pytest`: the runner plugins, each read through the runner's own JUnit report,
  with its case inventory; image evidence only for an image obligation.
- Release tooling: the shipped packages carry `.js` and `.d.ts`; the build compares the
  declarations of TypeScript 7 with those of 5.9.3; a dry run shows exactly what a publish would
  ship. The release-candidate path packs, runs the packed suite on Node 24.12 and 26, proves on
  Windows that a clean install starts the keeper, records the tarball digests and publishes
  nothing; the platform package's runtime is fetched at pack time by its pinned digest. Publishing
  runs from CI through npm trusted publishing and skips a version npm already holds with the
  checked digest.

### Guarantees

<!-- prettier-ignore -->
| Guarantee | Kind | Evidence |
| --- | --- | --- |
| Claim 5: under the `strict` read confinement (the default), excluded data never leave the host on any route or operation, and all allowed data arrive | Mechanics | [router evidence](docs/delivery/router-evidence.md) |
| Claim 19: a missing key stops all calls; `subscription-only` never calls an API; a read-only review falls back only on unavailability; a writing job restores before a fallback | Mechanics | [router evidence](docs/delivery/router-evidence.md) |
| Claim 9: a process tree ends only on a confirmed end, and an unconfirmed end blocks replacement | Mechanics | [router evidence](docs/delivery/router-evidence.md), [Windows keeper proof](docs/delivery/windows-python-keeper-proof.md) |
| The Windows keeper runs only when `keeper.py` and every runtime file equal their pinned SHA-256; any other file is refused before reservation | Mechanics | [record 0017](docs/architecture/adr/0017-platform-scope-and-installation.md), amendment of 2026-12-06 |
| Claim 10: at most N load slots and one exclusive window; after a crash only `reap` releases a slot | Mechanics | [slots evidence](docs/delivery/slots-evidence.md) |
| Claims 7 and 20: observation never blocks or alters verification evidence, and the observer stores no prompts or answers | Mechanics | [observer evidence](docs/delivery/observer-evidence.md) |
| Claim 8: no boundary uses invalid content or an unknown version | Mechanics | [verify evidence](docs/delivery/verify-evidence.md) |
| Claims 2, 3, 4, 11 and 18: a stale or unbound plan starts nothing; evidence is reused only for identical inputs; impact selection misses no failure in the mandatory set; checkers come from outside the candidate; a run without usable results cannot be green | Mechanics | [verify evidence](docs/delivery/verify-evidence.md) |
| Claim 14: the core supports a second stack | Mechanics | [verify evidence](docs/delivery/verify-evidence.md) |
| Every published tarball passed the suite on Node 24.12 and 26 and the Windows install proof, and its digest is recorded in the release run | Mechanics | [releasing](docs/delivery/releasing.md) |
| A first code review comes from a model family other than every author; review rounds and time limits | Text rule | claim 17, assessed after version 1 |

### Non-promises

- No merge guarantee: `review` and `gate` are not in this version, so claims 1 and 6 are not
  offered. The first parts of the next milestone in this release (the version control and CI
  contracts, configuration version 5 and the contract head version 2 with the contract store, the
  router debts, the keeper tests) promise neither a review nor a gate.
- Claim 9 does not promise that no process survives every failure: an unconfirmed end costs
  availability, never a false green. Deliberate interference by the workload, privilege
  separation and multi-user hosts stay outside the contract.
- Under the opt-in `non-strict` read confinement of the Codex CLI the reviewer can read the host's
  file system, and claim 5 does not hold for its jobs.
- Costs and times are correct only within the declared measurement coverage; missing data are
  reported as gaps (claim 13), not estimated.
- No release claims normal installation (record 0017, decisions 12 and 18): see the gaps.
- Hardened hosts (a `noexec` helper store, fapolicyd, IMA appraisal, an App Control policy without
  a rule for the runtime's signer) are not qualified environments.
- A 0.x minor version may break compatibility.

### Qualified environments

- Node.js 24.12 or later on the 24 line, and 26.

<!-- prettier-ignore -->
| Environment | Status |
| --- | --- |
| Windows x64 (Windows 11, Windows Server 2025) | Claim 9 cases pass in hosted CI and on a Windows 11 host with Smart App Control enforced, with the keeper on the pinned CPython runtime from a checkout; a clean install of the release's tarballs starts the keeper in hosted CI |
| Linux x64 | Claim 9 cases pass in hosted CI with the keeper compiled at first start |
| WSL2 with Windows interop disabled | Claim 9 cases pass in a local run with the keeper compiled at first start |
| Linux arm64, Linux containers | Implemented, not qualified |
| Windows on arm64, WSL1, WSL2 with interop enabled, macOS | Refused before reservation with a named reason |

### Gaps

- Windows is not a qualified environment in the sense of record 0017, decision 6: the table above
  names what has run, and the gap below names what has not.
- Linux compiles its keeper at first start with a local `cc` and the C library headers (record
  0017, decisions 12 and 18); `temrax doctor` checks the compiler. Until prebuilt Linux helpers
  ship, no release claims normal installation.
- The Windows install proof of a release (a clean install on a hosted runner starts the keeper for
  one supervised job) is a smoke test, not the qualification of record 0017, decision 6: the claim
  9 cases with the shipped package on hosted Windows Server, on Windows 11 with Smart App Control
  enforced, and under an enforced App Control for Business policy have not run.
- macOS is refused before reservation (`unsupported-platform`); the supervisor has no macOS branch
  yet.
