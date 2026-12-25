# Open gaps

Read these limits alongside the [guarantees](guarantees.md). The
[release notes](../../CHANGELOG.md) describe each published version.

## Supported projects

- **Other languages and tools.** Any project can name its own
  [test command](../design/test-commands.md) when that command writes JUnit XML, TRX or `jest-json`.
  Automatic presets in `temrax init` cover [JavaScript and TypeScript](../technologies/javascript.md)
  (npm, pnpm, Yarn, Bun; `node --test`, Vitest, Jest, Mocha, Playwright),
  [Python](../technologies/python.md) (`uv`, Poetry, pip/venv),
  [Java, Kotlin and Android](../technologies/java.md) (Maven and Gradle),
  [SDK-style .NET projects (C#, F#, Visual Basic)](../technologies/dotnet.md) (TRX, including .NET
  Framework 4.6.2 through 4.8.1 with VSTest on Windows; classic .NET Framework projects need a
  rebuild and test wrapper), [Go](../technologies/go.md), [Rust](../technologies/rust.md),
  [C and C++](../technologies/cpp.md), [PHP](../technologies/php.md),
  [Ruby](../technologies/ruby.md) (RSpec with Bundler),
  [Scala](../technologies/scala.md) (sbt; Mill refuses with `--test-command`) and
  [Swift](../technologies/swift.md) (Swift Package Manager; Xcode test targets appear under
  `notRun`, the list of tests setup left out). [Dart and Flutter](../technologies/dart.md) and
  [Elixir](../technologies/elixir.md) have no automatic setup preset: `temrax init` recognizes them
  and lists their tests under `notRun` with the `--test-command` and `--test-reports` setup line.
  Verification runs the selected required test commands on each change; setup can still leave
  uncovered folders under `notRun`, a failing command stops later commands, a matching local run can
  be reused, and scoped `paths` on a command can narrow verification to matching changes (check
  `notRun`, `skippedCommands`, and reused results in the JSON output).
- **GitHub Enterprise Server and `ghe.com`.** Temrax works with repositories on github.com. For
  another server `init`, `qa`, `deliver` and `review` stop in the checkout and name it.
- **Android device tests and non-JVM Multiplatform targets.** Automatic setup for
  [Android and Kotlin Multiplatform](../technologies/java.md) covers host unit tests only
  (`testDebugUnitTest`, `jvmTest`, `testAndroidHostTest`). Instrumented device tests
  (`connectedAndroidTest`, `com.android.test`) and non-JVM Multiplatform target suites (such as
  iOS, native, or browser targets) are named under `notRun` (tests setup left out) and require a
  device, emulator, or matching host OS.
- **Protected default branch without a merge queue.** Delivery has three exit-0 outcomes:
  `merged` (direct fast-forward on an unprotected default branch, or one with only creation,
  deletion, and non-fast-forward rules), `enqueued` (submitted to a GitHub merge queue where your
  own CI tests the combined merge group), and `verified` (on any other protected default branch
  without a merge queue). With `verified`, `temrax deliver` runs the tests and gate without writing
  to GitHub and may print a merge command in `next.merge` (`next.merge` can also be `null`). That
  command pins the pull request head alone: check the current base and merge method before running
  it, because a squash, merge commit, rebase, or later base can produce a different commit. Landing
  the initial setup commit also needs a permitted path on a protected branch. On GitHub, merge
  queues are available for public organization repositories and private repositories on GitHub
  Enterprise Cloud; see [Temrax with your merge queue](your-merge-queue.md).
- **Project test commands inside a merge queue.** `temrax deliver` works
  [with your merge queue](your-merge-queue.md), and your own CI tests the project
  there. The [server check](../design/queue-gate.md) that runs Temrax inside the
  queue refuses the plan of such a project as `tool_missing` (required runner not supported by the
  server check). Team mode (tested internally in [the two-developer merge-queue procedure](github-team.md))
  requires that check, so it does not support project test commands yet. The separate
  [`teamCheck` workflow](team.md) can run project commands with `operation.mode` set to `single-user`.
- **Output of a red test command.** Local delivery names the failed cases and the local file with
  what the command printed (it does not inline the full text, and Temrax never deletes that file).
  The `teamCheck` workflow step summary includes the end of the output.
- Team gates and merge queues do not yet verify that requested image checks ran and passed.
- **JavaScript and TypeScript limits.** Automatic setup covers Jest, Vitest, Mocha, Playwright,
  `bun test` and `node --test` across npm, pnpm, Yarn Classic, Yarn Berry (`nodeLinker: node-modules`),
  and Bun, including workspaces expanded from `turbo`, `lage`, `pnpm -r`, `npm --workspaces`, and
  `npm-run-all`. Yarn Berry Plug'n'Play (`pnp`) and `nodeLinker: pnpm`, unhandled orchestrators
  (`nx`, `yarn workspaces`), other runners (such as AVA, Karma or Cypress) and setups exceeding the
  64-command limit stop with a copyable `--test-command` example. Package managers such as `pnpm`
  must be installed outside `node_modules` (for example via `corepack enable` rather than
  `pnpm/action-setup` placing `pnpm` under `node_modules/.bin`), because Temrax skips
  `node_modules` directories when resolving tools on `PATH`. See
  [JavaScript and TypeScript](../technologies/javascript.md) and
  [real-world project trials](real-projects.md).

## Qualification

- **Fresh installation.** The [installation
  runs](guarantees.md#installation-runs) cover two desktop apps on Windows 11
  and one command-line client on WSL2, on earlier releases, and one scripted
  delivery on hosted macOS runners. The run on a private Mac with a standard
  account is still open. The Windows runs used an existing account and measure
  an upgrade. No installation run used native Linux or a command-line client on
  Windows. Cost per verified delivery was not recorded. For other hosts, record
  the same measures and compare the delivered result with the original order.
  Right after a release, npm may not yet serve every package. Retry after a few
  minutes.
- **Client prompts.** Answering a client's prompts counts as user time. The
  Antigravity CLI asks before a push, before marking a pull request ready and
  before running Temrax, and documents no project file that allows only those
  commands. In the first WSL2 run the four answers took 5 min 17 s, including
  time when nobody watched. A new project in the Codex desktop app starts in a
  sandbox mode that asked for eight approvals in the Windows run.
- **Windows.** Application control can deny the runtime. An installation check
  cannot establish behavior under every policy. Windows arm64 is unsupported.
  An x64 runtime under emulation may still start without a refusal. On a fresh PC,
  PowerShell may refuse `npx` until the script execution policy allows it.
  `npx.cmd` starts without a script. The installation runs used a PC whose policy
  already allowed scripts.
- **Linux and WSL.** Native Linux lacks a live client review and a desktop installation
  run; complete scripted deliveries were merged on GitHub-hosted Linux arm64 and in
  Ubuntu, Debian, Fedora and Alpine containers. Several Linux distributions ship an older
  Node.js than the required 24.12 (install Node 24 from NodeSource or `nvm install 24` on
  Ubuntu/Debian, `nvm install 24` on Fedora, or `apk add nodejs npm` on Alpine) and Ubuntu
  22.04 ships Git 2.34 (install Git 2.38 or newer, for example from `ppa:git-core/ppa`).
  WSL1 and WSL2 with Windows interop enabled are unsupported. Disabling interop takes a
  root edit of the distribution's settings and a restart from Windows. In one new
  distribution, Ubuntu's first-start setup stopped responding with interop disabled.
- **Mac desktop.** The run on a private Mac with a standard account and system
  integrity protection on is still open, with first launch, quarantine and the
  process checks there. Nobody has observed whether macOS shows a background
  notice for supervised jobs. Version 1 does not wait for either; both are to be
  closed after it. A client app started from the Dock may not see the shell's
  `PATH` and so not find `node` or `gh`. This is untested. The hosted delivery
  used no agent, so a client's sandbox and approvals on macOS are unobserved.
  The [hosted product
  run](https://github.com/temrax/temrax/actions/runs/50499293024) counts as the
  macOS 15 measurement. It used administrator accounts with system integrity
  protection disabled. The two kernel interfaces are undocumented. Supervision
  needs the user's desktop sign-in. Headless use and a remote shell without a
  desktop sign-in are refused.
- **Managed Macs.** No run on a managed Mac exists. For the open private-Mac run,
  record at the start device enrollment and configuration payload names only.
  If a profile controls Login Items, Gatekeeper or notifications, label the background-notice result **managed Mac only**.
  Keep the unmanaged desktop result open until measured separately. An unknown
  policy or an empty system log cannot establish what the user saw.
- **Client isolation.** The [Windows probes](router-evidence.md#writing-probes)
  cover specific operations. Headless Antigravity reported completed search
  and delegation tools without evidence of the destination. Browser denial and
  session-start hook discovery remain unverified. Interactive apps and native
  Linux and macOS need separate evidence. A case-insensitive file check on
  Windows cannot establish the same behavior on macOS.

## Team and review

- **Live app merge.** Both observed GitHub merge groups failed the
  required gate. The exercise showed queue overlap and refusals. The app had no
  verified baseline. Fixing the test project changes the commit covered by the
  one-time approval. A listed person would have to confirm the new commit.
  [Offline setup and rollback](github-team.md) cannot establish that first green
  merge. Validate the approval and merge path before relying on it in a team.
- **Administration.** The setup check can accept a required workflow fixed to
  a commit. Check its source and update policy. If someone rewinds the record
  store outside Temrax, a GitHub read failure can prevent detection of that rewind.
- **Identity and configuration.** When a project opts into reviewing within one model family
  (`single-family` mode), the author model declaration can still use an unrecognized alias. The core
  library accepts assignment overrides that the CLI does not forward. Keep control of the host and
  its settings.
- **Team cost.** A team report does not yet show a QA run, or a stored review whose
  result is missing, as an open cost. The personal report does.
- **QA plans.** The [gate](../design/gate.md) checks the order and relevant changes
  since the plan's base: a QA plan stays valid when the default branch moves files
  that the judged files do not refer to, falling back to the base-path rule when
  a judged file uses dynamic loaders, unknown bare JavaScript package names,
  tracked symlinks, or unreadable text. It does not rebuild the plan under today's
  provider release or reject omitted base files. Replan after restricting access.
  Keep QA inputs within the permissions of every provider that could receive the
  plan in a review. A file filter on the review checkout alone cannot protect text
  in the prompt.
- **Owner display.** [Review labels](../design/review-command.md) support English
  and German through `--locale`. Stored codes and other CLI messages stay in English, and there is
  no project-wide language setting yet.
- **Turning review on.** Setup does not turn it on; [these
  steps](../../packages/cli/README.md#turn-on-review) do. Turning review on was
  exercised in fresh-project trials on Windows with subscription clients;
  first-time macOS and native Linux review setups remain open.
- **Agents.** `temrax qa` takes only the first model of its agent, and that must be one of
  Anthropic. A further reviewer of another provider runs only when `review run --profile` names it,
  also when the first one is unavailable.

## Verification and local trust

- Agents do not reliably stop on a refusal. In three of four delivery refusals
  observed on earlier releases, the agent changed an ignore rule, a Git setting
  or the line endings of every file and delivered again. Temrax then checked the
  changed state. Look for such changes before you rely on the merge.
- Use trusted executables outside the checkout. Local callers can supply a Git
  executable before provenance checks. Launcher checks read recorded install
  integrity without rehashing the entire installed tool. Check the installation
  independently if it may have changed.
- A tracked symbolic link only records its target path in Git, so changes to a file outside the
  checkout could escape a reuse check. Shipped commands do not supply reuse grants.
- Copying excluded contents to an allowed path can expose those contents.
  Release matching folds ASCII case and does not normalize Unicode. Check each
  spelling before permitting transmission.

## Routing and observations

- Use strict confinement for isolation. A gate that rejects a non-strict verdict
  cannot retroactively prevent reads during that job.
- Budget warnings
  allow paid attempts beyond the threshold. A truncated probe error can retain a
  path fragment locally. The Responses adapter follows redirects, so use a trusted
  provider endpoint.
- Library callers must check attachments against their recorded binding, restrict
  inherited environment variables and avoid links in QA restore targets. Git
  filters can hide encoding-only changes to protected files. A path without a
  drive can prevent a Windows worker from starting. An unsupported route can
  leave a partial workspace.
- Local reports can retain sensitive field names, the first word of a merge
  subject and parts of paths with spaces in optional free text. Protect local
  records even when no prompts or answers are retained.
- On Windows, the observer looks for Git in the usual installation folders
  first, then in absolute `PATH` entries. It skips the checkout and disables
  Git hooks when writing the journal. Use trusted folders for this search
  and choose a trusted executable if you pass `--git`.
- Some internal readers accept duplicate fields, rounded numbers, byte-order
  marks or invalid calendar dates. An oversized version can produce a generic
  invalid-record gap. Some nested report fields are open and sub-millisecond
  timing can be lost. Do not use hand-edited internal records as evidence.
- **A push to main without `temrax deliver`.** When such a push brings a branch that had merged main, the first
  parents of main lead along that branch. A collection that sees the project for the first time then does not
  show the changes that landed before. A journal that holds them keeps their cost, but not their result
  and their time.
- **A branch that took in another one after the gate and was pushed by hand.** The gate let an earlier head of it
  through, so the change has a name. The work of the other branch came to main with the push and belongs to no
  change, and the change that took it in does not say so. The same holds for a session that only named the
  number of such a change after the gate, and for a commit made after the gate that "Rebase and merge" landed.
- **An issue number at the end of a commit message.** "Rebase and merge" on GitHub keeps the messages. The
  observer takes a number in parentheses at the end for a pull request, so a commit "Fix the total (#7)" shows
  up as a change 7.
- `temrax observe` and `temrax ui` read the full first-parent history of the
  main line without a time cut-off. On a very large repository (`microsoft/vscode`,
  ~89,600 first-parent commits and ~43,900 pull-request landings on Windows 11),
  the initial full collection took 153 s while subsequent `observe` and `ui`
  runs took 32–33 s. A verified change can still have an unknown, partial, or upper-bound cost or
  duration when local records, session marks, model prices, or GitHub timings are missing.

## Process and capacity limits

- Keep the helper store and state directories private to one host. A same-user
  write can race a helper hash check. A symlinked slot within the state folder
  can let a failed launch release a worktree lock before end confirmation.
  Linux and macOS process identities can look alike across hosts.
- An outside process writing to a Linux or macOS supervised job's pipe can hold it open past a
  deadline or abort, leaving the caller waiting with the slot occupied. A disappearing Linux process
  can briefly make its record unreadable. On macOS, inspecting an interrupted generation during
  recovery can retire a live service and leave its end unconfirmed.
- On Windows, [helper loss](windows-job-containment.md) can yield crash cleanup
  without a normal end receipt. A scanner holding a lock file can make slot
  state temporarily unreadable.
- A refused PostgreSQL container lease can leave a hold until recovery or
  operator release. An interruption during acquisition can leave a database
  and role behind. Check those resources before reusing the environment.

## Large repositories

We measured Temrax on six real monorepos (21,745 to 65,612 tracked files, up to 174,260 commits,
on Windows and Linux) and ran a full end-to-end delivery on a 25,015-file repository.

- **What works today:** Clean single-user repositories up to about 25,000 tracked files deliver
  end-to-end (`temrax init`, `verify run`, `deliver` to merge; about 37 s for verification and
  73 s for delivery on Windows with a fast test command). `temrax init` indexes `.NET` project
  trees instead of rescanning all paths per project, groups refusals beyond three projects, and
  follows or reports tracked `.claude/skills` links.
- **Review and QA above ~32 MB of files:** `temrax review run` and `temrax qa` currently load both
  full trees through a 32 MiB output cap and fail (`output_incomplete` or out-of-memory) on large
  monorepos above roughly 32 MB of tracked files or 50,000 entries. Diff-scoped view loading is
  planned separately.
- **Submodules and Git LFS filters:** Verification refuses repositories with Git submodules
  (`unsupported_submodule`, reported early during `verify plan` and `verify run`) and repositories
  whose own configuration sets Git LFS filters or non-inert `lfs.*` keys
  (`unsafe_git_configuration`). Clean Windows checkouts with tracked symlinks
  (`core.symlinks=false` text stubs or plain relative Windows NTFS symlinks), long paths over 260
  characters, and Git for Windows' `lfs.repositoryformatversion` metadata key are accepted.
- **More than 64 test commands:** Automatic setup stops above 64 test
  commands and asks for explicit `--test-command` / `--test-reports`.

## Command line

- An unknown command reports `unknown_command` and points to `temrax --help`.
  The message does not name the word it did not recognize.
- Default branch names must use 1–255 ASCII letters, digits, `.`, `_`, `-`, and `/`. Any other
  default branch name (for example `dévelop`) stops setup and delivery with `branch_unsupported`.
- `init` and `deliver` look for GitHub CLI only in its default Windows folder
  and, elsewhere, in `/usr/bin`, `/opt/homebrew/bin` and `/usr/local/bin`.
  Another installation, such as one from MacPorts, is refused as `missing_gh`.
- Inside a pull request's checkout, `temrax review status` runs without options. When targeting
  another repository outside the current checkout, it requires `--repository`, `--pull-request`,
  `--repository-name`, `--role`, and (on GitHub) `--vcs github` and the absolute path of `gh`.
  Without `--profile` it does not check the reviewer's family. Delivery does not need the command,
  because `temrax deliver` reads the required reviews itself.
