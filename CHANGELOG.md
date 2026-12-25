# Changelog

All notable changes to the published Temrax packages are recorded here: the CLI `temrax` and the
`@temrax/*` packages it ships with. Each release gets a section `## <version>` with the date of its
tag. From 1.0.0 on, a change that breaks a [stable interface](docs/delivery/compatibility.md) needs a
new major version. A release of 0.x could break compatibility in a new minor version. Every break
names how to move over. The first published version was 0.4.0.

Every release section carries the four release items of REQ-DIST-013: the guarantees, each labelled
as mechanics (enforced and tested) or as a text rule (a rule people and agents follow, not
enforced), the non-promises, the qualified environments and the gaps.

## 1.1.0

Temrax now works with any project whose tests one command starts and reports as JUnit XML or TRX, in any language. `temrax init` writes that command for the most common build tools. After a delivery you can see what the change cost.

A project set up with 1.0.0 needs no change. `temrax deliver` works on with the configuration it has. Run `temrax init` once more to add the commands for your agent. The steps stand under Packages.

### Packages

All 25 packages move together on 2026-12-30. The price catalog adds one Google model, whose calls had an unknown cost until now.

**Updating from 1.0.0**

Update the `temrax` package to `1.1.0`. Your existing `temrax.config.json`, open pull requests and local delivery records keep working without any change.

1. Run `temrax doctor` to check your computer. Then run `temrax init` once on your default branch, so that Temrax renews its section in `AGENTS.md` and installs the commands for your agent, and commit those files.
2. Go on delivering open and new pull requests with `temrax deliver`. An open one may have to take in the default branch first, and the answer says so.
3. Run `temrax observe` or `temrax ui` in the project folder to see your cost and your history. Your earlier deliveries from this checkout appear by themselves.

None of these steps asks you to change `schemaVersion` by hand.

To go back to `1.0.0`, install `temrax@1.0.0`. A project that only verifies keeps delivering right away. If you turned review on, or if your configuration has version 10 (test commands of your own, the collection switched off), put your `temrax.config.json` of 1.0.0 back on the default branch, so that 1.0.0 can merge again. These are gone again then: `temrax ui`, and `temrax observe` without options. Your Git history and the setup files stay.

In detail:

- `npx temrax` takes the newest version by itself. After `npm install --global temrax`, install again with `temrax@latest`.
- Run `temrax init` again, look at the updated files and commit them. It adds the nine files with the commands for your agent, renews an untouched Temrax section in `AGENTS.md` in place and keeps all surrounding text. Where Gemini CLI is used it adds `GEMINI.md` with one import. The configuration of a plain Node.js or Python project, `CLAUDE.md` and your settings stay as they are. An untouched default `temrax.config.json` of 1.0.0 in a project that 1.1.0 now sets up with test commands, such as Java, is raised to version 10. Sections and configurations that you changed stay, and `init` names them with `init_conflict`. A second run changes nothing and says `Already set up.`.
- **Everybody who works on a project with test commands of its own needs 1.1.0.** Its configuration has version 10. That is every language except plain Node.js and Python, and a new project with Vitest. Temrax 1.0.0 merges nothing there, but gives a misleading reason: `deliver` answers `base_changed` and `init` answers `stack_unknown`.
- In a project of 1.0.0 only a new setting asks for version 10, such as `"observation": { "collectAfterDelivery": false }`, which switches the collection after a delivery off. Set `"schemaVersion"` to 10 together with it.
- Changed answers of experimental commands: `temrax observe` names a change by the number of its pull request and counts it as verified when everything the project requires has passed. With `--delivery-pattern` you keep your own names.

### Guarantees

**Any language**

- A project names its own test commands in `evidence.stack.commands`. Temrax takes them from the base commit, runs all of them on every change, unless this checkout holds a passing run of the same state, and reads their JUnit XML, TRX, `jest-json` or Go reports. A command that ends red, a missing report, a module without a report or a run without a passed case never counts as green (mechanics).
- `temrax init` writes the commands for Java and Kotlin (Maven, Gradle, with the unit tests of Android and Kotlin Multiplatform that run on the computer), .NET (xUnit, NUnit, MSTest in C#, F# and Visual Basic), C and C++ (CMake with CTest), PHP (PHPUnit, Pest), Go, Rust (`cargo-nextest`), Scala (sbt), Swift packages and for Jest, Mocha, Yarn and Bun. A repository with several languages gets commands for each. A side folder that cannot be set up is named (`notCovered`, `notRun`) and does not stop the rest. When the files leave a doubt, `init` stops and says what to add (mechanics). Dart, Flutter and Elixir tests are named with what to add; their command you name yourself (mechanics).
- In a JavaScript project `temrax init` runs each test script, test runner and Vitest project it recognizes, or names it as not run. It follows pnpm scripts that call others by a pattern, and it sets up the unit tests of a Vitest project that has browser tests beside them. JavaScript folders without tests are named (mechanics). Scripts whose name says nothing about tests can stay unseen.
- With pnpm 10 a test run no longer downloads the pnpm version that `packageManager` names (mechanics).
- .NET Framework 4.6.2 to 4.8.1 in SDK-style projects on Windows (mechanics).
- `temrax init` names the tests that a Maven or Gradle build leaves out (mechanics).
- `temrax init` names tests that no configured command runs, each folder in one line (mechanics).

**Setting up**

- `temrax init` adds its entries to an existing `.claude/settings.json` and leaves everything else as it is. It also works when `AGENTS.md` and `CLAUDE.md` are one file under two names. What it writes takes over the licence header and the line endings of the project and passes the usual formatters (mechanics).
- `temrax init` installs three commands for the agent: `temrax-spec`, `temrax-define` and `temrax-ship`. They are marked so that Claude Code, Codex and Antigravity start them only when you call them (mechanics). What the agent does with them follows their text (text rule).
- A `test` script that is exactly `node --test` is verified, and Vitest 4.1 and newer works with `test.each` (mechanics).
- An `extends` value in a TypeScript build configuration is read in one pass, however long it is. Every value keeps its answer (mechanics).
- [Remove Temrax](docs/delivery/remove.md) names everything that setup and the commands leave, and how to take it out.

**Delivering**

- A review that asked for changes can run again after a correction in any file of the pull request. That uses one of its rounds (mechanics).
- An unchanged delivery reuses its passing run also when several test commands write files that Git ignores, if each passed at its first attempt (mechanics).
- `temrax deliver` works with a GitHub merge queue for every project, also with its own test command. Nothing enters the queue without a passing run (mechanics).
- On Windows the helper is put in place while a virus scanner holds its new files for a moment. When the files stay held, the refusal says which and where (mechanics).

**Agents and reviews**

- On macOS a review no longer stops because a folder that nobody touched seemed changed (mechanics).

**Cost and time**

- `temrax observe` runs without options and ends with the cost per verified outcome, an estimate at API list prices. Its data stay in your own `.temrax` folder. Reviews and QA plans count by themselves. What is unknown is called unknown (mechanics).
- `temrax ui` shows the same figures on one local page. It loads nothing from the network (mechanics).
- With the name of the GitHub repository, `temrax observe` also reads the times in CI and in the merge queue (mechanics).
- After each delivery Temrax collects cost and time in the background, on this computer. The result of a delivery never depends on it. `"observation": { "collectAfterDelivery": false }` switches it off (mechanics).
- The working and waiting time of an author is measured without a hook, for Claude Code and Codex. Tokens of Antigravity count as well (mechanics).
- Work that a session did before the branch of its change existed counts for no change, and `temrax ui` names the amount (mechanics). Amounts of sessions that ran before the update to 1.1.0 can change once.
- What planning cost counts for the pull request it was done for (mechanics), when the agent names that pull request as its instructions say (text rule).

`init` and `deliver` without flags and the other [stable interfaces](docs/delivery/compatibility.md) keep their meaning (text rule).

### Non-promises

Every project runs all its configured test commands on every change. Only a passing run of exactly the same state is reused. Tests that no command starts stay unseen. `temrax init` names those it recognizes.

Not every project sets itself up. In our first check of 36 public projects about one in three did. For most others `temrax init` says what is missing.

Temrax installs no language tools and no test libraries. It judges what the project's own command reports: a test tool that hides a failure from its report also hides it from Temrax. New single-user projects still require verification and the gate, not a review. The other non-promises of [1.0.0](#100) stay.

The cost is an estimate from the records of the clients, never an invoice.

### Qualified environments

Node.js 24.x from 24.12.0 and 26.x. Git 2.38 or later. The platforms are those of [1.0.0](#100): its installation runs with an agent were made with 0.10.x releases, and there is no new one. Before the release the packed files updated Node.js projects of 1.0.0 and set up a Java project on Windows 11 x64, each with real deliveries on GitHub. Scripted deliveries with a small project were merged on GitHub-hosted Linux arm64 and in containers of Ubuntu, Debian, Fedora and Alpine.

Behind each new language stands at least one merged delivery on GitHub, in a small project of our own on Windows or Linux. Plain C, F# and Visual Basic were set up and tested, not merged. That shows that the path works. It does not qualify large projects.

### Gaps

- Temrax's own check inside a merge queue, and team mode, need a plain Node.js or Python project. With another project your own CI decides in the queue. `temrax deliver` there is proven with our stand-in for GitHub, not with a real queue.
- C and C++ on Windows: a build with the Microsoft compiler seems to hang after it has ended unless one switch is set. The [C++ page](docs/technologies/cpp.md) names it.
- Tests on an Android device and targets of Kotlin Multiplatform other than the JVM are named and not set up. Rust's documentation tests need a separate run.
- Python with uv or Poetry and Ruby need their test command named by hand.
- The default branch has to be called `main`.
- Without a merge queue the default branch must not be protected.
- Checkouts on Windows whose symbolic links are text files, and clones with an entry of Git LFS in their configuration, are refused.
- Repositories with Git submodules are refused.
- Results and the output of failed commands stay in your `.temrax` folder until you delete them. They can hold private data.

The gaps of 1.0.0 for macOS, native Linux and team merges are still open. See [all gaps](docs/delivery/gaps.md).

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
