# Open gaps

Read these limits alongside the [guarantees](guarantees.md). The
[release notes](../../CHANGELOG.md) describe each published version.

## Supported projects

- **Other languages and tools.** Any project can name its own
  [test command](../design/test-commands.md) when that command writes JUnit XML, TRX or `jest-json`.
  [SDK-style C# projects](../technologies/dotnet.md) have a preset for TRX,
  including .NET Framework 4.6.2 through 4.8.1 with VSTest on Windows.
  Classic .NET Framework projects need a rebuild and test wrapper.
  The whole suite runs by default unless the project narrows test commands with declared paths. `temrax init` recognizes Java,
  Kotlin, Go, Rust, C, C++, PHP and Ruby; presets without an automatic setup
  refuse and ask for the command.
- **Android device tests and non-JVM Multiplatform targets.** Automatic setup for
  [Android and Kotlin Multiplatform](../technologies/java.md) covers host unit tests only
  (`testDebugUnitTest`, `jvmTest`, `testAndroidHostTest`). Instrumented device tests
  (`connectedAndroidTest`, `com.android.test`) and non-JVM Multiplatform target suites (such as
  iOS, native, or browser targets) are named under `notRun` and require a device, emulator, or
  matching host OS.
- **GitHub Enterprise Server and `ghe.com`.** Temrax works with repositories on github.com. For
  another server `init`, `qa`, `deliver` and `review` stop in the checkout and say so.
- **Project test commands inside a merge queue.** `temrax deliver` works
  [with your merge queue](your-merge-queue.md), and your own CI tests the project
  there. The [server check](../design/queue-gate.md) that runs Temrax inside the
  queue refuses the plan of such a project as `tool_missing`. [Team mode](github-team.md)
  requires that check. The separate `teamCheck` workflow can run project commands
  with `operation.mode` set to `single-user`.
- **Output of a red test command.** Local delivery names the failed cases and the file with what
  the command printed (it does not show the text itself, and Temrax never deletes that file). The
  runner's step summary includes the end of the output.
- **Jest, Yarn and Bun.** `jest-json` reports can be read via `--test-format jest-json`, while
  automatic preset setup for Jest, Yarn and Bun is still pending. See the
  [supported stacks and test tools](../../README.md#support-matrix). A `test`
  script that runs Jest or `bun test` stops delivery under the standard Node adapter. A project
  with only a Yarn or Bun lockfile is refused when it has a TypeScript configuration or requires a
  build, format check or lint. A plain JavaScript project that uses `node --test` passes these
  checks, but no Yarn or Bun project is qualified yet.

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
- **Linux and WSL.** Native Linux lacks a live client review and an installation
  run. Qualification of arm64 and containers remains open. WSL1 and WSL2 with
  Windows interop enabled are unsupported. Disabling interop takes a root edit of
  the distribution's settings and a restart from Windows. In one new
  distribution, Ubuntu's first-start setup stopped responding with interop
  disabled.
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

- **Live app merge (claim 12).** Both observed GitHub merge groups failed the
  required gate. The exercise showed queue overlap and refusals. The app had no
  verified baseline. Fixing the test project changes the commit covered by the
  one-time approval. A listed person would have to confirm the new commit.
  [Offline setup and rollback](github-team.md) cannot establish that first green
  merge. Validate the approval and merge path before relying on it in a team.
- **Administration.** The setup check can accept a required workflow fixed to
  a commit. Check its source and update policy. If someone rewinds the record
  store outside Temrax, a GitHub read failure can prevent detection of that rewind.
- **Identity and configuration.** The author model declaration can use an
  unrecognized alias in single-family mode. The core library accepts assignment
  overrides that the CLI does not forward. Keep control of the host and its settings.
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
  and German through `--locale`. The [comparison](../../packages/review/test/report.test.ts)
  covers verdicts and severity labels. Stored codes stay English. There is no
  project-wide language setting for all owner messages. REQ-CONFIG-007 remains partial.
- **Turning review on.** Setup does not turn it on; [these
  steps](../../packages/cli/README.md#turn-on-review) do. The one run on the
  user path used a Windows host that already had its personal-host mark and a
  qualified reviewer client. A first-time setup is untested.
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
- A tracked link records its target text. Changes beyond the checkout could
  escape a reuse check. Shipped commands do not supply reuse grants.
- Copying excluded contents to an allowed path can expose those contents.
  Release matching folds ASCII case and does not normalize Unicode. Check each
  spelling before permitting transmission.

## Routing and observations

- Use strict confinement for isolation. A gate that rejects a non-strict verdict
  cannot retroactively prevent reads during that job.
- A zero spending limit can block the Claude Code adapter on subscription. Budget warnings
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
  runs took 32–33 s.

## Process and capacity limits

- Keep the helper store and state directories private to one host. A same-user
  write can race a helper hash check. A symlinked slot within the state folder
  can let a failed launch release a worktree lock before end confirmation.
  Linux and macOS process identities can look alike across hosts.
- A writer outside a POSIX job can hold a pipe open past a deadline or abort.
  The caller may wait with the slot occupied. A disappearing Linux process can
  briefly make its record unreadable. On macOS, inspecting an interrupted
  generation during recovery can retire a live service and leave its end unconfirmed.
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
  whose own configuration sets Git LFS filters or non-inert `lfs.*` keys (`unsafe_git_configuration`). Clean Windows
  checkouts with tracked symlinks (`core.symlinks=false` text stubs or plain relative Windows NTFS
  symlinks) and Git for Windows' `lfs.repositoryformatversion` metadata key are accepted.
- **More than 32 test commands and very long histories:** Automatic setup stops above 32 test
  commands and asks for explicit `--test-command` / `--test-reports`. Unbounded history inspection
  in `temrax observe` and `temrax ui` slows down on repositories with over 100,000 commits until
  windowed history collection lands.

## Command line

- An unknown command reports `unknown_command` and points to `temrax --help`.
  The message does not name the word it did not recognize.
- `init` and `deliver` look for GitHub CLI only in its default Windows folder
  and, elsewhere, in `/usr/bin`, `/opt/homebrew/bin` and `/usr/local/bin`.
  Another installation, such as one from MacPorts, is refused as `missing_gh`.
- `temrax review status` needs the checkout, pull request number, repository name
  and role. In a GitHub checkout it also needs `--vcs github` and the absolute
  path of `gh`. Without `--profile` it does not check the reviewer's family.
  Delivery does not need the command, because `temrax deliver` reads the required
  reviews itself.
