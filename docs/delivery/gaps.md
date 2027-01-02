# Open gaps

Read these limits alongside the [guarantees](guarantees.md). The
[release notes](../../CHANGELOG.md) describe each published version.

## Known limits

- **Git hosts.** One user can deliver directly on other supported HTTPS or SSH Git hosts.
  The GitHub integration supports `github.com` and, for one user, `*.ghe.com` and
  GitHub Enterprise Server 3.21 or newer via
  `temrax init --github-host <hostname>`, storing `githubHost` in configuration version 10 or later,
  rechecking the default-branch tip's `githubHost`, refusing local/`file://`/`http://` origins
  before API calls, stopping local and fetched `https://` queue checks, reconciling `--config-dir`
  and checkout hosts in `doctor`, routing QA order reads to the confirmed host, and handling
  unknown Enterprise Actions app IDs fail-closed — verified against recorded answers, not yet on a
  real Enterprise server. The GitHub App, team mode, `teamCheck` (`team_check_host` enforced
  across `init --team`, `team checkout`, and `doctor`), and the queue server check stay restricted
  to `github.com` (`enterprise_unsupported` / `team_check_host`). Known limits for later: delivery
  and QA sign-in advice omits `--hostname <host>` for custom hosts, and manual `workflow_dispatch`
  runs on an Enterprise host without active `teamCheck` stay outside supported team checks. See
  [GitHub Enterprise for one user](../design/vcs-github.md#github-enterprise-for-one-user).
- **Git submodules.** Verification and direct delivery for one user can use initialized,
  clean submodules if their pinned commits stay unchanged. Temrax reads the objects
  locally. It does not fetch missing submodules. A direct push still needs the server.
  The limit is eight levels and 128 submodules.
- **Linked worktree inside an ignored folder.** Putting a Git worktree of the same repository inside
  an ignored folder of the checkout (such as `.worktrees/`, `worktrees/`, or `.claude/worktrees/`)
  causes Vitest and Jest to discover and run that worktree's tests — and `node --test` does the same
  in an ignored folder without a leading dot. Temrax rejects test evidence when it identifies
  a counted test file inside a nested linked worktree. Some reports omit source paths.
  Put delivery worktrees beside the project folder after fetching the default branch
  (`git worktree add --no-track ../<name> -b <branch> <remote>/<default>`, or the local default
  branch when there is no remote).
- **Platform trials.**
  - **Linux:** of 137 open-source projects in our [first verification trial](../../CHANGELOG.md#110),
    100 showed a command starting. We inferred three more starts from timeouts. In all,
    57 reached a build or test tool and 17 passed. We saw missing tools in 25 projects
    and an incompatible version in 6.
  - **macOS (Apple Silicon):** in our hosted macOS trial across 20 repositories, 11 started a
    command compared with 15 on Linux (the 4-project gap was missing Go, PHP, and `uv` on the Mac
    image; once installed, all 4 started). Hosted runs used administrator accounts with system
    integrity protection off. The [Mac desktop trial](#qualification) used a standard account
    with protection on.
  - **Windows:** Windows 11 x64 upgrade and installation runs passed with Smart App Control on.
    PowerShell may refuse `npx` until the execution policy allows scripts (use `npx.cmd`). Windows
    arm64 is unsupported.

## Verified

Read these limits alongside [Criteria and Verified](criteria.md) and
[What a green delivery establishes](guarantees.md).

- **Unnamed requirements without a review.** Without a required review, Temrax checks only the
  criteria the agent wrote into branch commits, so anything you asked for that the agent omitted
  stays unseen. In single-user mode, [turn on review](../../packages/cli/README.md#turn-on-review)
  and save your request as a UTF-8 file outside the checkout. Pass it with
  `temrax review run --request-file <file>` so the reviewer can compare the criteria and test
  code with your request. If another round needs authorization, give `temrax review authorize`
  and `temrax review run` the same `--request-file <file>`. Keep the original file to avoid
  changing the request when copying it between systems.
- **Fixed values that slip through.** Temrax stops once and does not count a single-line literal
  expected value written directly in a reporting call as proof (`fixed_value`), leaving the
  delivery **Checks passed, proof open**. Because it does not parse the language, some hardcoded
  values can still slip through—for example a literal in a call split over several lines, a format
  call with a literal argument (such as `fprintf(f, "name=%s\n", ...)` in the C row of
  [Reporting values from tests](criteria.md#reporting-values-from-tests)), a value passed through a
  variable, constant, or own helper, or one paired with a second computed reporting call for the
  same name. Require an independent code review or inspect the test diff when you need to confirm
  that tests compute what they report.
- **Visual appearance and pictures.** Criteria are proven only by a test-reported text value, a
  required check command, or a newly added line in a file; separate
  [image checks](../image-checks.md) cannot prove a criterion. Mark visual or layout requirements
  `Criterion <name> open: <reason>` (delivery lands as **Checks passed, proof open**) and pair
  them with image checks where needed.
- **Review host and queue workflow limits.** Required reviews—including review-backed **Verified**
  with `--request-file`—do not run on GitLab, Bitbucket, Gitea, or other non-GitHub hosts (on
  GitHub, single-user review supports `github.com` and a configured GitHub Enterprise
  `githubHost`, the latter verified against recorded answers rather than a live Enterprise server).
  Update any GitHub merge-queue workflow to Temrax 1.6.1 or newer before sending criteria-bound approvals,
  or the older workflow refuses them as `record_stale`.
- **Test values that never reach Temrax.** For tools without a built-in report hook,
  Temrax passes the report file path in `TEMRAX_PROOF`. If a runner drops the variable or a
  container cannot write to that path, a passing test can leave the criterion open. Check
  that the test process has the variable and write access to the same file.
  Playwright with the simple setup cannot report values yet. With a Playwright project command,
  report from Node test code. Browser code cannot write the file.
  For built-in hooks in Vitest, `node --test`, pytest, Go and Gradle with JUnit 5, see the
  versions and examples in
  [Reporting values from tests](criteria.md#reporting-values-from-tests).
- **Short Git history (shallow clones).** A shallow clone can omit `Criterion` commits on the
  branch, leaving delivery as **Checks passed, proof open** until the missing commits are fetched.
  Run `git fetch --unshallow` locally when `temrax deliver` advises it, and fetch full history
  (`fetch-depth: 0`) in CI or merge-queue workflows that check reviews with criteria.
- **Reverting a verified change.** A change that you revert later still counts as a landed
  **Verified** change. Temrax does not connect a revert with the delivery it takes back.

## Review coverage

A [review verdict](../design/verdict-record.md) binds only direct imports the reader resolves.
A computed path or an unrecognized alias can leave even a protected dependency out of the key.
A change to `review.second.tags` alone on the base escapes the comparison in
`sameRequiredPaths` (`#609`). If a round grant predates the binding of `review.required` and
`qa.required`, request a fresh grant.

## Supported projects

- **Path-scoped test commands (`paths`).** Project test commands in `evidence.stack.commands[]`
  may declare `paths` to narrow verification to matching changes (omitted commands appear under
  `skippedCommands` and in the gate report; unmapped paths, config edits, or wrapper edits fall back
  to running every command, while an empty diff stops with `no_change`). The project owns that list,
  and a forgotten dependency can leave a failure unseen. Known limits for later (`#541`): a tracked
  symlink ancestor in JavaScript or Python reference resolution falls back to the full QA scope, an
  apostrophe inside a JavaScript import path or a `#` hash alias/comment can miss narrowing,
  `-`/`_` normalization applies to relative reference names, `skippedCommands` is omitted when
  verification stops early with `folder_missing` or `report_tracked`, and `tool_missing` is
  reported ahead of `no_change`.
- **Other languages and tools.** A [project test command](../design/test-commands.md) can
  report cases in `junit-xml`, `trx`, `jest-json`, `go-json` or `rspec-json`. A required check
  [without test cases](configuration-contract.md#project-commands-and-github-checks) counts
  as one check. Its exit code alone cannot tell you which tests ran.
  Automatic presets in `temrax init` cover [JavaScript and TypeScript](../technologies/javascript.md)
  (npm, pnpm, Yarn, Bun; `node --test`, Vitest, Jest, Mocha, Playwright),
  [Python](../technologies/python.md) (`uv`, Poetry, Hatch, Conda, pip/venv, `unittest` via `.config/temrax-unittest.py`),
  [Java, Kotlin and Android](../technologies/java.md) (Maven and Gradle),
  [SDK-style .NET projects (C#, F#, Visual Basic)](../technologies/dotnet.md) (TRX, including .NET
  Framework 4.6.2 through 4.8.1 with VSTest on Windows; classic .NET Framework projects need a
  rebuild and test wrapper), [Go](../technologies/go.md), [Rust](../technologies/rust.md),
  [C and C++](../technologies/cpp.md), [PHP](../technologies/php.md),
  [Ruby](../technologies/ruby.md) (Bundler + RSpec via `rspec-json` and Rails Minitest with `minitest-junit`),
  [Scala](../technologies/scala.md) (sbt; Mill refuses with `--test-command`) and
  [Swift](../technologies/swift.md) (Swift Package Manager; Xcode test targets appear under
  `notRun`, the list of tests setup left out). [Dart and Flutter](../technologies/dart.md) and
  [Elixir](../technologies/elixir.md) have no automatic setup preset: `temrax init` recognizes them
  and lists their tests under `notRun` with the `--test-command` and `--test-reports` setup line.
  Verification runs every configured test command by default unless narrowed with `paths`; setup can still leave uncovered
  folders under `notRun`, a failing command stops later commands, and a matching local run can be
  reused. Filters in the test tool's own settings can leave tests out that `notRun` does not name.
  It names a filter only where it stands directly in a tracked project file. Profiles, inherited
  settings and variables are not resolved. A runner can also skip a file by default. For example,
  Vitest's default file patterns miss `discount_test.ts`, and Go build constraints can exclude a
  test file on the current platform.
- **Naming your own test commands.** A [named command](../design/test-commands.md#setup) replaces
  automatic setup. Compare the setup notice with what your commands actually run. Temrax can
  name suites it found, but it cannot tell whether a script you supply runs them all.
- **Android device tests and non-JVM Multiplatform targets.** Automatic setup for
  [Android and Kotlin Multiplatform](../technologies/java.md) covers host unit tests only
  (`testDebugUnitTest`, `jvmTest`, `testAndroidHostTest`). Instrumented device tests
  (`connectedAndroidTest`, `com.android.test`) and non-JVM Multiplatform target suites (such as
  iOS, native, or browser targets) are named under `notRun` (tests setup left out) and require a
  device, emulator, or matching host OS.
- **Owner decides.** When the target branch [reserves the merge](configuration-contract.md#reserve-the-merge-for-the-owner),
  a successful handover (`verified`) leaves even a writable branch unchanged. Temrax
  skips queue submission and provides no merge command. The owner can still merge on the server.
- **Default delivery.** Delivery has three exit-0 outcomes:
  `merged` (direct fast-forward where default-branch rules and repository merge settings allow it:
  `CREATION`, `DELETION`, and `NON_FAST_FORWARD` rules do not stop it, while squash-only
  repositories land only single-commit branches directly), `enqueued` (submitted to a GitHub merge
  queue where your own CI tests the combined merge group), and `verified` (hand-over: on any other
  protected default branch without a merge queue, or where repository merge settings require a
  hand-over). With JSON `outcome: "verified"`, `temrax deliver` runs the tests and gate without
  writing to GitHub, merges nothing yet (separate from a landed **Verified** proof state), and may
  print a merge command in `next.merge` (`next.merge` can also be `null`). That command pins the pull
  request head alone: check the current base and merge method before running it, because a squash,
  merge commit, rebase, or later base can produce a different commit. Landing the initial setup
  commit also needs a permitted path on a protected branch. Known limits for later (`V1.111`): the
  printed `gh pr merge` command does not add `GH_HOST` / `--hostname` for custom hosts, classic
  branch protection hidden from non-admins can still reject the hand-over merge on GitHub, more
  than five required status checks are summarized in the hand-over message, and an intermediate
  hand-edited `AGENTS.md` block from an unreleased version is not replaced automatically. On GitHub,
  merge queues are available
  for public organization repositories and private repositories on GitHub Enterprise Cloud; see
  [Temrax with your merge queue](your-merge-queue.md).
- **Project test commands inside a merge queue.** `temrax deliver` works
  [with your merge queue](your-merge-queue.md), and your own CI tests the project
  there. The [server check](../design/queue-gate.md) that runs Temrax inside the
  queue refuses the plan of such a project as `tool_missing` (required runner not supported by the
  server check). Team mode (tested internally in [the two-developer merge-queue procedure](github-team.md))
  requires that check, so it does not support project test commands yet. The separate `teamCheck`
  workflow (`#614`, `temrax team checkout` and `temrax team check`) runs project commands on
  `github.com` with `operation.mode` set to `single-user` (using base-only environment variables,
  `skippedCommands`, 1 MiB log groups, two-parent merge commits on single-parent stacked merge
  groups, and base-only standalone wrapper authorization).
- **A command failed without a failed test.** Check the exact command in `temrax.config.json`.
  For example, Gradle's `check` can run additional tasks that fail even when `test` passes.
  A wrapper can also start and then fail to find the required runtime. Read the first error in
  the local file named by `output` if the last lines show only a stack trace.
- **Output of a red test command.** Local delivery names the failed cases the tool reported.
  When Temrax can save the output, it gives the file path in `output`.
  The `teamCheck` workflow step summary
  includes the end of the output (up to 8192 bytes before escaping, inside a 1 MiB log group).
- **External package-manager installations (`V1.179`).** Refining the general `node_modules` rule
  below, package managers such as `pnpm` must live outside the checkout's (and its ancestors')
  `node_modules`, npm global `lib/node_modules`, and `npx` cache; independent external tool
  installations such as `pnpm/action-setup` (`setup-pnpm/node_modules/.bin`) are accepted (coding
  client discovery in `init`/`agents` still skips every `node_modules` directory on `PATH`).
- **JavaScript and TypeScript limits.** `temrax init` automatically configures Jest, Vitest, Mocha, Playwright,
  `bun test` and `node --test` across npm, pnpm, Yarn Classic, Yarn Berry (`nodeLinker: node-modules`),
  and Bun, including workspaces expanded from `turbo`, `lage`, `pnpm -r`, `npm --workspaces`, and
  `npm-run-all`. Yarn Berry Plug'n'Play (`pnp`) and `nodeLinker: pnpm`, unhandled orchestrators
  (`nx`, `yarn workspaces`), other runners (such as AVA, Karma or Cypress) and setups exceeding the
  64-command limit can stop setup. A separate unsupported suite can instead appear under `notRun`
  while the supported tests are configured. A script listed without a command of its own can
  still run through another script. Check the calls in `package.json` before adding another run.
  Check where the package manager is installed (see the exceptions above). Install the tools
  each selected command needs, including browsers for browser tests. If a single file is deleted
  in a linked worktree inside another checkout and code loads it with `require` via a subpath
  under the package, Node falls through to the copy in the outer checkout and Temrax cannot detect
  that (this does not happen with `"exports"`, with `import`, or with a worktree outside the outer
  checkout). If no manifest declares a workspace package and its entry file is missing here, Node
  can still load it from a checkout above. An optional peer dependency that is absent here can
  still come from a checkout above if a test imports it. With `injectWorkspacePackages` and
  `enableGlobalVirtualStore` together, pnpm 11.9 can give two worktrees the same copy of a
  package; turn off the global virtual store and reinstall in each worktree with
  `pnpm install --config.enableGlobalVirtualStore=false --force`. Temrax can miss a nested
  workspace if another option with a separate value comes before `--prefix`, `--dir`, or `-C`. A
  pnpm link to an unrelated package in a parent folder can stop a private app of the same name;
  remove the package of the same name from that parent folder. See
  [JavaScript and TypeScript](../technologies/javascript.md) and
  [real-world project trials](real-projects.md).
- **Team workflow setup and doctor limits (`T1.3 A`, `#616`).** [Required workflow check on GitHub](team.md)
  covers setup via `temrax init --team` and live verification via `temrax doctor` `team.check`.
  With `teamCheck`, open a pull request on GitHub. `temrax deliver` does not automate this workflow.
  `temrax init --team` can emit repository ID `0` if repository metadata is unreadable and does not
  preserve custom hand-formatting of `temrax.config.json`; `temrax doctor` `team.check` reports
  `unreadable` for non-admin members who cannot view bypass actors, flags an exception on any
  matching ruleset even when a second ruleset duplicates the rule, does not verify `CODEOWNERS`
  contents or dismiss-stale-reviews, has no optionless short form, ignores foreign-repository
  workflow rulesets, omits retry-after guidance on `rate_limited`, and treats foreign-origin status
  check IDs as unmatched.
- **Python coverage files in `addopts`.** Projects whose pytest configuration enables coverage by
  default (for example `addopts = --cov=...` with `pytest-cov`) can write `.coverage` into the
  checkout. Ignoring the file keeps it out of Git status. Temrax does not redirect
  `COVERAGE_FILE` outside the checkout.
- **Python virtual environments inside the checkout.** Verification accepts an in-project Python
  virtual environment (such as `.venv/` or `venv/`) under six terms: (1) regular non-symlink
  folders inside the checkout with nothing tracked in Git HEAD or the index (`python_env_tracked`;
  a checkout below a linked parent folder is still accepted), (2) ignored by a
  committed project `.gitignore` — not an uncommitted `.gitignore`, personal excludes, or a
  self-hiding `.venv/.gitignore` alone (`python_env_unignored`), (3) a regular `pyvenv.cfg` whose
  `home` resolves strictly outside the
  checkout (`python_env_unsafe_home` / `python_env_invalid`), (4) a valid interpreter whose symlink
  targets resolve outside the checkout (`python_env_invalid`), (5) activated via `VIRTUAL_ENV` or
  the sole `pyvenv.cfg` folder from checkout root down to the command folder
  (`python_env_ambiguous`), and (6) reported in `pythonEnvironment` in `verify run` and `deliver`
  JSON output (including reused runs) and bound into the environment digest.
  [Python selection](../technologies/python.md#plain-pip--venv-and-in-project-virtual-environments)
  starts with `--python` or `TEMRAX_PYTHON`, then `VIRTUAL_ENV`. An external PEP 405 environment
  works without `--copies`. Next Temrax looks for a project environment. If it finds several,
  verification stops. If it finds none, it can use an active [Conda environment](../technologies/python.md#hatch-and-conda)
  outside the checkout. A linked worktree can use an external environment. Without a selected
  environment it stops with `missing_python` instead of using Python on `PATH`.
- **Go and Composer checkout limits.** If Composer copies a local path package (`symlink: false`)
  instead of linking it, Temrax does not compare the copied files against the checkout; after
  editing that package's PHP files, run `composer reinstall <vendor/package>` to refresh the copy.
  A `vendor-dir` outside the checkout is refused even for a single application with its own
  autoload, so set `config.vendor-dir` to `vendor` inside the checkout and run `composer install`.
  Go can select another copy of a tracked module even if tests do not import it, so list the local
  module in this checkout's `go.work` or remove the unused entry. If the requested Go version is
  missing, the offline `go list -m` lookup has no answer and the tests may download it without this
  check, so run `temrax verify check` again once that toolchain is cached.

## Qualification

- **Fresh installation.** The [installation
  runs](guarantees.md#installation-runs) cover two desktop apps on Windows 11
  and one command-line client on WSL2, on earlier releases, and one scripted
  delivery on hosted macOS runners. The Mac desktop trial used a terminal without
  a client app. The Windows runs used an existing account and measure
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
- **Client sandboxes on macOS.** On a hosted Mac with Apple silicon and macOS 26,
  Temrax 1.1.0 could not finish `init`, `doctor`, either of two `verify` runs or
  `deliver` inside the Codex workspace sandbox or the Claude Code sandbox runtime.
  Both blocked writes under `~/.temrax`. Codex also blocked writing Git objects.
  Even after allowing those writes, both blocked the system query the helper needs.
  The same commands in a plain terminal worked as expected, including rejection
  of the failing test. The delivery used a stand-in for GitHub. In a follow-up with the
  updated CLI, all five commands reported the sandbox restriction in each of the five
  sandbox configurations. A damaged, readable verification record kept its own advice.
  Ask for permission to run just the affected command outside the sandbox.
  [Codex approvals](https://developers.openai.com/codex/agent-approvals-security/)
  let you review that request. In [Claude Code](https://code.claude.com/docs/en/sandbox-setup),
  `sandbox.excludedCommands` can name a specific command. An exclusion applies
  again on a match. The trial did not test either client's interactive approval process.
- **Client sandboxes on Linux.** On Ubuntu 24.04 (`ubicloud-standard-4`, with unprivileged
  user namespaces enabled for Bubblewrap), Temrax 1.1.0 could not finish `init`, `doctor`,
  either of two `verify` runs or `deliver` inside the default Codex workspace sandbox or the
  Claude Code sandbox runtime. Both blocked writes under `~/.temrax`, and Codex also blocked
  writing Git objects. Allowing writes to `~/.temrax` and `.git` cleared `doctor` only:
  Claude Code's Bubblewrap runtime mounted `/dev/null` placeholders inside the checkout
  (leaving `verify` and `deliver` with an unclean tree), and Codex's Bubblewrap runtime
  mounted read-only empty `tmpfs` folders over `.git`, `.agents`, `.codex` and `.aws` inside
  each writable root (blocking `.agents` during `init` and placing an empty `.git` inside
  `~/.temrax`). The same five commands in a plain Linux shell passed, including rejection of
  the failing test. With the updated CLI, the blocked commands report the sandbox restriction
  without advising moving `owners` away, while a readable damaged verification record keeps its
  own advice. Ask for permission to run just the affected `temrax` command outside the sandbox
  (or add a specific command entry to `sandbox.excludedCommands` in Claude Code) rather than
  disabling the sandbox globally. The trial did not test either client's interactive approval
  process.
- **Windows.** Application control can deny the runtime. An installation check
  cannot establish behavior under every policy. Windows arm64 is unsupported.
  An x64 runtime under emulation may still start without a refusal. On a fresh PC,
  PowerShell may refuse `npx` until the script execution policy allows it.
  `npx.cmd` starts without a script. The installation runs used a PC whose policy
  already allowed scripts.
  An 8.3 short name for the user folder in `HOME` and `USERPROFILE` can stop
  delivery before the first test (`adapter_refused`). Try a shell that uses the full path to
  the same user folder, even if that path contains spaces.
- **Linux and WSL.** Live strict Codex reviews have been proven end-to-end on native Linux
  (catching a planted major and approving the clean twin, using `V1.206` alongside `V1.63`'s probe
  prompt); a native Linux desktop installation run remains open. Complete scripted deliveries were
  merged on GitHub-hosted Linux arm64 and in
  Ubuntu, Debian, Fedora and Alpine containers. Several Linux distributions ship an older
  Node.js than the required 24.12 (install Node 24 from NodeSource or `nvm install 24` on
  Ubuntu/Debian, `nvm install 24` on Fedora, or `apk add nodejs npm` on Alpine) and Ubuntu
  22.04 ships Git 2.34 (install Git 2.38 or newer, for example from `ppa:git-core/ppa`).
  WSL1 and WSL2 with Windows interop enabled are unsupported. Disabling interop takes a
  root edit of the distribution's settings and a restart from Windows. In one new
  distribution, Ubuntu's first-start setup stopped responding with interop disabled.
- **Mac desktop.** We tested the 26 December preview on macOS 27.3.1 (Apple M4 Pro) with
  a standard account and System Integrity Protection on. The test material carried the
  download mark. macOS started the helper. `temrax doctor`, JavaScript with Vitest, Swift,
  interruption, a seven-minute run and the upgrade from 1.0.0 passed. No job remained in
  `launchd`. This trial used a terminal. The separate hosted trial above covered client
  sandboxes. Interactive approvals and reviews on the desktop remain untested. Nobody
  watched for a background notice, so whether one appears is open.
  A client app started from the Dock may not see the shell's
  `PATH` (for example tools installed via `nvm`, `pyenv`, or Homebrew) and so not
  find `node`, `gh`, or a project's build tools; when that happens, Temrax advises starting Temrax
  with the same `PATH` as your shell. The [hosted product
  run](https://github.com/temrax/temrax/actions/runs/50499293024) counts as the
  macOS 15 measurement. It used administrator accounts with system integrity
  protection disabled. The two kernel interfaces are undocumented. Supervision
  needs the user's desktop sign-in. Headless use and a remote shell without a
  desktop sign-in are refused.
- **Managed Macs.** No run on a managed Mac exists. For a future managed run,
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
  tracked symlinks, or unreadable text (and in team mode an unattested QA result stops with
  `binding_mismatch`). It does not rebuild the plan under today's
  provider release or reject omitted base files. Replan after restricting access. Keep QA inputs within the
  permissions of every provider that could receive the plan in a review. A file
  filter on the review checkout alone cannot protect text in the prompt.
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
- **Image checks (`#526`).** Enforced [image checks](../image-checks.md) (`--from-tests` and QA
  `IMAGE` demands) apply only to single-user `temrax deliver` (not direct `temrax gate`, team
  gates, or GitHub merge queues). Checking supports OpenAI only via the Responses API or native
  Codex (no WSL, no other providers). Setting `attachments: true` applies to the whole OpenAI
  provider release, and Temrax cannot redact pixels or image metadata. Limits: up to 8 static PNG,
  JPEG, or WebP files at most 5 MiB each (`tall_picture` warning above 2048 px), 16 KiB per test
  request, 256 requests per batch, and at most one repetition after a failing answer for identical
  pictures and claims.

## Verification and local trust

- Agents do not reliably stop on a refusal. In three of four delivery refusals
  observed on earlier releases, the agent changed an ignore rule, a Git setting
  or the line endings of every file and delivered again. Temrax then checked the
  changed state. Look for such changes before you rely on the merge.
- **Changes undone during one command.** Within one run Temrax asks Git once for refs, settings and
  origin and asks again after its own writes, after every command of the project and before a
  decision, a merge or a push. It does not notice a change that somebody with your rights makes
  and takes back between two of these moments, nor one in the Windows helper files after their check.
- **What the clean-folder check misses.** In a folder with tracked files, an untracked
  `.gitignore` can ignore itself and whatever its rules match. A folder ignored as a whole is
  not looked into. A file or folder named `.git` inside a tracked folder is not seen.
  On Windows, an untracked `.gitignore` file inside a folder whose name ends in a dot is not seen
  when a run checks whether existing untracked ignore files changed.
- **Ignored files during verification.** On supported local Linux and macOS filesystems, a second
  scan in the same run can reuse an ignored file's digest. This relies on the filesystem reporting
  changes through file identity, mode, size or timestamps. Windows reads the file again.
- Use trusted executables outside the checkout. Local callers can supply a Git
  executable before provenance checks. Launcher checks read recorded install
  integrity without rehashing the entire installed tool. Check the installation
  independently if it may have changed.
- A tracked symbolic link only records its target path in Git, so changes to a file outside the
  checkout could escape a reuse check. Shipped commands do not supply reuse grants.
- Copying excluded contents to an allowed path can expose those contents.
  Release matching folds ASCII case and does not normalize Unicode. Check each
  spelling before permitting transmission.
- **Company-host and setup limits (for later):** Temrax's config-free Git calls ignore
  `safe.directory`, so repositories on network drives or owned by another OS account are refused
  even when plain `git` works; `--test-environment NPM_TOKEN` stays refused for credential safety
  (affecting Yarn 4 `npmAuthToken`); Prettier JSON-specific `overrides` can still differ from
  generated JSON formatting; and Bun repositories with zero recognized test files refuse with
  `stack_unknown` instead of emitting a generic Bun command.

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
- **Merge queue.** The page can show the time GitHub confirmed the merge. That time does
  not extend the period used to assign work to the change. Work done while the change waited
  in the queue is not counted toward that change.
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
- **A session that reads in a folder of an unnamed merge.** When somebody merged a change to main without a pull
  request number in its subject, a later session that reads in that folder can lose part of its cost without a
  partial-cost mark.
- `temrax observe` and `temrax ui` read the full first-parent history of the
  main line without a time cut-off. On a very large repository (`microsoft/vscode`,
  ~89,600 first-parent commits and ~43,900 pull-request landings on Windows 11),
  the initial full collection took 153 s and subsequent `observe` and `ui` runs took 32–33 s in
  that trial. Those times measure collection. `temrax ui` keeps the last complete page on disk
  while a newer refresh runs or if a refresh fails. A verified change can still have an unknown,
  partial, or upper-bound cost or duration when local records, session marks, model prices, or
  GitHub timings are missing.
- Only the live page lets you save settings and enter keys. A saved file, SSH, CI and coding
  agent sessions do not offer these actions. **Works** lasts only for this live session.
  When you start a new one, a stored key shows **Set, not checked yet** until the vendor
  confirms it again.

## Process and capacity limits

- Keep the helper store and state directories private to one host. A same-user
  write can race a helper hash check. A symlinked slot within the state folder
  can let a failed launch release a worktree lock before end confirmation.
  Linux and macOS process identities can look alike across hosts.
- An outside process writing to a Linux or macOS supervised job's pipe can hold it open past a
  deadline or abort, leaving the caller waiting with the slot occupied. A disappearing Linux process
  can briefly make its record unreadable. On macOS, inspecting an interrupted generation during
  recovery can retire a live service and leave its end unconfirmed.
- A single failed status check by the helper can leave the end of a running job unconfirmed.
  Its slot stays reserved until Temrax can confirm that the job ended. `temrax slot reap` then frees
  it. If Temrax keeps the slot because the helper itself is gone, end the job's processes first and
  use `temrax slot release --operator`. `temrax doctor` prints both commands for the affected folder.
- On Windows, [helper loss](windows-job-containment.md) can yield crash cleanup
  without a normal end receipt. A scanner holding a lock file can make slot state temporarily
  unreadable. Temrax retries publishing the helper for up to 5 s within the job deadline.
  When Temrax checks the copied helper, the helper has 15 s to start. If a reservation is
  held, `verify` and `deliver` omit the advice about antivirus scanners that `doctor` gives.
  On a held reservation, `doctor` still
  prints generic held-launcher advice. On macOS, code-signature failures do not auto-retry
  within one run. On Windows, if an older version of Temrax reports `occupied` during
  a review, a QA run or `temrax route` after a newer version has run, update every installation of
  Temrax on that computer.
- A refused PostgreSQL container lease can leave a hold until recovery or
  operator release. An interruption during acquisition can leave a database
  and role behind. Check those resources before reusing the environment.

## Large repositories

We measured Temrax on six real monorepos (21,745 to 65,612 tracked files, up to 174,260 commits,
on Windows and Linux) and ran a full end-to-end delivery on a 25,015-file repository.

- **Measured delivery:** On the 25,015-file repository we ran `temrax init`, `verify run` and
  `deliver` through to merge in single-user mode. With a fast test command on Windows,
  verification took about 37 s and delivery about 73 s. `temrax init` indexes `.NET` project
  trees instead of rescanning all paths per project, lists all refusals largest-first, and
  follows or reports tracked `.claude/skills` links.
- **More than 64 test commands:** Automatic setup stops above 64 test commands and asks for
  explicit `--test-command` / `--test-reports`.
- **Review history.** Reading 5,000 stored reviews took about 26 seconds in our Windows test.
- **Review and QA on large repositories:** `temrax review run`, `temrax qa`, and `temrax route`
  stream Git tree metadata, fetch blobs selectively, and fill up to 50,000 entries and 64 MiB by
  priority (changed files, direct imports across JavaScript/TypeScript, Python, Go, Java, Kotlin,
  and Rust, C# fill-only context, and metadata-only `listing` entries for remaining paths). Known
  limits for later: paths beyond the fill budget appear only as metadata in `listing` (not file
  bodies); required items (changed files and mandatory entries) or omissions exceeding 50,000
  entries or 64 MiB can stop the job with `view_refused`. Split the change so the required files
  and the list of omissions fit. Go module discovery caps at 200 `go.mod`
  files; binary files with ASCII case collisions can still overflow budgets; excluded directories
  deeper than 64 levels stop traversal; provider prompt limits still apply; and existing pending
  pull requests in Go, Java, Kotlin, or Rust require one fresh approval once newly resolved direct
  imports enter the content key.
- **Submodules and Git LFS filters:** `verify plan` and `verify run` report
  `unsupported_submodule` for a new or changed pin, an uninitialized submodule, a missing
  commit or a submodule checkout with changes or untracked files. Unsupported paths,
  non-inert submodule Git settings and LFS pointers inside a submodule can also stop
  verification. Temrax refuses a repository whose own configuration sets Git LFS
  filters or non-inert `lfs.*` keys
  (`unsafe_git_configuration`). Clean Windows checkouts with tracked symlinks (`core.symlinks=false`
  text stubs or plain relative Windows NTFS symlinks) and Git for Windows'
  `lfs.repositoryformatversion` metadata key are accepted.
- **Long paths and ignored folders (`V1.195`):** Long paths over 260 characters, empty untracked
  folders, and parent folders containing only whole-ignored subfolders are accepted (with
  `.git/info/grafts` ignored; an empty folder above declared outputs triggers a fresh rerun rather
  than reuse). Known limits: ignored-folder walks cap at 100,000 entries per untracked folder (23
  levels, 3,900-byte UTF-8 paths); untracked self-ignoring `.gitignore` files and `.git` inside
  tracked folders stay unseen; partial clones (`--filter=blob:none`) with a changed
  `temrax.config.json` refuse on missing base blobs; and minor fail-safe edge cases (case mismatch
  under Windows `core.ignoreCase=true`, hidden sibling `.gitignore` in `tool-folders`, or deleting
  only a report file inside a declared directory output) may skip an `init` `open` warning or
  trigger a fresh rerun without producing a wrong green.

## Command line

- Default branch names must use 1–255 ASCII letters, digits, `.`, `_`, `-`, and `/`. Any other
  default branch name (for example `dévelop`) stops setup and delivery with `branch_unsupported`.
  Known limits for later (`#502`): past retry-after deadlines from GitHub are not filtered against
  the current clock before printing; when both `assignment_missing` and `verify_stale` occur
  together, delivery prints only the QA prompt; proxy HTTP 407 and SSO HTTP 403 on a failed
  closed-PR lookup fall back to the generic closed-lookup notice (rate limits keep their remedy);
  and a missing `git` executable during `temrax init` is reported as a non-Git folder.
- An unknown command reports `unknown_command` and points to `temrax --help`.
  The message does not name the word it did not recognize.
- `init`, `qa` and `deliver` target the repository's default branch on GitHub (`github.com` or a
  confirmed `githubHost`) and look for GitHub CLI only in trusted installation locations: on
  Windows, `C:\Program Files\GitHub CLI\gh.exe` and the system account's Scoop installation; on
  Linux, `/usr/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, `/snap/bin/gh`, Linuxbrew's standard
  prefix, NixOS (`/run/current-system/sw/bin`), and the default Nix profile
  (`/nix/var/nix/profiles/default/bin`); on macOS, `/usr/bin`, `/opt/homebrew/bin`,
  `/usr/local/bin`, and `/snap/bin/gh`. Another installation, such as MacPorts or a per-user Nix
  profile, is refused as `missing_gh`. Single-user setup, local verification, observation, UI, and
  conditional fast-forward delivery on other HTTPS/SSH Git hosts (GitLab, Bitbucket, Gitea, and
  self-hosted servers) run without `gh`, without checking host merge/pull requests, approvals, CI
  checks, or merge queues; team mode, required reviews, required QA, approvers, and merge queues
  stay on GitHub.
- Inside a pull request's checkout, `temrax review status` runs without options and checks family
  eligibility for the detected authors automatically. When targeting another repository outside the
  current checkout, it requires `--repository`, `--pull-request`, `--repository-name`, `--role`,
  and (on GitHub) `--vcs github` and the absolute path of `gh`, and needs both `--authors` and
  `--profile` to check family eligibility. Delivery does not need the command, because
  `temrax deliver` reads the required reviews itself. Known limits (`V1.63` + `V1.86`): automatic
  author detection from session marks misses work written without a mark (by hand, by a nested
  client, on another computer, before branch creation, or cherry-picked — pass
  `--author <family>[:<model>]`); `temrax keys set` checks only that the vendor accepts the key
  (not available credit), and jobs still follow symlinks to `keys.env`; and under
  `readConfinement: "non-strict"`, `temrax agents` reports Codex as `ready` without a qualification
  probe.
