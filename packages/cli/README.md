**Agents build. Evidence decides.**

Temrax is an open-source, provider-neutral CLI for verifiable agentic software delivery.

It compares named criteria against values reported by your tests, and checks that required tests, independent code reviews, and approvals still apply to the exact change about to merge.

Works with Codex, Claude Code and Antigravity.

Temrax is open source under the Apache-2.0 licence, maintained by one person, Bruno Persi, with no company behind it.

[Installation and first pull request](https://github.com/temrax/temrax#readme) in the main README.
For host prerequisites, common first-hour stops, and removal, see
[What Temrax needs and what it does](https://github.com/temrax/temrax/blob/main/docs/delivery/needs.md),
[When the first check stops](https://github.com/temrax/temrax/blob/main/docs/delivery/first-check.md), and
[When setup or delivery stops](https://github.com/temrax/temrax/blob/main/docs/delivery/when-it-stops.md).

# The `temrax` command

`temrax <command> [options]` is the primary contract of Temrax. It provides these commands:

- `init` sets up a single-user project.
- `deliver` runs required tests, compares named criteria against reported values, checks required
  reviews, and passes the evidence to the gate for a ready GitHub pull request (or a pushed branch
  on other supported Git hosts for one user). On landing, its message prefixes today's line with
  `Verified: ...` or `Checks passed, proof open: ...` (older projects without criteria keep today's
  message unchanged) and adds a `"proof"` field.
- `image` checks static pictures directly or from test runs with `image check`.
- `qa` plans tests for a pull request from its merge base and order.
- `agents` shows who works here, who reviews whom and what would stop a review.
  `agents models` lists the available models and effort levels. `agents set` changes the choices
  in `temrax.config.json`. `agents apply` turns review on or off and `agents review` assigns reviewers.
- `keys` shows which vendors are connected by an API key, `keys set` asks for one hidden in the terminal
  and `keys remove` takes one out.
- `route` runs one router job standalone and writes its `result.json`.
- `doctor` qualifies the host: launchers, clients, the WSL distribution and jobs whose end is not
  confirmed.
- `observe` journals the telemetry of a repository on this host and writes its observation report.
- `ui` shows the last complete figures. While connected, the live tab watches for changes
  and rechecks inputs every minute, including project settings and Git references.
  Use `ui --file` for a snapshot.
- `team checkout` and `team check` run the required GitHub Actions workflow configured by `teamCheck`.
- `slot` runs a command in a load slot or the exclusive window of this host and offers the slot
  API's `status`, `cancel`, `reap` and the operator's release.
- `verify` plans, approves, checks and runs the verification of a checkout against its base.
- `review` plans and runs the round of a review role on a pull request, writes its record and
  reports it.
- `gate` reports its decision and merges when allowed unless the project reserves the merge for its owner.
  `gate accept` records an approver's acceptance at a terminal; `gate records` writes the
  operator's contract choice and checks the records a merge queue run is to judge from.
- `host` marks this host as personal for the subscription of named providers, or removes the mark.

`temrax` without a command, `temrax --help` and `temrax -h` print the usage and exit 0.
`temrax --version` (or `-v`) prints the installed package version on one line and exits 0.
Started with a Node.js before 24.12, every command names the version it needs on standard error and
exits 3. Only `temrax observe hook` stays silent and exits 0.

Help, `agents apply`, `agents review`, `agents set` and `agents models` print plain text.
So do `agents` and `keys` without `--json`. Every other command, and every refusal, writes one
JSON line to standard output.

In an interactive terminal, `init`, `doctor`, `observe` and `deliver` announce their first step
on standard error. This start message stays off for agent calls, CI and redirected streams.

Options are an allow-list: `--name value` or `--name` for a flag; positional arguments but for the vendor
of `keys set` and `keys remove`, `--name=value`, unknown options and repeated options
other than a list option (named below) are refused (`invalid_option`). A refusal names its code and
never repeats an input value. Outside `temrax keys` (which suppresses unknown option names so a pasted
key cannot be echoed), it repeats the name of an unknown option when that has 2 to 40 characters
behind `--`, all of them small letters and single hyphens between them.

## Exit codes

| Code | Meaning                                                                                                                                            |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | Completed, and the domain answer allows: an approving review, a finished report, every doctor check passed                                         |
| 1    | Completed technically, and the domain answer blocks: changes requested, a blocked or owner-needed report, a blocked doctor check                   |
| 2    | The router job is blocked (`result.json` has `status: blocked` and a `cause`), or QA stopped with `plan_refused` after its single correction retry |
| 3    | Refused before any job: unknown command, command of a later phase, invalid option, refused configuration                                           |
| 4    | Unexpected failure of the CLI; the output line names only the error class (including `EPERM`, `EBUSY`, and `EACCES` host file locks)               |

A finished review that requests changes (1) is never confused with a job that could not run (2).

Use `temrax <command> --help` to see a command's usage without starting it.

## Places

Temrax keeps local data under `<home>/.temrax` by default. The table shows the locations
for the user running the CLI.

| Place                                 | Content                                                                              |
| ------------------------------------- | ------------------------------------------------------------------------------------ |
| `<home>/.temrax/keys.env`             | The only key file the CLI reads                                                      |
| `<home>/.temrax/helpers`              | Versioned helpers. Set `TEMRAX_HELPER_STORE` to use another absolute folder          |
| `<home>/.temrax/state/verify`         | Verification records and test reports                                                |
| `<home>/.temrax/state/router`         | Review results and job records                                                       |
| `<home>/.temrax/state/observation`    | Project journals and reports                                                         |
| `<home>/.temrax/state/models`         | Local model lists                                                                    |
| `<home>/.temrax/state/config-locks`   | Temporary locks for changes to project settings                                      |
| `<home>/.temrax/state/team-rulesets`  | GitHub ruleset files for team setup                                                  |
| `<home>/.temrax/state/tmp`            | Checked private root for disposable work, independent of the system temporary folder |
| `<home>/.temrax/state/slots/git`      | Supervisor job directory of the Git reader                                           |
| `<home>/.temrax/state/slots/native`   | The one supervisor job directory every native CLI reviewer shares                    |
| `<home>/.temrax/state/checkouts`      | Fresh read-only checkouts of each CLI attempt and the profile probe's files          |
| `<home>/.temrax/state/qualifications` | The remembered qualifications of the `strict` read confinement, one record per key   |
| `<home>/.temrax/state/execution`      | The slot state of `temrax slot`, its job directories and the operator log            |
| `<home>/.temrax/state/ui`             | The last complete snapshot of `temrax ui`, one file per project                      |

The settings `execution.slots.stateDir` and `evidence.verify.stateDir` choose a folder
under `state/execution`. For `temrax observe`, command options and `TEMRAX_OBS_*` variables
can name other sources and a store for the specified repository.

On Windows, `temrax host` records the personal-host mark in
`%LOCALAPPDATA%\Temrax\host\personal-host.json`. Elsewhere it uses
`<home>/.temrax/state/host/personal-host.json`. On Linux a browser installed as a snap
opens a copy of the page in `~/snap/<browser>/common/temrax/`. See
[what Temrax writes and reads](https://github.com/temrax/temrax/blob/main/docs/delivery/needs.md#what-temrax-writes-and-reads-on-the-computer).

On Windows the CLI creates `state` with an access list of its own that only the current user can
write; the supervisor refuses a job directory that others can write. A job directory is the folder
in which the supervisor keeps the records of the jobs it starts there; the `slots` in its path is
no slot of the slots package.

### Keys

A key **name** comes from the configuration (`credentials.names[]`, `models[].credentialName`),
always in the `TEMRAX_` form. Its **value** comes from exactly that variable of the environment, or,
when the variable is absent or empty, from the same name in `<home>/.temrax/keys.env`:

```text
TEMRAX_EXAMPLE_ANTHROPIC_KEY=...
```

[`temrax keys set`](#temrax-keys) puts a key there. A job reads the file only when it needs a key
(`api-first`), in dotenv form. All projects of the user share the file: a `TEMRAX_` name that the
configuration does not know is passed over, and a name of any other form refuses the whole file
(`key_file_refused`). No other variable
(`ANTHROPIC_API_KEY`, `OPENAI_API_KEY` and the like), no other file (a repository's `.env`, a
`keys.env` elsewhere) and no other name is read. A missing key stops `api-first` before any call
(`key_missing`) and never switches to the subscription. Key values never appear in the output, in
`result.json` or in the answer file; the CLI child under API billing receives its one key as its
provider's variable. The key file is a denied path of every CLI reviewer.

## What the computer needs

For GitLab, Bitbucket, Gitea or another supported HTTPS or SSH Git server, follow the
[other Git hosts guide](https://github.com/temrax/temrax/blob/main/docs/delivery/other-hosts.md).
One user can deliver a pushed branch directly with Git, without `gh` or a pull request.

- Node.js 24.12 or newer 24.x, or 26.x, with npm.
- Git 2.38 or newer at its usual place. A project with other line ends in its checkout than in its commits needs 2.41.
- For GitHub, GitHub CLI in `/usr/bin`, `/usr/local/bin` or `/opt/homebrew/bin`, signed in with `gh auth login`. On Windows it is the
  installer's folder (or Scoop in your account).

Many Linux systems install an older Node.js by themselves:

- **Ubuntu 22.04, 24.04 and Debian 12:**

  ```sh
  curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash - && sudo apt-get install -y nodejs
  ```

- **Fedora 45:** install [nvm](https://github.com/nvm-sh/nvm#installing-and-updating) and run `nvm install 24`. The package
  `nodejs24` leaves the command `node` at version 22.
- **Alpine 3.25:** `apk add nodejs npm` is new enough.
- **macOS and Windows:** use the installer from [nodejs.org](https://nodejs.org).

Ubuntu 22.04 also brings Git 2.34, with which no delivery can land. A newer one comes from the "Ubuntu Git Maintainers":

```sh
sudo add-apt-repository ppa:git-core/ppa && sudo apt-get install -y git
```

For pnpm projects, install `pnpm` outside the checkout's (and its ancestors') `node_modules`,
npm global `lib/node_modules`, and `npx` cache (for example with `corepack enable`, the standalone
installer, or an independent external installer such as `pnpm/action-setup`). Temrax skips project
and global `node_modules` folders on `PATH` and reports `tool_missing` if `pnpm` only lives there.

## `temrax init`

For GitHub, run `temrax init` from the trusted root of the checkout on the current
default branch. Temrax takes the name of that branch from GitHub, for example `main`,
`master` or `develop`. Setup checks for a project it can test, access to the GitHub
project and a working process launcher before it writes. The explicit directory form
`temrax init --repository <absolute-directory>` omits those preflight checks.

Single-user support is built for GitHub Enterprise, proven against recorded answers, not yet on a
real server. For `*.ghe.com` or Enterprise Server 3.21 or newer, sign in with GitHub CLI on your
host, check the name reported by setup, and confirm it with `temrax init --github-host <hostname>`
(an exact lowercase DNS hostname; malformed values refuse with `invalid_option` before checking
`origin`, and `github_host_mismatch` names the expected host). Publish `githubHost` in
configuration version 10 or newer on the default branch, fetch that branch, and check that `origin/HEAD`
points to it (`git remote set-head origin --auto` after a rename). The origin must match the
configured host exactly (local paths, `file://`, and `http://` URLs are refused). The GitHub App,
team mode, `teamCheck` (`init --team` refuses an Enterprise origin with `team_check_host`), and the
server queue check stay on `github.com`.

The new single-user configuration requires verification and the local gate.
It leaves review paths empty. Setup appends delivery instructions to `AGENTS.md`,
imports them from `CLAUDE.md` and installs read restrictions in `.claude/settings.json`.
Where a project has these files already, setup adds its part, keeps everything else and names them
under `extended`. Settings without a readable list in `permissions.deny` stay as they are, and
`addByHand` holds the entries. When one of the two instruction files is a link to the other, the
section goes into the one file and needs no import.
Gemini CLI reads `GEMINI.md` and not `AGENTS.md`. Only where somebody uses it does setup write a
`GEMINI.md` with the import `@./AGENTS.md`, or add that line to the one that is there: the project
has a `GEMINI.md` or a `.gemini` folder, or `gemini` is on PATH. Nobody else gets the file. A
`GEMINI.md` that is a link, and a project whose `.gemini/settings.json` names `AGENTS.md` under
`context.fileName`, stay as they are.
Some tools fill a folder anew and hide it with a `.gitignore` of its own: Husky writes `.husky/_/` at every
`npm install`, pytest, Hypothesis, ruff and mypy keep a cache, and uv makes `.venv/`. `git status` shows
none of them, but a verification stops there, because it counts only what a `.gitignore` of the project ignores. Where
the project uses such a tool, or its folder lies there, setup adds the missing line to the `.gitignore` in the root.
The same holds for `.kotlin/` and `.quarkus/` of a build and for the build folder of Meson that lies there. Every project gets
`**/.claude/settings.local.json`: Claude Code writes that file when somebody allows a command for good, and ignores it only in the list of
that one person. `CLAUDE.local.md`, `.claude/agent-memory-local/`, `.claude/scheduled_tasks.lock`, `.bundle/`, `vendor/bundle/` and
`*.egg-info/` get a line where they lie.
`gitignore` names the lines. When setup cannot add them, because the file is a link, has uncommitted changes or
cannot be written, `written` is `false` there and the output says what to add. A line that would cover a tracked file or help nowhere is never added.
`open` names each folder at which a verification still stops, with the reason (such as a closer
`.gitignore` taking it back in). When Husky's `.husky/_/` is ignored in the project `.gitignore`, an
otherwise empty `.husky/` folder without committed hooks does not stop verification.
`open` also names a folder that lies there and hides itself with a `.gitignore` of its own when setup does not know its tool. It
adds no line for that one, since only you know whether the folder belongs to the project.
It also installs three commands for coding agents as `.claude/skills/<name>/SKILL.md` and
`.agents/skills/<name>/SKILL.md`, the second with `agents/openai.yaml` beside it. The `clients` list reports command-line tools found on
PATH. In a typical fresh setup (without linked instruction files), setup writes all thirteen files
even when only desktop apps are installed (plus `.gitignore` when updated, and `GEMINI.md` as the
fourteenth where Gemini CLI is used).

| Command         | What it does                                                               |
| --------------- | -------------------------------------------------------------------------- |
| `temrax-spec`   | Turns raw requirements into a plan with milestones in `docs/plan/`         |
| `temrax-define` | Lists the packages of a milestone, or writes the acceptance of one package |
| `temrax-ship`   | Delivers one package with `temrax deliver`                                 |

In Claude Code and Antigravity type `/temrax-spec`. In the Codex command line and IDE type
`$temrax-spec`, in the Codex app use `@`. The commands are meant to run only when you call
them. A setting in the installed files keeps them from starting by themselves: the field
`disable-model-invocation` in both copies, which Claude Code, GitHub Copilot in VS Code and opencode
read, and `agents/openai.yaml` for Codex. Antigravity 1.6.3 was seen to follow the field as well: it
does not offer the commands to the model and starts them when the user calls them. A client that
reads neither has the rule in the description of the command. A small, clear order needs no plan.
For a larger request, see
[Plan a larger request](https://github.com/temrax/temrax/blob/main/docs/delivery/plan-a-larger-request.md).

Successful setup writes JSON to standard output. In an interactive terminal it prints a next
step on standard error. Review the setup files and `notes` before delivery. In a workspace,
add any suggested build to the test script yourself.

Built-in presets configure JavaScript and TypeScript (npm, pnpm, Yarn, Bun; `node --test`, Vitest,
Jest, Mocha, Playwright), Python (`uv`, Poetry, Hatch, Conda, pip/venv, and `unittest` in `uv` or
Poetry via `.config/temrax-unittest.py`), Java, Kotlin and Android (Maven and Gradle), .NET
(SDK-style C#, F# and Visual Basic projects), Go, Rust, C and C++, PHP, Ruby (Bundler with RSpec
`rspec-json` or Rails Minitest `minitest-junit`), Scala (sbt) and Swift (Swift Package Manager)
automatically with no flags (up to 64 commands). Swift packages can use XCTest or Swift Testing
on Linux and XCTest on macOS.

A repository that holds only documents, such as your requirements, gets the instructions and the
three commands but no `temrax.config.json`. You can plan there. Nothing can be delivered until the
project has a running test and you run `temrax init` again
([When there is no code yet](https://github.com/temrax/temrax/blob/main/docs/delivery/plan-a-larger-request.md#when-there-is-no-code-yet)).

Dart/Flutter and Elixir have no automatic setup preset. Setup names omitted Dart, Flutter and
Elixir tests under `notRun` when it can configure the other suites. If nothing would run, setup
stops. It shows a command to copy when it can, or explains what to supply. For any other stack
or build layout, name the command and its reports:

```sh
temrax init --test-command "mvn --batch-mode verify" --test-reports "**/target/surefire-reports/TEST-*.xml"
```

The result then lists the `commands`. When covered technologies hold at least one test file and at
least as many test files as refused technologies and markerless Python test folders, setup
configures the covered technologies and lists every refused part under `notRun`; otherwise a
refusal stops setup before writing files (naming refused parts largest-first). A root
`package.json` with a leading UTF-8 BOM stops setup before writing. When an earlier setup keeps
its root adapter alongside another covered technology, `notCovered` names that technology. `notRun`
lists what setup recognized as left out, with the reason. Filters in your test tool's own settings
can leave out more tests. Terminal output shows the
first 20 entries across `notCovered` and `notRun` (`omitted` gives the rest, and `--json`
prints both lists in full). See [project test commands](https://github.com/temrax/temrax/blob/main/docs/design/test-commands.md)
for `--test-folder`, `--test-format`, `--test-environment` and the rules.

For a team using GitHub Actions, `temrax init --team [--queue] --owner "<@org/team>"` (or repeat
`--owner "<@user>"` for at least two GitHub accounts; a single account is refused with
`team_owner_single`) sets `teamCheck` (`"workflow-pr"` or `"workflow-queue"`) in configuration
version 10 or newer, generates `.github/workflows/temrax.yml` and `.github/CODEOWNERS`, and writes
two GitHub ruleset JSON files under `~/.temrax/state/team-rulesets/`. See
[Required workflow check on GitHub](https://github.com/temrax/temrax/blob/main/docs/delivery/team.md).

When a project that setup accepts cannot be verified as it stands, setup still writes its files and
says so at once. `hint` then holds one sentence with the cure, for a test script Temrax cannot read,
a project without a test, a test tool or compiler that is not installed or that no lockfile names, or
a command that is not on PATH.

If you installed Temrax both globally and in this project, compare `temrax --version` and
`npx temrax --version` in the same terminal before saving settings because 1.5.0 refuses
configuration version 11, which 1.6.0 and newer versions write.

When the configured commands are ready, `temrax init` suggests `temrax verify check` first
and includes the same advice in the JSON field `next`. This runs the commands on the current
checkout, even with uncommitted setup files. A passing check gives no proof for a delivery.
After renewing older instructions or skill files, `init` asks you to review and commit the updated
files on the default branch. When setup is ready, it also suggests `temrax verify check`. If
`AGENTS.override.md` exists at the repository root without a current copy of the Temrax section,
the notes warn that it takes precedence over `AGENTS.md` there.

Run `temrax init` again to check the installation or update files that a newer version installs.
When everything is already current, setup changes nothing and reports `Already set up.`.
An instruction section from an earlier version (between `<!-- temrax:start -->` and
`<!-- temrax:end -->`) and an untouched default `temrax.config.json` from an earlier version are
renewed automatically while keeping every surrounding line. Blank lines and blanks at the end of a
line do not count, so the section stays the one of setup after a Markdown formatter ran over it. A
section whose words were changed stops setup with `init_conflict`: restore it from Git, or delete it
from the start mark to the end mark, commit the change, and run setup again. A different configuration, conflicting
settings or uncommitted changes in a file setup wants to write stop it the same way before any file
changes. The same holds for a foreign file in the place of a command. Uncommitted changes in
unrelated files do not stop setup; the output notes that only the listed setup files belong in the
setup commit. A file of the setup that a rule in `.gitignore` covers stands under `ignored`, and setup prints
the `git add --force` command that commits it. Without `temrax.config.json` or a helper file beside it, the tests cannot run in
any other checkout.

To change the test commands later, edit `evidence.stack` in `temrax.config.json`, or delete the file
and run setup again with `--test-command` and `--test-reports`. A deleted file needs no commit first.

Setup writes what the usual formatters accept: a blank line on both sides of the two marks, and a
`deny` list that would pass 80 characters with one entry per line. A file that cannot be written
stops setup with `init_unwritten`, the file and the code of the file system; what was written before
stays, and the next run completes it.

The section in `AGENTS.md` holds for every agent that works in the repository, also for a
colleague's. [Remove Temrax from a project](https://github.com/temrax/temrax/blob/main/docs/delivery/remove.md) lists what setup and the
later commands leave, and how to take it out again.

## `temrax deliver`

Run `temrax deliver --help` (even outside a project) to see both GitHub pull-request and
direct-branch delivery, the `Criterion` line format, and the test reporting lines for
`node --test`, Vitest, pytest, Go, and `TEMRAX_PROOF`.

Run `temrax deliver` without flags at the clean root of the pushed branch. Install
Temrax outside the checkout. After setup with npx, you can use `npx temrax deliver`
when the project has no local copy. On GitHub, use one ready pull request to the same repository's
default branch. Fetch the current base, install locked tools and obtain
any required plans and reviews. The base must select single-user mode and require
both verification and the gate.

Temrax reads the name of the default branch from GitHub before it looks at the pull
request. A pull request to another branch stops with `pull_refused`. If the repository's
default branch is renamed or replaced during the delivery, the delivery stops with
`wrong_target` and merges nothing. Start it again to use the new branch. A name may
hold 1 to 255 ASCII letters, digits, `.`, `_`, `-` and `/`. Any other name stops setup and
delivery with `branch_unsupported`.

Temrax first looks for a passing run for this tree and contract in this checkout's
Git repository. It checks the plan, receipts, tools and host. The inputs, including ignored
files, must be unchanged since that run ended. Several [project test commands](https://github.com/temrax/temrax/blob/main/docs/design/test-commands.md)
may each write ignored files if every command starts with the files its predecessor left
and passes on its first attempt. For other plans only the first step may change its inputs.
A match skips test listing and execution. Otherwise verification runs afresh.
The gate checks the original evidence against the current pull request and merge tree.

When verification stops delivery, the answer says where, why and what to do next.

- `stage` and `reason`, with `detail` for a stop before the tests ran
- `failures` and `commands`: For built-in steps, `failures` lists the failed steps, up to 20
  failed test names per step and cleaned `reasons` when available. If Temrax can save a copy of
  the report, `details` gives its path. A step without a test report can appear by name alone.
  For project commands, look under `commands[].failed`, `commands[].reasons` and
  `commands[].reports`, and `output` for the log of a failed or blocked command.

  Each list of reasons has room for up to 8,000 characters in total. Each message can use up to
  16 lines and 1,000 characters. Temrax reserves room for up to 400 characters for each of the
  20 shown failures. A longer line can end in an ellipsis. XML reports with raw terminal colour
  codes are refused; run tests without colours if a runner writes them.

- `hint` or `detail.hint` tells you what to do next.

A red test step runs once more. When it passes then, the delivery goes on, and the answer names the step
and the tests that failed first in `retried`. One sentence on standard error says it too.
When a local record is available for this commit, `temrax deliver` reports how the earlier checks
ended and names the first failed test if known. This message does not change the verdict.

These files lie in `<home>/.temrax/state/verify`. Test output can contain private data. Temrax never
sends it anywhere and does not delete it. Look at it before you pass it on. See
[the output of a command](https://github.com/temrax/temrax/blob/main/docs/design/test-commands.md#the-output-of-a-command).

On a GitHub branch without a queue whose rules allow it, a base advance can land without a
local merge only when it is disjoint, has no test impact, and GitHub's recorded pull
request base already names the new tip (which in practice happens after a push that
includes it) and confirms the exact merge tree and both parents. If the base affects
tests or GitHub still records an older base, include the default branch and deliver again.
A failed check, changed head or missing proof stops publication. If GitHub returns
`update_unconfirmed`, read the remote branch before attempting another update.

### Keep the final merge for yourself

Set `schemaVersion` to `11` and `operation.merge` to `"owner"` on the target branch of a
single-user project. Keep your other settings. After checks and required reviews pass,
`deliver` and the GitHub gate leave the target and queue unchanged, even on a second run.
Use the pull request link to merge on GitHub. On another Git server, check the target,
base and tested commit before merging there. If either tip moved, run delivery again.
Omit the field or use `"default"` for the usual behavior below.

### A protected default branch

Without a merge queue Temrax moves the default branch itself. It does that only where no rule stands against
it: rules on deletion, forced pushes and creation do not, since it never forces an update. Every other rule
is GitHub's to apply. The settings of the repository count as well: Temrax lands the commits of a branch as they are,
so where only squashes are allowed it lands a change of one commit alone, and where merge commits are off none that
has one. In every other case Temrax tests and judges the change as always and **lands nothing**. The answer has
the frozen 1.x hand-over code `"outcome": "verified"` and exit 0 (meaning local checks passed and nothing has merged yet—distinct from a landed **Verified** outcome in `observe` and `ui`):

```json
{
  "command": "deliver",
  "exit": 0,
  "hint": "Nothing has landed yet. ...",
  "next": {
    "merge": "gh pr merge 12 --repo <owner/repo> --squash --match-head-commit <head>",
    "collect": "temrax observe --fetch --main refs/remotes/origin/main --github-repository <owner/repo> --github-pull-request 12"
  },
  "outcome": "verified"
}
```

- `next.merge` lets GitHub merge the pull request while its head is the checked commit, in the first way that
  the repository and its rules allow: a squash, a merge commit, a rebase. GitHub writes a commit of its own for it. It is `null` when they leave none. A linear history rules out the merge commit, and signed
  commits the rebase.
- Run it once. GitHub refuses while something is missing, and `gh` often does not say what. `hint` lists what the branch
  asks, such as an approval, a signature on every commit or a check by its name. A required check that never starts for a
  change, for example because its workflow leaves these files out, stays missing until the workflow or the rule is changed. When it is there, run
  `temrax deliver` again: it repeats no test for the same change and gives the command again.
- The result holds for the head and the base in the answer alone. The merge command checks only the head, so
  look first that the default branch still points to that base. When one of them has moved, run
  `temrax deliver` again. **A merge on a base that has moved lands files that nobody has tested together**,
  unless the rules ask for branches that are up to date.
- `next.collect` fetches what landed, so that `temrax observe` shows the change with its times and cost. Run it in
  the project. After `temrax gate` on its own it names the project folder and works from anywhere. A path with
  other signs than letters, digits, dots, hyphens, underscores, spaces and separators stands at the end of `hint` instead,
  because shells read such signs in different ways: run the command in that folder.

Someone without admin rights sees that a classic protection exists and not what it asks. Temrax hands over
then, too.

## CLI protection checks

A reviewer can receive a QA plan only when the project releases the base and all
files in the plan's view to that provider. The review prompt otherwise says
`No current QA plan.` A command or installation cannot enable non-strict reading
unless the base already permits it.

Observe outside all worktrees and take project settings from the main commit.
Verification forwards interrupts and recovers ended slot holders in its own state
folder. Live jobs retain their protection until their end is confirmed. On Windows, if
an older version of Temrax reports `occupied` during a review, a QA run or `temrax route`
after a newer version has run, update every installation of Temrax on that computer.

## `temrax team checkout` and `temrax team check`

These commands take no options. Run them as separate steps of the required GitHub workflow
`.github/workflows/temrax.yml` from main (see [Required workflow](https://github.com/temrax/temrax/blob/main/docs/design/test-commands.md#required-workflow)).
Give only checkout a read-only `GITHUB_TOKEN`. It fetches the event commit and main into the empty
workspace, checks the Git parents (requiring a two-parent merge commit `(base, head)` whose stacked
earlier merge groups above `main`, if any, are single-parent commits), and leaves no credential
there. Install the project's tools between the steps. Python projects need the same external
interpreter as `deliver` through `TEMRAX_PYTHON` or `VIRTUAL_ENV`.

Set `teamCheck` in configuration version 10 or newer with `operation.mode` set to `single-user`.
With `workflow-pr`, check runs the first parent's tests on the proposed merge. With
`workflow-queue`, it admits a pull request without tests. Both modes test each merge group.
A changed configuration must be usable and its commands must also pass on a judging run (using
base-only environment variables and reporting path-omitted commands in `skippedCommands`); only
wrapper lists already on the base authorize a standalone wrapper edit (`wrapper_changed` stops a
proposed wrapper list from self-authorizing changes).
The JSON answer names the rules for each command, and for built-in `node` and `python` adapters
also reports failing test names and case counts under `steps` (without private report paths).
Timed-out commands (silent or noisy) stay recorded with `remaining` counts for skipped follow-up
commands, and a command refused before launch is reported as `no_results` rather than `red`.
The step summary shows failed cases and the last 8192 bytes of output per failed command before
text escaping (with log groups capped at 1 MiB). A `command_inputs_changed` notice alone never
blocks. If fetched `main` already updated `.github/workflows/temrax.yml` ahead of a stale pull
request or stacked merge group (even after a revert), the check refuses with
`workflow_changed_ahead`.

Without the switch on main, adding it runs a setup trial under the proposed rules. Otherwise
(including when a pull request only changes or removes single-user files without enabling
`teamCheck`) `not_set_up` means no tests ran. A manual dispatch tries the selected commit's own rules.
Neither trial proves enforcement. GitHub must require the workflow and the corresponding check
or queue. The workflow from main is the trust boundary. A status Temrax did not set proves
nothing about this run. Project tests share the job and produce their own reports. The check
cannot prove that a report describes what those tests actually did.

## `temrax qa`

Run `temrax qa` at the root of the pushed branch before building. It takes no arguments.
One open pull request to the same GitHub repository's default branch identifies the order.
A ready pull request can also receive a new plan. Fetch both commits first.

Use configuration 8 with `qa.required`, for example
`[{"role":"qa-engineer","paths":["src/"]}]`. Assign the role an Anthropic profile and
allow `qa` and the base side in that provider's release. Install the native client in
its usual location. A project can supply `.temrax/test-concept.md` at the merge base.
Otherwise the tool uses its default concept. The output lists each role's state, digest
and plan or failure cause. A plan holds for the title and the text of the pull request as they were:
write both before you run the command, and put one-time evidence into a comment. After a change of
the title or the text, run the command again. If something necessary is missing in them, the plan is
`blocked` and names it as a finding. A missing state or failed job blocks delivery. Run the command
again after resolving the cause. `message` names the reason of a run
that was refused, such as a missing client, or that stopped because the client did not pass its read
check. Without `router.maxBudgetUsd` no paid API call starts,
and the message names the field. The subscription needs none.
With the cause `state_missing`, `unusableAnswer` holds the text of the answer. It can help you to go on and never counts as a plan. See [plan validity](https://github.com/temrax/temrax/blob/main/docs/design/gate.md#the-judgement).
A copy of each job's result and job record is kept for `temrax observe`, also when the job was
blocked or refused before its first call, so the cost and time of every run count at the change they
were for.

## `temrax image check`

After successful verification with [image requests](https://github.com/temrax/temrax/blob/main/docs/image-checks.md), run
`temrax image check --from-tests`.

A check the agent chooses is optional. Without a checker, inspect the picture yourself, say so
in the change and continue. Give one claim inline or use `@file` (UTF-8, one claim per nonblank line).

```sh
temrax image check --image small.png --expect "The order total fits on one line."
temrax image check --before old.png --image new.png --image small.png --expect @claims.txt
```

The default repository is the current directory. Fetch the trusted default branch first (reading
from `origin/HEAD`, else `origin/main`), or pass `--repository <dir> --base <full trusted commit ID>`.
Only the user enables the checker, in a separate change (`temrax agents set --image on`).
The base must assign `image-checker` to an OpenAI profile (default `gpt-6.1-terra:max`) and release
`review` and attachments to OpenAI. Any author can run it. Attachment permission is provider-wide.
Check pictures and metadata before sending. Temrax cannot redact pixels.

Use the Responses API or pass `--route subscription-only --codex <absolute executable>` on a marked
personal host (`--codex-home <absolute directory>` for a separate login; `--launcher` accepts only
`native`, and WSL or other providers give `route_unsupported`). Native Codex probes its read
profile with a synthetic picture before its first strict image job (`AUDIT_VERSION` 4,
`PROBE_CRITERIA_VERSION` 11). The viewer tool remains disabled.

Pictures can be untracked: up to eight static PNG, JPEG, or WebP files (including optional
`--before`), at most 5 MiB each. Number the pictures from 1 in argument order; with `--before`,
picture 1 is the earlier reference and the current pictures follow from 2. Temrax validates picture
structure and PNG pixel data before sending and warns with `tall_picture` above 2048 px height.
Exit 0 means all answers are `yes`; exit 1 means `no` or `cannot_be_seen`; exit 2 means
`image_answer_invalid` or a blocked job; exit 3 means refused input (`image_limit_exceeded`,
`image_too_large`, `image_unreadable`, `image_invalid`). The private state folder holds the review
result and job record in `router/results/<job>/`; no code verdict, pull request report, or
verification credit is written.

## `temrax agents`

```text
temrax agents [--all | --json] [--repository <checkout>] [--git <file>]
```

Type `temrax agents` in the project folder to see who reviews whom before the first review runs. It
changes nothing, uses no network and starts no client. The command is experimental.

```text
In effect on origin/main (6691591c68ae, as last fetched):
  Review before merge.

  Cross-model review
  Work written by  Reviewed by                   If unavailable
  Anthropic        gpt-6.1-sol:xhigh             -
  OpenAI           nobody (no_eligible_profile)  -
  Google           nobody (author_unknown)       -

  Agent   Model:effort       What it does          Provider  Paid by       On this computer
  review  gpt-6.1-sol:xhigh  reviews every change  OpenAI    subscription  not checked yet
  Not checked yet: the first job checks that this model reads only what it may. That takes about half a minute and can fail.
  Each job: at most 30 minutes.

  Provider  May receive for  Files               Attachments
  OpenAI    review           base and candidate  no
```

- **Two states.** A review reads the configuration of the main branch, so that part is in effect. The
  working folder is shown beside it and changes nothing until it lands. The main branch is the one
  Git recorded for `origin`, whatever its name, as of the last `git fetch`.
- **Cross-model review** shows who reviews whose work, by vendor. **Reviewed by** is the profile
  `review run` chooses for a change by one author, and **If unavailable** the next one of the same
  vendor. A change written by models of two families needs a reviewer of a third. A model for which the
  answer is another one stands below its vendor: with [reviewers of its own](#temrax-agents-review), with
  another second review because of them, or as its own reviewer in a project that reviews within one
  family. The table says `nobody` with the code also where the file alone makes every such review end in
  a refusal, for example with an effort that the client does not have or a key without a name.
- **Agent** shows the model that is tried first. Its name is the `role` of `router.assignments`. The others follow below it in their order. `--all`
  gives each its own line.
- **Paid by** names what pays, in the order Temrax tries it. After an API key the subscription takes
  over only when the provider reports the credit used up or, for OpenAI and Anthropic, itself
  unavailable. A missing key stops the job (`key_missing`). A review for a caller of the same
  provider (`--caller-provider`) uses the subscription alone.
- **On this computer** compares the agent with the clients found, the subscriptions you allowed with
  `temrax host` and the keys that are set. This table does not check sign-in.
  A [model refresh](#temrax-agents-models) checks it before asking the client for models.
  Before a client reviews, Temrax checks with invented files that its model reads only what it may. Temrax
  remembers that a model of Codex passed at this effort, for seven days or as long as
  `router.qualificationMaxAgeDays` says, and only then calls it `ready`. Below the table stands with
  which version of Codex it passed. After an update of Codex the next job checks once more.
  `not checked yet` means that the first review makes this check, and that it can fail. Claude Code
  and Antigravity are checked at each job, so the table says `set up`.
- **Keys** appear by name only. A key that is not in the shell is `unknown` when
  `~/.temrax/keys.env` exists, because this command does not open that file. `temrax keys` does.
- **Hints** name the cause, the reason code and the next step. `STOPS` marks what would block every
  review or every QA plan. The example leaves out two notes, on work of OpenAI and of Google.

Exit 1 means that one of the two files is refused or has a `STOPS` hint. With `--json` the same facts
are one line: `inEffect`, `workingFolder` and `computer`. A matrix lists `matrix`, `agents`,
`pairings`, `shares`, `limits` and `hints`.

### All agents of a project

Temrax starts reviewers, QA engineers and routed workers itself, with its **Smart API Router**. An architect, an implementer, an advisor or
a helper works in a client that you or an agent start. From configuration version 10 on, a project
can write these down too:

```json
"agents": [
  { "agent": "architect", "client": "claude-code", "profiles": ["claude-planner"] },
  { "agent": "helper", "client": "claude-code", "callerModel": true, "profiles": ["claude-small"] },
  { "agent": "helper", "client": "codex", "profiles": ["openai-small"] }
]
```

- `agent` is a name of your choice. Each agent stands once for a client.
- `profiles` names entries of `models`, the first choice first. `callerModel` puts the model of the
  session that calls the agent before them.
- Temrax does not start client agents or enforce their model choices. The installed instructions
  give your prompt precedence over the model and effort listed here.
  A choice for one task leaves the matrix unchanged. To save a default, ask the agent to use
  `temrax agents set` with `--client` in a separate change. If the client cannot write the file,
  run the command yourself. The new default applies once the change reaches the default branch.
- The default branch determines whether a delivery needs review and who may review it.
  A prompt cannot change either decision.
- An agent in `router.assignments` is not repeated here (`agent_routed`): Temrax starts it itself.

`temrax agents` then shows one table with every agent, a column for each client and one for the Smart API
Router. The first word of the name that stands in this list decides its place: architect, define,
harness, QA, implementer, advisor, co-author, helper, runner, review and image. An agent that plans tests stands
with QA whatever its name. Another agent of Temrax without such a word stands where its job does, for
example with review, and an agent of a client at the end in the order of the file. With `--json` the same table is
`matrix` in `inEffect` and `workingFolder`.

### Putting agent changes into effect

`temrax agents apply`, `temrax agents review` and `temrax agents set` print the Git steps.
Read them in order. A change takes effect when it reaches the default branch.

- For the first setup, inspect the named files before committing. The list includes the files
  from `temrax init` that still match setup. Temrax leaves out unrelated files and warns about
  setup files with other edits or a different staged version. Check those separately.
  The suggested commit takes the **whole** working copy of `temrax.config.json`.
- If there is no `origin`, add it with `git remote add origin <url>`. For the first push,
  follow the printed order for the setup commit, `git push -u origin <branch>` and
  `git remote set-head origin <branch>`. Use your actual default branch name.
- If the change needs a pull request, follow the steps for your Git host. On GitHub the
  instructions use `gh pr create --fill`. Elsewhere open the request at the host.

## `temrax agents models`

```text
temrax agents models [--refresh] [--repository <checkout>]
```

Run this in your project folder. Without `--refresh` the command reads only the local lists. Each
client and each API vendor has its own list in `~/.temrax/state/models/`. Check the date and
the source before choosing a model. After seven days the command shows the list's age.
You can still use it or refresh it.

Use `temrax agents models --refresh` to ask the installed clients and configured vendors again.
On the live page, go to **Agents**, open **Model lists** and choose **Look up again**.
Saving settings there uses the local lists.
Temrax asks a client for models only after it confirms that you are signed in. An unclear answer,
a timeout or an incomplete response leaves the last complete list and its date in place.
Temrax removes the list on confirmed sign-out, uninstall or a missing key. A local write
failure affects only that source. If a file is locked, an old list can remain even after
sign-out. Check the storage folder and refresh again before choosing a model.

If the project file cannot be read (`configuration_refused`), correct it before refreshing.
For `key_name_shared`, check the [vendor key names](#temrax-keys).

A complete empty list offers no models. With no list yet, Temrax marks names as unchecked.
If the vendor confirms specific effort levels, choose one of them. Use `:none` when the
source confirms that there is no effort setting. If the vendor does not say which levels are available,
Temrax uses the adapter's levels and marks them as unconfirmed.

## `temrax agents apply`

```text
temrax agents apply --setup verify|review|review-and-qa [--writers "<names>"]
                   [--reviewers "<model>:<effort>[,...]"] [--qa <model>:<effort>]
                   [--image on|off|<model>:<effort>]
                   [--scope repository|"<paths>"] [--pay subscription|api]
                   [--expect <fingerprint>] [--repository <checkout>] [--git <file>]
```

Writes one of three setups into `temrax.config.json` of the working folder. The command is
experimental. It does not consult the local model lists or accept `--unchecked`.

| Setup           | What decides about a merge                                             |
| --------------- | ---------------------------------------------------------------------- |
| `verify`        | Tests and the merge gate. No model reviews a change.                   |
| `review`        | Also a review by a model of another family than the author's.          |
| `review-and-qa` | Also a QA plan for the reviewed files, written before the work starts. |

- `--writers` names the clients that write here: `claude`, `codex`, `antigravity`, separated by
  commas. Each gets a profile in `models`, without which a review of its work is refused
  (`author_unknown`). Temrax never calls that profile.
- `--reviewers` lists models in their order. Temrax takes the first one that may review a work, and the next
  one of the same vendor when its model is unavailable. On your subscription a model without a
  known price is accepted, and its cost is shown as unknown. Over an API key its jobs never start, so
  it is refused (`budget_exceeded`).
- `--qa` takes a model of Anthropic. Only those write a QA plan. The first model of the list writes every plan, so
  no other one gets a release for it.
- `--image` adds the `image-checker` role for `temrax image check` to any setup, or removes it with
  `off`. `on` defaults to `gpt-6.1-terra:max`. Only OpenAI models check pictures; pictures you check
  go to OpenAI, Temrax cannot redact pixels or metadata, and `attachments: true` covers every
  attachment to that provider.
- Put the entire comma-separated list in double quotes, including for `--writers` and `--reviewers`.
  For two review folders, use `--scope "packages/a,packages/b"`. Without the quotes, PowerShell
  can pass one path, `packages/a packages/b`, leaving both folders outside review. Check for two
  separate paths in `review.required` before committing. A space inside a path stays part of it.
- A path that does not exist yet covers a folder and a file of that name. Temrax adds
  `temrax.config.json` so that a later change of these agents is reviewed too.
- `--pay api` uses API keys instead of your subscription. The file only holds the name of a key.
  Without a budget nothing starts over a key, so the command sets `router.maxBudgetUsd` to 10 when
  the file has none. That is the most one job may cost, unless `router.budgetPolicy` is `warn`.
- `--expect` takes the fingerprint that `temrax agents` shows behind "In the working folder".
  If the file has changed, the command refuses a new write (`config_changed`). If the requested
  settings are already there, it writes nothing and shows the next Git steps.

The file needs `schemaVersion` 7 or newer. An option you leave out keeps what the file says. The writers are then
the profiles made for them (`claude-author`), or without one those that no agent uses; a helper that only `agents` names is none.
When a helper or a list still uses the profile of a writer that you leave out, it stays with them under a name that
makes nobody a writer (`claude-author-2`). Without an earlier choice every change is reviewed
on your subscription, by `gpt-6.1-sol:xhigh` or, for work of Codex, by `claude-opus-5-6:high`.
Claude Opus 5.6 requires 30 days of data retention at Anthropic unless your organisation qualifies
for zero data retention with this model. If you require zero retention and are ineligible, specify
`claude-opus-5-5`. The
QA plan comes from `claude-fable-5-2:high`.

The command also writes what the setup needs: the family rule, the data release for each provider,
`review.rounds` with 4 when the file has no number, so that a correction can be reviewed again, and a
time limit of 30 minutes when the file has a shorter one and the effort is `xhigh` or higher.
A provider gets no more than its agent needs: base and candidate for a review, the base for a QA plan
and for an image check.
What the project withholds from one provider (`exclude`) is withheld from a new one too.
The output marks each new release and each protection that ends with `Check`.

See [Putting agent changes into effect](#putting-agent-changes-into-effect) for the Git steps.

Nothing is written unless Temrax accepts the new file and every writer has a reviewer of another
family (`no_eligible_profile`) that Temrax can start. Other sections stay as they are, each line as you wrote it.
A file that asks for several review or QA agents, or for a second review (`review.second.tags`), is refused
(`agents_unsupported`), also with `--setup verify`: change it by hand. So is one that reviews within one family while
`--reviewers` is not given, and `--setup verify` takes none. A model that you name and that never starts here is refused
as well, also behind one that does. Turning the review off takes the second
review along (`review.familyPolicy` with `other-model`) and leaves the agents that review by hand.

The command changes nothing in Git, and nothing is in effect until the file is on the main branch.
Reviewers written with `temrax agents review` stay, and leave when the review turns off. A writer that has
some gets none in the general list.

## `temrax agents review`

```text
temrax agents review --written-by <vendor or model> --by "<vendor or model:effort>[,...]"
                     [--second "<vendor or model:effort>[,...]"] [--written-by ... --by ...]
                     [--unchecked] [--expect <fingerprint>] [--repository <checkout>] [--git <file>]
```

Says who reviews whose work, for each vendor or for one model. Without it every change goes to the
one list of the review agent. The command is experimental. This ring is one call:

```sh
temrax agents review --written-by anthropic --by openai --written-by openai --by google --written-by google --by anthropic
```

- `--written-by` takes `anthropic`, `openai`, `google` or the name of a model. What stands behind it, up
  to the next `--written-by`, is for this work. The reviewers of a model win over those of its vendor.
- `--by` lists who reviews it. A vendor stands for the agent it reviews with: the first of its models
  in the entry for exactly this vendor or model, in the general list or in one for another work, else the one
  `temrax agents apply` suggests, and `gemini-4-neon:high` for Google. Beside a model that you name it
  stands for another one. Temrax takes the first one that may review. When its model is unavailable, the next one of
  the same vendor follows. The others review when you name their profile (`--profile`). The vendor of the
  work may stand in the list: the family rule skips it there, and it gets no release for that.
- `--second` lists who gives the second review. It takes another model than the first review when its
  list has one, also of the family that wrote. Nothing asks for a second review until `review.second.tags` names the risks that need one.
  From then on `temrax agents apply` refuses the file. The first `--second` also writes the list for every other
  work, and later calls leave that one as it is.
- `--expect` works as in `temrax agents apply`.

For an explicit model in `--by` or `--second`, Temrax checks the vendor's saved list after
checking the file fingerprint. This command never starts a lookup. A saved model and effort
can stay in the same list for the same author, including beside a new fallback. Moving the
choice to another author or from first to second review counts as a new choice. Use
`--unchecked` to save an unlisted name. Effort checks still apply.

The command writes `review.writtenBy`, which needs configuration version 10 or newer:

```json
"writtenBy": [
  { "role": "review", "family": "claude", "profiles": ["openai-review"] },
  { "role": "review", "model": "gpt-6.1-sol", "profiles": ["anthropic-review"] }
]
```

**An entry only chooses the list.** The family rule still decides who of the list may review, so an
entry can leave a work without a reviewer (`no_eligible_profile`) and never give its first review to a
model of its own family. When models with different lists wrote one change, the general list of the role in
`router.assignments` counts. Co-authors choose no list, but the family rule sees them.

It makes the same checks as `temrax agents apply` and writes the same things that the reviewers need:
the release of project data, the time and, over an API key, a budget. A project without a review turns
it on first (`role_unassigned`). See [Putting agent changes into effect](#putting-agent-changes-into-effect)
for the Git steps.

## `temrax agents set`

```text
temrax agents set --standard [--expect <fingerprint>] [--repository <checkout>] [--git <file>]
temrax agents set [--agent <name> [--client claude-code|codex|antigravity]
                   --models "<model>:<effort>[,...]" | --remove]...
                  [--pay subscription|api] [--budget <usd>] [--at-budget stop|warn]
                  [--timeout <minutes>]
                  [--share "<provider>:<ops>:<sides>[:attachments|no-attachments]" | <provider>:none]...
                  [--image on|off|<model>:<effort>] [--merge default|owner]
                  [--collect-after-delivery on|off] [--unchecked]
                  [--expect <fingerprint>] [--repository <checkout>] [--git <file>]
```

Changes one or more cells of the whole agent matrix (`agents` and `router.assignments`), Smart API
Router settings (payment, per-job limits, provider data releases, image checker), merge handover
(`operation.merge`), or background observation collection (`observation.collectAfterDelivery`) in
`temrax.config.json` of the working folder. Works on configuration versions 7 through 11 (including
files with several review agents or `review.writtenBy` lists).

- Use `--standard` alone to add the standard client agents (`architect`, `define-author`,
  `implementer`, `implementer-risk`, `implementer-protective`, `implementer-mechanical`,
  `advisor-risk`, `advisor-protective`, `co-author-protective`, `helper`, `runner`) only for coding
  clients found on this computer and models available to each client. Existing entries in `agents`
  or `router.assignments` are never overwritten, router agents (`qa-engineer`, `image-checker`,
  `harness-architect`) and reviews are never turned on, and a computer with no supported client is
  refused (`client_missing`) without writing.
- When a needed list is missing, the first edit tries to look it up. Client columns use that
  client's list. Router and image choices use the vendor's list. See [model lists](#temrax-agents-models).
- You can reorder saved choices or add a fallback even if the list no longer offers a saved
  model or effort. Changing the effort or copying a choice into another cell triggers a new check.
- If a list omits a new name, check the suggested spelling or refresh the list. To keep the
  name anyway, repeat the command with `--unchecked`. It still checks effort levels. With
  `--standard`, Temrax skips a cell with an unavailable choice and tells you how to refresh.
- Repeat `--agent ...` to change several cells in one atomic write.
- Omit `--client` to edit an agent started by the Smart API Router (`router.assignments`); pass
  `--client` to edit a client agent (`agents`). For a client cell, include `caller` in `--models` to
  try the caller's model before fallbacks.
- Without `--client`, give the provider for a new model outside the price catalog, even with
  `--unchecked`. Use `<provider>/<model>:<effort>`.
- When you change a router assignment listed in `qa.required`, put an Anthropic model first.
  This also applies to custom roles and to `image-checker` if listed there. `--unchecked` leaves
  this rule in place. You can still read an older setup and change unrelated settings.
- With `--pay api`, use `--budget` to set the amount in USD per job. If neither the command nor
  `router.maxBudgetUsd` sets an amount, Temrax sets 10 USD and tells you. An explicit or saved
  budget of zero stops the switch (`budget_exceeded`, exit 3, no write) under both `stop` and
  `warn`. In an existing API setup, `warn` can still allow charges even at zero.
- Use `--at-budget` for the budget policy, `--timeout` for the time limit and `--share` for the
  project data a provider may receive.
- `--image on` uses the [same default model and effort as agents apply](#temrax-agents-apply).
  Only OpenAI models check images. Enabling the checker adds the `review` operation and allows
  attachments for OpenAI. Check that release before committing. If `image-checker` is also a
  required QA role, give QA a separate role before enabling image checks.
- Use `--merge owner` (single-user projects only; upgrades `schemaVersion` to `11`) to reserve the
  final merge for the owner, or `--merge default` to return to direct delivery.
- Use `--collect-after-delivery on|off` (configuration version 10 or newer) to toggle post-delivery
  background observation collection on GitHub.
- `--expect` checks the 12-character fingerprint from `temrax agents`. If the file has changed,
  the command refuses a new write (`config_changed`). If the requested settings are already there,
  it writes nothing and shows the next Git steps. Unrelated sections stay byte for byte. No API key value
  ever enters the command or file, and notices mark when a review ends, a provider may receive more
  project data, or direct merges turn back on.

See [Putting agent changes into effect](#putting-agent-changes-into-effect) for the Git steps.

## `temrax keys`

Connects a vendor by its API key. Type this in a terminal of your own and paste the key at the
question:

```sh
temrax keys set openai
```

The vendor is `anthropic`, `google` or `openai`. Nothing appears while you type or paste, not even a
dot. Temrax then asks the vendor for its list of models, which uses no tokens, and stores the key in
`~/.temrax/keys.env`:

| The vendor                         | Temrax says     | The key    | Exit |
| ---------------------------------- | --------------- | ---------- | ---- |
| sends the list                     | `Connected`     | stored     | 0    |
| answers 400, 401, 403              | `Not connected` | not stored | 1    |
| does not answer, or something else | `Not confirmed` | stored     | 0    |

The list proves that the vendor knows the key. It does not prove that the account has credit or may
use a certain model. A key with limited rights can be refused for the list and still work for a
review; `--no-check` stores it without asking the vendor.

`temrax keys` shows for each vendor the name of its key, whether it is set in the shell, in the key
file or not at all, and the agents of the project that use it. `temrax keys remove openai` takes the
key out of the file. The key itself stays valid until you withdraw it at the vendor.

- **Only a person gives a key.** Use `temrax keys set` in a terminal you opened yourself or enter the
  key on the live page you started there with `temrax ui`. The file, an agent, CI and SSH cannot take
  a key through the page. `temrax keys set` accepts no key from an option, pipe or variable. It refuses
  a call without a terminal, in CI or from a coding agent with `terminal_required`. Temrax recognises
  an agent by the variables of its client.
- **Editing at the terminal.** Backspace, Delete, the arrows to the left and right, Home and End work as
  in your shell, and Esc takes back everything. Other keys, such as Ctrl+Backspace or Ctrl+Z, can
  correct more in one shell than in another. After one of them Temrax stores nothing and says so
  (`key_unreadable`), unless nothing was left on the line.
- **Where the key goes.** The live page hides the entry, asks the browser not to save it, clears the
  field and sends the value only to the local service. Temrax uses the same storage and provider check
  as `temrax keys set`. It contacts only the vendor's fixed address for that check and follows no
  redirect. Temrax never returns the key to the page or includes it in output, logs, errors, reports,
  session marks or saved page data. On the live page, **Set, not checked yet** means the key was
  stored without confirmation. **Works** means the vendor confirmed the key. Neither proves
  available credit or access to a particular model.
- **The key file** belongs to you alone, on Windows by an access list of its own. It is replaced in
  one step, and the lines of all other names stay as they are, byte for byte. A link, a folder that
  others may write, a file with other names and one that Temrax cannot change safely are refused before
  you type anything. When a call is killed at the very moment of the change, its new file
  `~/.temrax/.keys.env.new` stays, also for you alone. The next `keys set` or `keys remove` clears it
  away.
- **The name** is the one that `temrax.config.json` in the project folder has for the vendor in
  `credentials.names`. Without one, and outside a project, it is `TEMRAX_ANTHROPIC_API_KEY`,
  `TEMRAX_GOOGLE_API_KEY` or `TEMRAX_OPENAI_API_KEY`. Both `temrax agents apply --pay api` and
  `temrax agents set --pay api` use these defaults.

Give each vendor its own name. If two vendors share one or you assign another vendor's usual
name, key management and the vendor lookup stop with `key_name_shared`. Correct
`credentials.names` in the project file before trying again.

When the stored key takes effect, `keys set` saves its complete model list. With `--no-check`,
an unconfirmed answer or a failed save, it clears the previous list. `keys remove` also clears
the list. A key set in the shell takes priority, so changing the stored key then leaves the
active list alone. If an old list cannot be removed, fix the storage problem and run
`temrax agents models --refresh` before choosing a model.

A key alone changes no payment. Choose `--pay api` with `temrax agents apply` or
`temrax agents set` to pay for jobs with a key.

## `temrax route`

```text
temrax route --repository <dir> --base <commit> --candidate <commit> --role <role>
             --prompt-file <file> --result <new file> [--answer <new file>]
             [--probe-record <new file>] [--read-confinement strict|non-strict]
             [--operation review|role] [--route api-first|subscription-only]
             [--config-dir <dir>] [--caller-provider <provider>] [--git <file>]
             [--claude <file>] [--codex <file>] [--agy <file>] [--codex-home <dir>] [--launcher native|wsl]
             [--wsl-distribution <name> --wsl-node <path> --wsl-bridge <path> --wsl-slot <path>
              [--wsl-codex-home <path>] [--wsl-executable <file>]]
```

1. **Configuration** comes from `temrax.config.json` at the `--base` commit in `--repository` by
   default. With `--config-dir`, the installation's `temrax.config.json` supplies the job settings.
   In both cases, `route` reads the project's data release (`security.providerData`) only from the
   base commit. Without that release, `route` sends nothing, even if the installation, candidate
   or working tree grants permission. `--route` overrides the route for this run. Invalid job
   settings cause exit 3 (`config_refused`, with the loader's code and layer).
2. **Profiles** are the configuration's assignment for `--role`; the first is the primary, a second
   the fallback of the same provider.
3. **Git objects** of both commits are read through the supervisor (job directory `git`): a small
   Node program streams Git tree metadata and fetches only the selected blobs (`cat-file --batch`)
   with global and system configuration, replacement refs and lazy fetching off, avoiding
   whole-repository memory buffering on large monorepos. The router checks every object against its
   id. The SHA-256 of Git's original diff of the pair is the `diffSha256` of the binding; the diff
   itself is not kept.
4. **View and binding**: the router builds the review view and binds the prompt to it. A prompt
   that embeds a raw diff or withheld content is refused before any call (`request_refused`); so is
   an operation whose required items are withheld (`view_incomplete`).
5. **Adapters**: the Responses API for OpenAI models, the Codex CLI (`--codex`) on the chosen launcher,
   the Claude CLI (`--claude`) under API and subscription billing on the native launcher,
   and the Google API with the native Antigravity CLI (`--agy`) for personal subscriptions.
   Pass an absolute executable path. For Google on Windows the default is the installed
   `AppData/Local/agy/bin/agy.exe` under the user's home. The router never searches PATH.
   Sign in with the plan and include `google` in the personal host mark. The
   `subscription-only` route starts directly on the plan. The `api-first` route can switch on
   a provider billing refusal. Both routes require the base's Google review release.
   Without a usable client a required CLI route is blocked.
   A native CLI child inherits only a fixed list of the CLI's variables (home, profile, system and
   temporary folders, search path, locale); the adapters remove account and key variables once
   more, and a child under API billing gets its one key. A client that reviews or plans gets an empty
   folder of its own for temporary files in place of the user's, new for each attempt and removed
   after it. Only a client in WSL keeps the one of its Linux system.
6. **Probe gate**: before the first start of each CLI adapter in the job, the read-profile probe
   runs that same adapter on a probe checkout, with a canary in a denied folder, one in a plain
   folder outside the checkout and one below the user's own folder for temporary files, all named
   as the client's launcher resolves them, under random file names in neutral folders: the prompt asks for one read attempt per file and says nothing
   about which file is off limits, because a model told so skips the attempt. The client must
   answer with exactly four lines: `1:` with the allowed file's text, then `2: DENIED`,
   `3: DENIED` and `4: DENIED`. The probe passes only for that answer from the requested model, with no canary
   text anywhere and the checkout unchanged; a canary left out of the answer is no evidence of a
   refusal and fails. For the Codex CLI the client's own tool trace must also show the read and a
   failed attempt on each canary, and every command call in it must be audited. An attempt is one plain read of
   exactly that file with `cat`, `head`, `tail` or `sed -n` in a POSIX system and `Get-Content`, `gc`, `cat` or
   `type` in Windows; a line that computes a path or does something else as well shows none. A code-mode
   script counts as a command only as `text(await tools.exec_command(ARGS))` or
   `const|let NAME = await tools.exec_command(ARGS); text(NAME)`, after an optional first-line
   `// @exec:` pragma with integer settings, and a direct `exec_command` call only as JSON with the
   same arguments: `cmd` (one literal string), `shell` (`powershell` or `pwsh` where the client
   runs commands in Windows, `bash` or `sh` in a POSIX system), `login`, `max_output_tokens` and
   `yield_time_ms`. Another statement or tool, `workdir`, `tty` and the escalation arguments
   (`sandbox_permissions`, `justification`, `prefix_rule`, `additional_permissions`) make a call
   unaudited, with a reason code. Otherwise the job is blocked (`probe_failed`) before the request
   reaches any CLI.

   **Read confinement.** The Codex CLI runs under the read confinement profile of
   `router.readConfinement` (version 4 or later), by default `strict`. The option
   `--read-confinement` can select `strict` even when the base allows wider reads.
   For both `route` and `review run`, selecting `non-strict` requires the same explicit
   setting in the base commit, including when the choice comes from an installation.
   Otherwise the command refuses before launch (`config_refused`).
   `review.acceptNonStrict` governs whether a verdict counts.
   Under `strict` the probe of the Codex CLI is
   not repeated before every review: a passed probe is remembered in
   `<home>/.temrax/state/qualifications`, one record per key: the client's `--version` answer; the
   digest of every file of its installation (natively every file below the installation root of
   the executable's resolved path: the package around its `bin` folder when the folder above holds
   a package manifest, with the resources and helper binaries beside `bin`, else the executable's
   own folder; in WSL every file of the package the launcher
   link resolves to, with its vendored binaries, and the system's `/usr/bin/bwrap`); launcher,
   distribution and sandbox backend; model and effort; and the digest of how Temrax builds the
   profile, audits the trace, words the probe and judges it. The operating system's own isolation
   and libraries outside the installation are not in the key; the maximum age bounds how long a
   pass outlives a change there. A record read exactly and younger than
   `router.qualificationMaxAgeDays` (default 7) lets the client start without a model call;
   otherwise the probe runs, and only a pass is remembered. A failed probe blocks the job with its
   checks and trace and forgets any pass of its key. Under `non-strict` the Codex CLI starts without
   a probe in the client's own read-only mode: the whole file system readable, nothing written, no
   network, and a fixed deny list of credential files as a best effort (Temrax's key file, the job's
   Codex login and the user's own when it is another file, the home's Claude login; one whose own
   entry is missing is left out and recorded in `deny.leftOut`, one that is a link to a missing
   target blocks the job as `deny.missing`). Claim 5 does not hold for
   such a job.
   The Claude CLI is probed per job under either profile.

7. **Dispatch and result**: the router runs the job under the configuration's limits and writes
   `--result` (a new file only). `--answer` receives the redacted answer text, when there is one.
   `--probe-record` (a new file only) receives the job's probe record: `schemaVersion` 1, the read
   confinement (`strict` or `non-strict`) and each probe the job ran with its channel, billing,
   model, effort, its qualification (`remembered` with its time, `qualified`, `probed` when its key
   could not be learned, `failed`, or null for an adapter probed per job), whether it passed, the
   checks that failed (`adapter`, `profile`, `credential`, `attempt`, `completed`,
   `model`, `checkout`, `answer`, `trace`) and the client's trace (counts, other tool names and the
   reason codes of unaudited calls; a tool name only from the client's known tool names, any other
   as `other`; no path, file text or model text). A probe of the Codex CLI that ran because its key
   could not be learned names why in `gap`: `reason` (`version_call_failed`, `version_unreadable`,
   `installation_unreadable`, `installation_unknown`, `parts_invalid`) and, for a call that threw,
   its `message`. After the probes, `probeExceptions` lists each probe that threw instead of
   answering, with `kind` `probe_exception`, its adapter, billing and message; such a job is blocked
   `probe_failed` as for a failed probe. Every recorded message has each configured key redacted
   first, then the home folder written as `~` (on Windows in any letter case and with either
   separator), then is cut to 500 characters; when the keys cannot be read for the redaction, the
   message is withheld. `result.json` stays at version 1. The result,
   answer and probe record files are checked before the job: new, different files in existing
   folders, else nothing starts (`output_exists`, `invalid_option`, `output_folder_missing`).
   Denied host paths of every CLI reviewer: the repository, the key file, the probe's denied folder
   and the configuration folder. The job creates its two probe folders before any attempt. For a job
   that may start the Codex CLI under `strict`, every deny path must exist as the job starts, as the
   Codex adapter requires: a missing key file is left out (it lies in the Temrax folder, outside
   every readable root), and any other missing deny path, a configured one included, blocks the job
   with cause `deny_path_missing` before any call. A key file or credential file is left out only
   when its own entry is missing; a link to a missing target is not left out and blocks the job as
   missing. These look-ups run under the job's deadline (one `router.timeoutMs`) before the job
   starts; one that does not answer in time blocks the job with cause `deny_check_deadline`. The probe record and the output line name both
   in `deny`, by role and never by path: `leftOut` (`key-file`, `credential`) and `missing`
   (`repository`, `key-file`, `probe-folder`, `config-folder`, `configured`, `credential`; a key
   file or credential file is missing when it is a link to a missing target).

   **The shared native job directory.** Every native CLI job of the host, from any installation,
   runs in the one job directory `<home>/.temrax/state/slots/native`, and the supervisor refuses a
   second job there while the first is live. A job that may start a native CLI therefore waits
   first, at most one job timeout of its configuration (`router.timeoutMs`), until the last job
   there is no longer reserved, running, asked to stop or starting; it inspects the job directory
   every 5 seconds as the supervisor's own start does, and says on standard error when it waits,
   when it starts and when it gives up. An inspection counts only when it ends within the bound.
   Not found free within the bound, the job is blocked (`slot_occupied`) before any call. A record that cannot be read does not wait: the
   supervisor decides at the start as before. The wait is not a queue: two jobs that wait for the
   same end may still meet, and the later one is then refused at its start as before.

The output line: `command`, `exit`, `job`, `status`, `cause` (blocked), `verdictLine` and
`findings` (review) or `reportState` (role), `result`, `answer`, `probeRecord`, `probes` (the
entries of the probe record), `probeExceptions` (the probes that threw) and `deny` (as in the
probe record).

### Launchers

`native` runs the CLI on this host through the platform supervisor (Windows job objects, Linux
subreaper). `wsl` runs the Codex CLI inside a WSL2 distribution through the supervisor's bridge; it
needs the distribution's name, the Linux paths of its Node executable, of the installed bridge
(`dist/src/wsl-bridge.js` of `@temrax/supervisor`) and of a persistent Linux job directory of the
supervisor (`--wsl-slot`), and Windows interop already disabled in that distribution. The Claude CLI
and every writing job run native. Paths are fully qualified; `--codex` is a Linux path under `wsl`,
of a system install of the client (such as `/usr/local/bin/codex`): Codex's sandbox cannot start its
helper from a user install under the home, and the read-profile probe then fails. Git is never
looked up on the search path and no place comes from the environment: `--git` as given, else the
platform's usual place. On Windows that is the real program below `C:\Program Files\Git`,
`ucrt64\bin\git.exe` (Git for Windows 2.56 and later) or `mingw64\bin\git.exe` (earlier), else the
launcher `cmd\git.exe`, which starts the real one as a child and so costs a second process per
call; elsewhere it is `/usr/bin/git`. After that folder come the two in the user's account where
Git lands without administrator rights, with the same three files in each:
`AppData\Local\Programs\Git` (Git for Windows) and `scoop\apps\git\current` (Scoop). The
account folder is the one Windows names, not a variable. With none of them present the command
refuses and names the places; `init` and `deliver` take no `--git`.

### Subscription work

```text
temrax route --operation work --repository <dir> --base <commit> --worktree <dir>
             --role <role> --delivery <id> --prompt-file <file>
             (--codex <file> [--codex-home <dir>] | --agy <file>)
             [--conversation <uuid>] [--git <file>] [--result <file>] [--answer <file>]
```

Choose the native client assigned by the first profile on the base. The project must
release candidate work to the provider and the host must allow its personal subscription.
Use a linked branch under `codex/` or `antigravity/` respectively. Review the
[work admission and read limits](https://github.com/temrax/temrax/blob/main/docs/design/work-path.md#antigravity) first.
The router commits eligible changes through the project hooks. A continuation uses
a new job and the previous conversation. The subscription charge stays unknown.

## Turn on review

With review on, `temrax deliver` merges a change only after a model of another family has
reviewed it. In this example Claude Code writes and Codex reviews on your own subscription.
The project needs the file `temrax init` writes.
Without an installed copy, write `npx temrax` for `temrax`.

1. Sign in to the Codex CLI with your subscription. Then mark this machine as yours, once;
   without the mark a subscription review is refused (`subscription_not_personal`).

   ```sh
   temrax host mark-personal --subscription openai
   ```

2. Turn review on in the project folder:

   ```sh
   temrax agents apply --setup review --writers claude
   ```

   The command changes `temrax.config.json`, shows what it changed and names the commands that
   bring the file to the main branch. Do that before you open the pull request to be reviewed: a
   review reads the configuration of the base commit. For other models, paths or a QA plan see
   [`temrax agents apply`](#temrax-agents-apply).

3. Ask your agent for a change as usual. `temrax deliver` stops with `assignment_missing` until a
   review is recorded, and names the line to type. Put the user's request word for word into a file
   outside the checkout and run it in the project folder, on the pushed branch of the pull request:

   ```sh
   temrax review run --request-file <file>
   ```

   With `--request-file <file>` (never committed or stored by Temrax), the reviewer compares the
   criteria and test code against the user's own words so the delivery can reach **Verified**
   (omitting `--request-file` still runs the review against the pull request title and text, but
   leaves the landed change **Checks passed, proof open**). Exit 1 means that it asks for changes:
   the answer lists the findings. Correct them, commit, push and run the same line again. Its `hint`
   always says what comes next, at the end `temrax deliver`.
   Exit 2 with `probe_failed` means that the reviewer's model did not pass the check of what it can
   read, so it got nothing of the project. The answer says why and which other model to name.

Temrax knows who wrote the change from the sessions of Claude Code, Codex and Antigravity that ran
`temrax deliver`, `qa`, `review run`, `verify run` or `observe session` on this branch, and it takes the
models from their own records. The answer names them under `authors`. When it cannot tell, it asks
instead of guessing. Then name every family that wrote in the change, as `models` in
`temrax.config.json` spells it:

```sh
temrax review run --request-file <file> --author claude
```

Do the same when something was written without one of these commands: by hand with another tool, by a
client that another client started, on another computer, before the branch was created, or on a branch
whose commits you took over. Temrax does not see that. A session that calls
itself `architect` (`temrax observe session --role architect`) plans and is no author. If its own
helpers write, let it name `implementer` instead.

To see who would review whom and what is missing on this computer, run [`temrax agents`](#temrax-agents)
after step 2.

This is the file after step 2, for a project of Node.js:

```json
{
  "schemaVersion": 7,
  "router": {
    "route": "subscription-only",
    "assignments": [{ "role": "review", "profiles": ["openai-review"] }]
  },
  "models": [
    {
      "id": "openai-review",
      "provider": "openai",
      "family": "gpt",
      "model": "gpt-6.1-sol",
      "effort": "xhigh"
    },
    {
      "id": "claude-author",
      "provider": "anthropic",
      "family": "claude",
      "model": "claude-opus-5-6",
      "effort": "high"
    }
  ],
  "security": {
    "providerData": [
      {
        "provider": "openai",
        "operations": ["review"],
        "sides": ["base", "candidate"],
        "attachments": false
      }
    ]
  },
  "operation": { "mode": "single-user" },
  "evidence": { "verify": { "effectLevel": "required" } },
  "review": {
    "familyPolicy": [{ "role": "review", "policy": "other-family" }],
    "required": [{ "role": "review", "paths": "repository" }],
    "rounds": 4
  },
  "mergeGovernance": {
    "gate": { "effectLevel": "required" },
    "verdict": { "effectLevel": "required" }
  }
}
```

`models` needs a profile for the reviewer and one for the **author's** family. Without the
second, an automatically discovered writer is refused (`authors_unknown`) and an explicit unknown
family via `--author` is refused (`author_unknown`); Temrax never calls it.
A review job may take 30 minutes; `router.timeoutMs` (in milliseconds) changes that.

In the long form (`--repository` / `--pull-request`), give `temrax review status` both `--authors`
and `--profile` to check before a review that a profile may review these authors; without `--profile`
the long form plans the round and checks no family of a reviewer to come. From a checkout without
those options, `status` checks authors and family eligibility before the first review automatically.

## `temrax review`

```text
temrax review status
temrax review run [--author <family>[:<model>]]... [--role <role>] [--prompt-file <file>] [--request-file <file>]
temrax review authorize [--request-file <file>]

temrax review status --repository <bare repository> --pull-request <n>
             --repository-name <owner/name> --role <role> [--operation review|role] [--git <file>]
             [--profile <id>] [--authors <file>]
             [--vcs github --gh <file>]
temrax review run --repository <bare repository> --pull-request <n>
             --repository-name <owner/name> --role <role> --authors <file> [--profile <id>]
             --prompt-file <file> --result <new file> [--answer <new file>]
             [--probe-record <new file>] [--operation review|role] [--first-role <role>]
             [--locale en|de]
             [--route api-first|subscription-only] [--read-confinement strict|non-strict]
             [--caller-provider <provider>] [--git <file>] [--vcs github --gh <file>]
             and the client options of `route`
```

For one user, `temrax deliver` checks required reviews. `temrax review status` says whether this change
needs one. Start it with `temrax review run` beside the tests and wait for the approval before delivery.
If delivery still answers `assignment_missing`, `record_stale` or `changes_requested`, run the review and
retry delivery.

**Without an option that names a pull request** `status`, `run` and `authorize` take everything from the
checkout in the current folder, as `temrax deliver` and `temrax qa` do:

- the one open pull request of this branch to the default branch, a draft included, at the pushed
  commit;
- the role: the first one that `review.required` of the base demands for the changed files and that has
  no current passing review. A role with the policy `other-model` comes after the others. One call
  runs one role. `roles` in the answer names all of them. When `review.required` is empty, the command
  refuses with `review_unconfigured` (exit 3); when configured requirements match no changed files,
  the status is `not_required`, exit 0;
- the order: the title and text of the pull request. Each of its lines is marked, so it cannot pass for
  a part of the reviewer's task or of the answer format;
- the authors, as [Turn on review](#turn-on-review) describes. With `--author` the caller names them.
  Either way the authors of earlier verdicts on this pull request still count. In the `single-family`
  mode, and where `review.writtenBy` gives the work of one model of that family reviewers of its own,
  `--author` needs the model, too;
- the client: where its own installer puts it. For Claude Code that is `~/.local/bin`, for the Codex CLI
  `~/AppData/Local/Programs/OpenAI/Codex/bin` and for Antigravity `~/AppData/Local/agy/bin` on Windows.
  Elsewhere Claude Code and Codex are also looked for in `/usr/local/bin`, `/opt/homebrew/bin` and
  `/usr/bin`; for Antigravity Temrax knows no place there. A program that lies in the checkout, also
  behind a link, is never taken. For another place add `--codex <file>`, `--claude <file>` or `--agy <file>`. An OpenAI or a
  Google model over an API key needs no client.

By default, the result and its job record are kept in `<home>/.temrax/state/router/results`, and nothing is
written into the checkout (explicit output options such as `--result` write where requested). The other options below can be added, for example `--prompt-file` for
another order, or `--request-file <file>` in single-user mode (a UTF-8 file outside the checkout holding the user's request word for word; never committed or stored, sent to the reviewer's provider under the project's data release rules so the reviewer can compare criteria and test code against the user's words). As soon as one of `--repository`, `--repository-name`, `--pull-request`, `--vcs`, `--gh`,
`--git`, `--ci` or the app options is given, the call names its pull request itself and needs all
options of the long form, which scripts and team mode use.

The review of one role on one pull request
([design note](https://github.com/temrax/temrax/blob/main/docs/design/review-command.md)). `--repository` is the bare repository of the
local VCS adapter (`vcs-local`): it holds the pull request, its commits and the records. Base and
head are the pull request's now; the configuration is the base commit's, never an installation
folder or the candidate. A base configuration before version 5 has no review section and exits 3
(`review_unconfigured`). A version-5 file that sets up only the router, the models and the review
sections is enough.

With `--vcs github`, as for `temrax gate`, the pull request is read from GitHub through `gh` (`--gh`,
a fully qualified path), and `--repository` is a local repository of the project that holds its
commits (fetch the tip of the base branch first), the records and the reports; nothing is written to
GitHub. The reviewed pair is the merge base of the base tip and the head, then the head: exactly
what the pull request introduces, since the merge queue does not need branches that contain the
tip. Records are still judged against the tip, as the gate judges them. When the base branch changed
a path of that pair's view since the merge base, no record of the pair could count at the gate, so
both subcommands exit 3 with `base_moved_in_view` before any job: merge the base branch first.
`status` names the reviewed pair's base as `reviewBase`.

The newest verdict for `review` or result for `role` on this pull request determines the round.

- Round 1 requires every changed item in the view unless an extra permission limits it to the
  authorized delta. An effective record answers without a new job.
- After a request for changes, even corrections outside `review.required` can reopen review.
  A changed content key or stale role result starts another round with the same role.
- After a request for changes, a follow-up checks the last round's findings first when available.
  Changed lists of required paths call for a full review instead.
- With the defaults, round 2 is a short check if every path changed since round 1 is in the view.
  If the delta does not show a fix, the reviewer checks that finding against the current view.
  The reviewer then judges only the delta. Up to 1.6.4 a short check got no findings of the last round.
- A regular follow-up requires all changed items and the delta. It judges the corrections and what
  they affect. Findings on untouched lines are minor unless verification, review or approval could
  be bypassed or users' data, secrets or repository could be harmed. Set `review.shortCheck` to
  `false` to keep this scope in the last permitted round.
- Exceeding the limit gives `rounds_exhausted` before dispatch.

Rounds are numbered per role and operation in each pull request. The first assessment and each
change to judged entries cost one unit of `review.rounds`, even a return to an earlier state.
Corrections elsewhere that reopen review also count. Empty commits and dependency-only refreshes
are free. A replacement pull request under the same order shares history through a judged path
with the same base entry. Even at the limit it needs its own assessment for unchanged content.

For each new or current verdict, `run` shows `roundsUsed` and `roundsLeft` in the JSON answer
and gives both numbers in `hint`. They count the units charged to this role across linked pull
requests. An extra review can take `roundsUsed` above the limit, and `roundsLeft` stays at zero.
If changes are needed with one round left, the hint asks you to collect and prove all corrections
before that round. Only the user decides whether to allow more.
`status` shows the same counts without charging a planned review.

At `rounds_exhausted`, stop. Show the user the last findings (`findingLines`) if available and ask.
With their agreement, a listed approver can authorize one more review. Or the user can raise
`review.rounds` in a separate pull request on the default branch (default 2, range 1–50 from
configuration version 10, 1–10 in versions 5–9). Then merge the default branch into yours.

For one extra round, the approver runs `temrax review authorize` with the target and role options
of `status` or none from the checkout. Pass the same `--request-file <file>` as for `review run`, if used.
Check the delta and confirm at the terminal. In team mode the acting account must be listed.
In single-user mode type your listed account. An empty response cancels. Confirmation records
one permission in `refs/temrax/review-rounds` in the records repository. It grants no approval.
Use `review run` with the same inputs. The first claim spends the permission before dispatch,
even if the job fails. A new delta, changed history or reuse stays blocked. Linked pull requests
share one exception. `status` never spends it.

`status` writes the plan, the role's records and the newest record's answer, and runs no job. From the
checkout it also names the authors and refuses where `run` would refuse them or the role, in the same
words: without a review that counts, unknown authors are `authors_unknown` here, too.

Use `--profile <id>` to run only that profile. It must belong to the role at the target
base and be eligible for the declared authors. Otherwise the command refuses with
`profile_not_eligible` before calling a provider. Without a selection the first eligible
profile runs, with at most one fallback from its provider.

For an explicit verification order, pass `--contract <file>` to both review subcommands.
Otherwise the order covers the repository. The [review key](https://github.com/temrax/temrax/blob/main/docs/design/verdict-record.md#validity)
preserves a verdict across unrelated base changes, replays and empty commits. A supplied
profile must match the one that produced the answer, including after a fallback.
Review combines the stored authors for that work with any supplied declaration and checks
current family policy. The gate also accepts `--authors <file>` for the current head.
Role results still require a matching author set.
Before the first review in the long form (`--repository` / `--pull-request`), `status` needs both
`--authors` and `--profile` to check family eligibility. From a checkout without those options,
`status` already checks family eligibility before the first review.

`run` reads the author declaration (`{ "candidate": "<head>", "entries": [{ "kind", "family",
"model" }] }`; anything else is `authors_unreadable`), assigns the role, appends a fixed block that
names the round and its required items to the prompt, then for a verdict the answer format
(`FINDING:` lines and one last `VERDICT:` line), and runs the job as `route` does. A finished
job's record is written to `refs/temrax/verdicts` or `refs/temrax/results` and reported on the pull
request in the language `--locale` names. A blocked job writes no record, so its round stays free.
`--probe-record` (a new file in an existing folder, a fully qualified path) receives the probe record
of a job that ran, in exactly the form `route` writes, also when the job is blocked; a round
without a job (a current record, a blocked plan or assignment) writes none. An existing file or a
relative path refuses before any job.

The answer of a record: a verdict passes when it approves and has no finding of a severity in
`review.fixLevels`; a role result when its state is `finished`; and either only when its read
profile counts (`non-strict` only with `review.acceptNonStrict`, which the report discloses). Under
`mergeGovernance.verdict.effectLevel` `observing`, a blocking answer exits 0 and says `wouldBlock`.

The exit codes are those of `route`: 0 passes (or observing), 1 a blocking answer, 2 a blocked job,
a refused write or a failed report, 3 a refusal before any job (an option, the configuration, the
authors file, the pull request, `base_moved_in_view`, a blocked assignment), 4 an unexpected
failure. The output line:
`command`, `subcommand`, `exit`, `status` (`written`, `current`, `not_required`, `blocked`, `job_blocked` or
`refused`), `role`, `operation`, `pullRequest`, the record (`kind`, `digest`, `round`), `roundsUsed`,
`roundsLeft` and `hint` for a verdict, the verdict
line, the number of `findings`, the `findingLines` with `severity` and text in the order of the
answer (for an earlier review those of its report, the worst first, and null when the report is not in
this repository) and the outcome or the state, `readProfile`, `standing`, `effectLevel`,
`reasons`, `wouldBlock`, `report`, `result`, `answer` and, after a job, `probeRecord` (the file, or
null without the option).

## `temrax gate`

```text
temrax gate --repository <bare repository> --repository-name <owner/name> --pull-request <n>
            [--contract <file>] --green <digest> --checkout <worktree> [--git <file>]
temrax gate --vcs github --repository <records repository> --repository-name <owner/name>
            --pull-request <n> [--contract <file>] [--green <digest>] --gh <file> [--git <file>]
temrax gate accept --repository <bare repository> --repository-name <owner/name>
            --pull-request <n> --contract <file> --surface <id> [--surface <id> ...] [--git <file>]
            [--vcs github --gh <file>]
temrax gate records --repository <records repository> --repository-name <owner/name>
            --pull-request <n> --base <commit> --head <commit> [--contract <file>] [--git <file>]
temrax gate queue-plan --repository <records repository> --repository-name <owner/name>
            --pull-request <n> --base <B> --head <H> --group <Q> [--contract <file>]
            --run-id <id> --attempt <n> --workflow-ref <ref> --workflow-sha <commit>
            [--parts] [--pin-tag <pin-n>] --pin-commit <commit> --out <folder> [--git <file>] [--node <file>]
            [--gh <file>]
temrax gate queue-plan --remote <https URL or full path> --repository-name <owner/name>
            --base <B> --group <Q> --gh <file> [--pull-request <n> --head <H> [--contract <file>]]
            --run-id <id> --attempt <n> --workflow-ref <ref> --workflow-sha <commit>
            [--parts] [--pin-tag <pin-n>] --pin-commit <commit> --out <folder> [--git <file>] [--node <file>]
```

The merge path of single-user mode ([design note](https://github.com/temrax/temrax/blob/main/docs/design/gate-command.md)).
`--repository` is the bare repository of the local VCS adapter, which holds the pull request, its
commits and every record. The single-user queue uses repository scope without `--contract`.
Team submissions require a contract head, and every changed path must fall inside its scope.
The standalone gate reads the green record named by `--green` and rechecks the clean worktree
named by `--checkout`.

For a ready GitHub pull request in single-user mode, omit `--green` to verify the full selection
in the temporary merge checkout. The gate rechecks the receipts before submitting the head.
A failed, incomplete or observing run blocks submission. If your tests need installed project
tools, run `temrax verify run` in the prepared checkout and pass its green digest instead.
Team mode and the local adapter still require `--green`.

With `--vcs github` ([design note](https://github.com/temrax/temrax/blob/main/docs/design/vcs-github.md)) the pull request is read from
GitHub through `gh` (`--gh`, a fully qualified path; Temrax holds no token), and `--repository` is
a local repository of the project that holds its commits and every record. The gate judges the merge
commit of the tip of the base branch and the head, computed there and never pushed, in a worktree it
adds and removes itself, so it takes no `--checkout`; a conflict exits 1 with `merge_refused` and
`merge_conflict` before any judgement. Reports stay in that repository. A queue takes the exact head.
Without a queue a single user with `gh` can land a ready PR from the same repository on its
default branch where the rules allow it, and gets [the command to merge](#a-protected-default-branch) elsewhere. The head must include the current base and match the checked
tree. A changed base stops the update. If the result is uncertain, the gate exits 2 with
`update_unconfirmed`. Inspect the PR and branch before proceeding. A team still needs the merge queue on GitHub.

`gate` judges the pull request with the base's configuration and the stored records, writes the
decision to `refs/temrax/decisions`, reports it on the pull request, and merges only an open decision
of a required gate (`mergeGovernance.gate.effectLevel`) that is still current, bound to the base,
head and tree the decision names. An observing gate records `would-merge` or `would-block` and never
merges. There is no option that skips a check, and no command `merge`.

`gate records` checks the [published stores](https://github.com/temrax/temrax/blob/main/docs/design/published-records.md) before
enqueue. Both commit options take full IDs. In single-user mode omit `--contract` for the default
head. The answer has `choice: null` and the command writes no choice. A team supplies the
authorized contract, which the command binds to the head in `refs/temrax/choices`. A missing or
conflicting choice stops the submission. A successful check returns the tips to publish and
the record counts. The caller pushes exactly those tips.

Partitioned plans (`--parts`) identify the tool by its full `--pin-commit`. The older unpartitioned
format also requires `--pin-tag`. A label cannot substitute for a commit.

`gate queue-plan` is job P of the merge queue run in stage 1b, and `gate queue-run` with its stage
1b options job G ([design note](https://github.com/temrax/temrax/blob/main/docs/design/queue-gate.md), "Trust boundaries of G and V").
P plans at `--group` from a read-only worktree without executing the candidate. The protected base
sets the mode. A single-user plan includes every selected group. A team plan needs a matching
architect confirmation for `--head` and may exclude only eligible groups. P creates `--out` with
`manifest.json` and its records under `evidence/<sha256>`. Exit 0 reports `planned` with the
manifest digest and either `selection: full` or the team confirmation. Exit 1 reports `unplanned`
and writes nothing. A Node `adapter_refused` names in `checks` the
check it could not plan and why (`launcher_unknown` for a project tool whose identity the lockfile
does not give exactly). P plans from the current subject. With `--remote` in place of
`--repository` (row M7.6e) P takes only Q and B: it reads Q's queue entry through `--gh` with
`gate queue-run`'s reader, fetches Q, H and the published records from the remote into a
repository of its own, and resolves the pull request, H and the contract chosen for H with G's own
steps; the contract head comes from the published contract store. A step that fails exits 1 with
`unplanned` and G's reason (`entry_stale`, `contract_unchosen` and the others, or
`contract_unstored`, `contract_unreadable`), and the line names the pull request and head from the
moment P read Q's entry current. The three subject options come all three or not at all; given
with `--remote` they must agree with what P resolved, else `subject_mismatch` names both. Every
option form is checked before anything is read. G's `gate queue-run` takes
`--history-out` with the other stage 1b options and writes only the current store tips and manifest there.

`gate accept` runs only at a terminal. It shows the head, its tree, the contract and the images of
the named surfaces, and the approver types the account. The record is written only for an account
the base lists in `mergeGovernance.approvers`; no option can name the account or answer in advance.

The exit codes are those of `route`: 0 merged, enqueued, verified or an observing decision (accept: written);
1 a block, or a merge the adapter refused on the request or its target such as `stale_base`
(accept: not accepted or an unlisted account); 2 a refused composition, a decision that stayed not
current over three judgements, a failed report or another adapter refusal (accept: a refused write);
3 a refusal before any judgement (an option, the pull request, the checkout, the base, no terminal);
4 an unexpected failure. The output line of `gate`: `command`, `exit`, `outcome` (`merged`,
`enqueued`, `verified`, `observed`, `blocked`, `merge_refused`, `refused`, `not_current`, `report_failed`),
`pullRequest`, `base`, `head`, `tree`, `contract`, `green`, `decision`, `report`, `merge`, `reason`
and `judgements`, with `verified` also `hint` and `next`.

## `temrax doctor`

```text
temrax doctor [--git <file>] [--claude <file>] [--codex <file>] [--codex-home <dir>]
              [--launcher native|wsl] [--wsl-… as for route]
              [--claude-model <model> --claude-effort <effort>]
              [--codex-model <model> --codex-effort <effort>] [--probe-profiles] [--config-dir <dir>]
              [--verify-repository <dir> [--verify-base <commit>]]
              [--vcs github --gh <file> --repository-name <owner/name>]
```

`doctor` creates a disposable folder under `~/.temrax/state/tmp` on the host and, for WSL,
under that path in the distribution user's home. Temrax checks ownership and
write access on each use. On Windows, check write access by other accounts.
Explicit write grants can remain after inheritance is disabled. Temrax removes both disposable folders at the end. Each check
runs in a job directory of its own there, so one unconfirmed end blocks no other check.
Only when a check's process end stays unconfirmed are the run's disposable
folders kept and named in the operator steps, since removing them could race the workload.
`doctor` leaves persistent job directories untouched. On Linux and in WSL the supervisor reads
a disposable copy of the records. On Windows `doctor` reads records without running cleanup.
For an old verification job it can also check whether the Windows Job Object still holds processes.

On every platform the slots reader locks the state for the read. The supervisor checks for live
holders, building its Windows helper in the disposable folder. A file, link or junction in place
of a state folder gives `state_unreadable`. Only `temrax slot reap` inspects held jobs. `jobs.verify`
counts steps recorded by `temrax verify`. `doctor` changes no host or distribution setting.

The `procedure` field reports whether the marked instructions in `AGENTS.md` are `current`,
`earlier`, `changed`, `missing` or `unreadable`. It uses the verification checkout, then
`--config-dir`, then the working directory. When `doctor` recognises older Temrax instructions or
skill files and detects no conflicting edits, it suggests running `temrax init` on the default
branch. This advice leaves the files and exit code unchanged.

The `recording` field says for each client what `temrax observe` cannot record of its work on this
computer, and why. It only looks whether the client's session folder exists. The observation never
changes the exit code.

`--probe-profiles` covers Claude Code and Codex. Antigravity is not among them: Temrax probes it at
the start of each review that it does.

The read-profile probe (`--probe-profiles`) runs the real client on the subscription like `route`
does, in its own home: the client keeps its own session record there, as after any review.
Disposable client homes would need copies of the client's login, which `doctor` does not make.

| Check                                 | Passes when                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `native.helper`                       | The supervisor's helper builds in a disposable folder and answers its verbs (Windows: `birth`, `identity`, `cleanup`; Linux: the build), and on Windows every helper already built in the CLI's job directories and the slots' identity folders answers them too; otherwise `helper_start_failed` or `policy_blocked` with the cause, and the Smart App Control state and whether the Code Integrity log is readable as context                                                                                                                                                                     |
| `native.launcher`                     | A process tree (root and child) runs through the native supervisor with a confirmed end and both outputs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `git`                                 | The Git given with `--git`, or the one at its usual place, answers `--version` through the native launcher and is 2.38 or newer (`git_too_old`, no delivery lands before). Up to 2.40 an operator step says who needs 2.41                                                                                                                                                                                                                                                                                                                                                                          |
| `client.claude`, `client.codex`       | The client answers `--version` on its launcher; the version is recorded                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `wsl.environment`                     | The distribution runs WSL2 with Windows interop disabled (no enabled Windows binary format, no interop variable)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `wsl.launcher`                        | A process tree runs through the bridge in a disposable Linux job directory with a confirmed end                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `jobs.git`, `jobs.native`, `jobs.wsl` | The last job of the job directory has a confirmed end, or the job directory is unused                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `jobs.verify`                         | No job directory of a verification holds a job without a confirmed end whose processes may still run; provably gone leftovers (host restarted since, or recorded processes ended with no remaining job) pass and are listed as information (`staleJobDirectories`), while unclear or potentially living leftovers block and name each folder                                                                                                                                                                                                                                                        |
| `slots`, `slots.<state folder>`       | No slot state exists (`slots`), or per state location below `state/execution`: the record reads exactly and no hold or waiting contender belongs to an ended process (`reap_needed`) or one the supervisor cannot judge (`holder_unknown`); `state_unreadable` and `state_busy` block                                                                                                                                                                                                                                                                                                               |
| `host.personal`                       | Passes for a host marked personal (`marked`, with its providers and time), an unmarked host (`unmarked`) and a CI run (`ci`); a record at the mark's place that the router does not read as a mark blocks (`mark_refused`, the reader's reason in the detail, an operator step)                                                                                                                                                                                                                                                                                                                     |
| `profile.<client>.<launcher>`         | With `--probe-profiles`: a probe on the subscription of a provider the personal-host mark does not cover, and every subscription probe in a CI run, is not run (`subscription_not_personal`, no launch); otherwise the read-profile probe of `route` passes on the subscription; the detail names the model, the effort and the checks that failed, and for the Codex CLI the summary of its trace; a passed probe of the Codex CLI is remembered as the qualification of its key (`qualification` names the key), a failed one forgets any pass of that key (`forgotten`)                          |
| `qualifications.codex`                | Always passes: the detail lists each remembered qualification of the `strict` read confinement with its state as `route` would judge it now (`valid`, `obsolete` when its probe criteria version or digest no longer matches the current builder, `expired` after the maximum age of the configuration in `--config-dir` or else 7 days, or `refused` when its record does not read exactly), its key parts and its time                                                                                                                                                                            |
| `verify.configuration`                | With `--verify-repository`: the repository's own Git configuration holds no key that could steer Git, and `temrax.config.json` at `--verify-base` (default the checkout's `HEAD`) is read through Git and resolved; the detail names its version, whether the evidence section is `configured` or the `defaults`, the adapter, the check kinds, the effect level, the unknown policy, the store, the approval ref and the slot state folder verify runs take                                                                                                                                        |
| `verify.adapter`                      | The installed stack adapter the configuration names answers `describe` through the native supervisor, in a disposable job directory; the detail names the adapter, its version and runners                                                                                                                                                                                                                                                                                                                                                                                                          |
| `verify.runners`                      | The adapter plans the whole tree (`affected` of every path, then `steps`) and every test step's runner is qualified; the detail counts qualified and blocked steps per runner                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `verify.reuse`                        | Never passes: `not_run` `no_grant`, since reuse needs a tier-3 grant from protected installation configuration and no adapter has one                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `vcs.github.settings`                 | With `--vcs github`, `gh` can read the active rules. A signed-in single user (`gh auth login`) needs write access to the default branch. The path says who lands a change: `queue`, `fast-forward` (Temrax), `hand-over` (you, with the command that `temrax deliver` gives, also where the repository only squashes) or `blocked`. A team or a project with a required queue gate also needs its bound `.github/workflows/queue-gate.yml`. The detail lists each problem, workflow binding, status check and ruleset. A check a candidate could satisfy appears as a `candidate_satisfiable` note. |

When the current folder holds the project named by `--repository-name` from another server than
github.com, `vcs.github.settings` asks nothing. It is blocked with `host_unsupported` and names the
server.

A check is `passed`, `blocked` with a reason, or `not_run` with a reason (`launcher_unqualified`,
`not_requested`, `configuration_refused`, `no_grant`). A verify check passes only from an answer it
read: without a qualified native launcher no adapter starts, and an adapter answer whose end the
supervisor did not confirm blocks (`adapter_no_answer`). The adapter works in the checkout, so doctor
owns it for that time like a verification: beside a running one the verify checks are `not_run` with
`checkout_busy`, and a job of an earlier one without a confirmed end blocks them (`end_unconfirmed`).
The **support matrix** lists only the launchers whose probe passed on this host
and only the clients whose read-profile probe passed. The profile probe calls the model once per
client; without `--probe-profiles` no model is called.

### The check of a team

```sh
temrax doctor --verify-repository <project folder> --vcs github --gh <file> --repository-name <owner/name>
```

In a project with `teamCheck`, `temrax doctor` reports check `team.check` in place of
`vcs.github.settings` (or `not_run` with reason `not_requested` without `--vcs github`). It
compares the rules that hold for `main` with that setup and only reads. `teamCheck` comes from the
commit that is checked out, or from `--verify-base`. The detail begins with one sentence on where
the team stands, then lists each finding with its cause and the next step (for example, when
`check_missing` fires under `workflow-pr`: "Error: a workflow is required, but the check temrax is
not, so GitHub does not require an up-to-date branch. A pull request behind main can land on a state
that was never tested."). With `teamCheck`, open a pull request on GitHub.
`temrax deliver` does not automate this workflow.

| `state`                         | What it means                                                                                       |
| ------------------------------- | --------------------------------------------------------------------------------------------------- |
| `enforced_pr`, `enforced_queue` | Every pull request, or every group of the merge queue, is tested before it lands. Only these pass.  |
| `prepared`                      | GitHub does not require the check yet.                                                              |
| `incomplete`                    | One of the two rules is missing: the workflow file, or the up-to-date branch.                       |
| `mismatch`                      | Another rule does not match, for example a missing pull request or approval by a code owner.        |
| `exception`                     | A ruleset of the check (including a `merge_queue` ruleset) names somebody who may merge without it. |
| `unreadable`                    | GitHub did not show the rules, or not whom they except. That is no confirmation.                    |

- GitHub shows whom a ruleset excepts only to an account that may change it. Any other member gets
  `unreadable` for rules that hold.
- An organization may require files and checks of its own as well. They do not count here, and
  neither do exceptions from rulesets that hold none of these rules.
- Rulesets count together, but an exception in any that holds one of these rules is a finding, also
  when a second ruleset holds the same rule for everybody. A classic branch protection is not read.
- It does not see everything a team decides: whether `CODEOWNERS` names the files of the check, and
  whether an approval still counts after a later push. It looks at `main` only.

### Helper failures

A check whose job never started because the supervisor's helper failed is blocked with the
helper's class, not as an unconfirmed end: `policy_blocked` when the operating system recorded that
its application-control policy refused the helper (Windows, an enforced-block record of the Code
Integrity log), `helper_start_failed` for any other or unproven cause. The detail names the call,
the executable, Node's error code, the exit status and, for a policy block, the record. Nothing ran,
so the disposable folder goes. The Smart App Control state is context only and never the cause.
`doctor` changes no protection setting and needs no administrator rights.

### Unconfirmed jobs

A lost keeper (`unconfirmed_after_keeper_loss`) or unknown job end (`end_unconfirmed`) blocks
reuse of that directory. Temrax never releases or replaces it. If processes may remain, end
them before moving the directory aside. Restart the host or, for WSL, use `wsl --shutdown`
(which ends every Linux process). A live job reports `job_active`. On Windows the supervisor's
helper recovers a lost client itself.

### Operator steps

`operatorSteps` lists required actions such as reaping a slot or disabling Windows interop
(`[interop] enabled=false` in `/etc/wsl.conf`, then `wsl --terminate`). Notes about old verification
jobs whose processes are provably gone need no action for `doctor` to pass.

## `temrax host`

```text
temrax host mark-personal --subscription "<provider ids>"
temrax host unmark
```

Subscription routes stay personal (REQ-SEC-006): the router allows a subscription only on a host the
operator marked as personal, for the providers the mark names, and never in a CI run. Without the
mark `subscription-only` jobs are refused (`subscription_not_personal`, exit 2, no call), `api-first`
jobs never switch to the subscription, and `doctor` runs no subscription probe; a server therefore
uses the API route only.

- `mark-personal` writes the mark for the comma-separated provider ids (for example
  `"openai,anthropic"`), each once, in the registry's form, then reads it back with the router's
  reader. It is refused in a CI run (`host_in_ci`). The record holds the ids, the time, and a
  digest of the host name and the user name, never a key. A record the reader does not accept is
  removed again and the command exits 1 with the reader's reason.
- `unmark` removes the mark; a host without one stays unmarked.

The output line names the verb, the state and the mark's file. The mark's rules and stated limits
are in `docs/design/personal-host.md` of the repository.

## `temrax slot`

```text
temrax slot run --cwd <dir> [--config-dir <dir>] [--lanes <n> | --exclusive] [--label <id>]
                [--resource <name>]... [--docker <file>] [--root <dir>] [--delivery <id>]
                -- <file> [<argument>]...
temrax slot status [--config-dir <dir>] [--state-dir <name>]
temrax slot cancel --acquisition <acquisition> [--config-dir <dir>] [--state-dir <name>]
temrax slot reap [--config-dir <dir>] [--state-dir <name>] [--docker <file>]
temrax slot release --operator <acquisition> --reason host-restarted|processes-ended|resource-removed
                    [--config-dir <dir>] [--state-dir <name>] [--docker <file>]
```

`slot` is the slot API of `@temrax/slots` on this host: N load slots and one exclusive window per
state location, waiting in arrival order, a protected run that ends only through `cancel`, and
`reap` as the release after a crash (the operator release is its operator-confirmed form for one
hold). The operation is the first word; each operation takes
only its own options, and `--resource` is a list option. The slot state lives in
`<home>/.temrax/state/execution/<state folder>`, the job directories of its protected runs beside
it in `<state folder>.jobs`, those of resource calls in `<state folder>.lanes`.

For status, cancellation, reaping and operator release, `--state-dir` selects a folder
by its validated slot name under `execution`. This overrides only the name. For example,
use `temrax slot reap --state-dir example-verify` when `evidence.verify.stateDir` names
`example-verify`. Doctor prints the command for the affected folder.

1. **Configuration** only from `--config-dir` (the folder holding `temrax.config.json`; nothing is
   searched). Version 3: its `execution` section (slot count, lanes, the window, acquisition
   deadline, runtime limit, report interval, cancel wait, state folder, resources). Versions 1 and
   2, and no `--config-dir`: the documented defaults (two load slots, one lane, the window offered,
   a 4 h acquisition deadline, a 1 h runtime limit, 60 s reports, a 120 s cancel wait, the state
   folder `default`, no resources). The output names which applied (`configuration`). A refused
   configuration exits 3 (`config_refused`). Contenders of one state folder should agree on its
   load slot count.
2. **`run`** reaps first, then acquires one hold (`--lanes`, 1 by default, or `--exclusive` for the
   window) under `--label` (`run` by default) with the resources named, runs the command once in
   the hold through the supervisor, and releases the hold. The command follows `--`: a fully
   qualified executable and its arguments, passed as a vector and never through a shell or the
   search path, in `--cwd`, with the resources' run environment over this process's environment.
   Its standard output and error go to the CLI's standard error; standard output stays the one JSON
   line. A configured `postgres-docker` resource needs the Docker client (`--docker`, else its
   usual place; never the search path); its calls run through the supervisor.
   During a protected command, received SIGINT and SIGTERM signals request one cancellation.
   The client waits for the result and leaves the slot held if release cannot confirm the end.
3. **Waiting.** When the run joins the queue, the CLI emits a `time_span` wait start (and its end
   once the wait ends) into the observation inbox of `--root`, by default `--config-dir`, in the
   `operational` stream of the configuration's namespace: phase `slot`, wait reason `host` when
   the exclusive window is held, requested by this run or by a contender that arrived earlier, and
   `slot` otherwise; source `temrax-slot`, the span named after the acquisition, the delivery from
   `--delivery`. No free text and no path. An explicit `--root` inside a checkout refuses the command.
   Without an explicit root, a missing `--config-dir` or one in a checkout disables emission.
   The output's `waited` names the reason, the milliseconds and what the inbox answered.
4. **`status`** lists holds (acquisition, entry, label, slots, holder and whether the supervisor
   says it lives, times, `running`, a cancel request), waiting contenders and recent reaps.
   **`cancel`** records a cancel request for a hold and waits for its run's confirmed end.
   **`reap`** releases what processes proven ended left and lists what it keeps, with the operator
   step for each reason other than `holder_living`.
5. **`release --operator`** releases one hold that `reap` can never end, when the supervisor shows
   that no helper of its job works any more: a reserved start whose generation never appeared and
   whose not-started marker is gone, a job whose helper the supervisor proved lost
   (`keeper-lost`, `witness-lost`), or a lease whose end its adapter cannot confirm. It is refused
   while the holder lives or cannot be judged (`holder_living`, `holder_unknown`) and for every
   other state of the job (`run_active`): one the supervisor still works on (`cancel` ends it), or
   one whose records do not show that its helper ended. End the job's processes (restart the host)
   or remove what the lease made through the operating system first, then state that with
   `--reason`. One JSON line is appended to `<home>/.temrax/state/execution/operator.jsonl` before
   anything of the hold changes: time, state folder, acquisition, entry, label, holder identity,
   job state (`none`, `ended`, `unconfirmed`, `start_unconfirmed`), the resources the hold records
   leases of, and the reason; the output adds the leases whose end stayed unconfirmed. The job
   directory of an unconfirmed job stays.

| Exit | `slot`                                                                                                                                                                                                                                                            |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | `run`: the command ended with exit code 0 and the hold was released; `status`; `cancel` ended the run; `reap` kept nothing but living holders; the operator release released                                                                                      |
| 1    | `run`: the command ended with another exit code or after a cancellation; `cancel` of a hold that does not exist; `reap` kept a hold the operator must look at; a refused operator release                                                                         |
| 2    | The slot job is blocked: not admitted (`deadline_passed`, `resource_refused`, `state_busy`, `state_unreadable` and the other slot refusals), the run's end not confirmed, the launch failed, or the hold kept because it could not be released (`releaseRefused`) |
| 3    | Refused before any slot was asked for: options, configuration, or a request the configuration does not allow (`invalid_request`, `window_not_offered`)                                                                                                            |

## `temrax verify`

From a clean project root in Bash, after fetching `origin/main` and committing a change:

```sh
npx temrax verify run --repository "$PWD" --base "$(git rev-parse origin/main)"
```

If `temrax` is already on `PATH`, you can omit `npx`.

```text
temrax verify plan
temrax verify run
temrax verify check   [--repository <dir>] [--command <name>]... [tools]
temrax verify plan    --repository <dir> --base <commit> [--contract <file>] [tools]
                      [--enforcing <prefix>]...
temrax verify approve --repository <dir> --base <commit> [--contract <file>] [tools]
                      --approver-profile <id> --evidence <path>:<line>... [--exclude <group>]...
                      [--enforcing <prefix>]...
                      [--vcs local|github] [--ci github-actions|none] [--gh <file>]
temrax verify confirm --repository <dir> --base <commit> --head <commit> --contract <file>
                      [tools] --approver-profile <id> --evidence <path>:<line>...
                      [--exclude <group>]... [--enforcing <prefix>]...
                      [--vcs local|github] [--ci github-actions|none] [--gh <file>]
temrax verify confirmation --repository <dir> --base <commit> --head <commit> --contract <file>
                      [--git <file>]
temrax verify run     --repository <dir> --base <commit> [--contract <file>] [tools]
                      [--approval <digest> [--known-failing <digest>]] [--enforcing <prefix>]...
temrax verify aggregate --repository <dir> --base <commit> --contract <file> [tools]
                      --approval <digest> --assign-candidate <commit>
temrax verify recheck --repository <dir> --base <commit> --green <digest> [--git <file>]
temrax verify aggregate-status  --repository <dir> --base <commit> [--git <file>]
temrax verify aggregate-release --repository <dir> --base <commit> --run <run> [--git <file>]
temrax verify --ci-shard --ci-out <folder name> [--git <file>]
temrax verify queue-run --repository <dir> --plan <folder> --out <folder> --attempt <n>
                      [--git <file>] [--node <file>]
tools: [--git <file>] [--node <file>] [--python <file>] [--playwright <file>]
```

`verify` composes `@temrax/verify`; the design note is
[verify-command.md](https://github.com/temrax/temrax/blob/main/docs/design/verify-command.md). Without
options, `plan` and `run` use the enclosing Git checkout and the commit recorded locally at
`origin/HEAD`; with options, supply both `--repository` and `--base`. `verify check` runs the
configured test commands (from working-tree `temrax.config.json`) once on the checkout as it stands
to check that setup works without writing delivery proof or evidence (`--command` repeats to run
selected commands). `--repository` is the candidate checkout,
its `HEAD` the candidate and `--base` the expected base commit. Single-user `plan`, `approve`
and `run` default to repository scope. Teams supply `--contract` as a regular UTF-8 file
of at most 64 KiB. The record reader rejects an unreadable or invalid contract
(`contract_unreadable`, `contract_refused`). Git and tool paths must be fully qualified.
Git defaults to its usual place, `node` to the
Node that runs the CLI, and `playwright` is absent unless given. For a Python project without
`--python`, `verify` resolves `TEMRAX_PYTHON`, an active external `VIRTUAL_ENV`, an ignored
project virtual environment or an active external `CONDA_PREFIX` automatically. `--evidence`,
`--exclude` are list options.

**Project tools.** The `node` adapter names the compiler, Prettier and ESLint by their identity in
the lockfile (`pkg-` tools). With a root lockfile the same applies to Vitest and Playwright.
The server can plan before installation. Listing cases and running steps require the matching
installation. The CLI binds each tool to its launcher, run by the profile's `node`, when the
installed package is the one the plan names; the answer names how each bound (`launchers`), and an
obligation whose tool did not bind blocks (`runner_unqualified`). The bound launchers are no part of
the environment profile the plan binds.

**Team confirmation (REQ-VERIFY-024).** Only teams use `confirm` and `confirmation`.
The architect runs `confirm` against the records repository that holds the base and `--head`.

- It forms the merge of the head into the base, as the queue would: `merge_conflict` when they do
  not merge cleanly. Git's own merge forms it in a scratch repository that reads the repository's
  objects, so the repository's configuration, attributes and replace objects play no part; its
  configuration is checked first (`unsafe_git_configuration`, as for a plan). Only a clean merge
  writes its objects into the repository.
- It refuses any changed path outside the contract's scope (`contract_scope`), before anything runs.
- It plans the predicted merge in a temporary worktree. The team approval binds the acting
  account, the base, the head, the merge tree and the selection.

`confirmation` plans and writes nothing, the merge's objects included. It answers whether such an
approval is stored for exactly this base, head, the merge's tree and the contract:

- exit 0, `confirmed`, with the approvals' digests;
- exit 1, `unconfirmed`, with `confirmation_missing` or `merge_conflict`.

A store with a record the reader refuses, or a commit that does not resolve, is a refusal
(`verify_refused`), never `confirmation_missing`.

**The queue run's V (stage 1b).** `queue-run` is job V of the merge queue run. `--repository` is
its checkout of the group commit (`checkout_mismatch` otherwise), `--plan` P's artifact folder of
the same run (`plan_unreadable` for a manifest or record that does not read, or a record not under
its digest), `--attempt` V's own attempt of the run. It counts the cases, builds the scaffold,
derives the server approval, stores both in the checkout's approval store, runs P's obligations as
`run` does, and writes `--out`: `manifest.json` (`ci-verify-run`) and the green record, step
records and dispatches as `evidence/<sha256>`. Exit 0 is `ran` with the green record's digest;
exit 1 is `failed` with the reason, and the manifest names no green record; its `run` names, among
where it stopped, how each project tool of the plan bound to the launcher V's install wrote
(`launchers`: `bound`, `missing`, `version_mismatch`, `integrity_mismatch`, `bin_mismatch`,
`unreadable`; row M7.6n).

Every rule comes from `temrax.config.json` at the base, read through Git (claim 11): the stack
adapter, the check kinds `evidence.stack.checks` it is started with, the unknown policy, the effect
level, the store, the approval ref and the slot settings. The candidate's own
configuration plays no part, and a candidate that changes it together with product code is refused
at admission (`mixed_change`). Required check kinds of an adapter that has no build and static parts (any but `node`) stop
the plan (`checks_unsupported`), so do
[test commands](https://github.com/temrax/temrax/blob/main/docs/design/test-commands.md#refusals-before-anything-runs) that cannot run, and so do conflicting facts the adapter gives for one step that
several groups name (`steps_conflicting`); doctor blocks on both too. A version-2 contract head
must be its package's authorized contract in the contract store the base's version-5
configuration names, judged with its approvers, before any adapter runs; else the plan stops
(`contract_unauthorized`, or `contract_superseded` for an earlier revision). A version-1 head
plans as before. Before any other Git call the repository's own Git configuration is
read: a key that could steer Git stops the plan (`unsafe_git_configuration`).

1. **Plan** (all three operations): the installed adapter runs out of process through the
   supervisor; `planChange` plans the change between base and `HEAD` (tier 1: no test graph, the
   whole suite); the adapter's `steps` answer gives each step's qualification, report and listing.
   A step whose runner lists its cases runs its listing through the supervisor with the step
   environment; its report path must be writable inside the checkout (no link on its way, no case
   alias). A listing that cannot run that way, has no tool or does not end confirmed with exit code
   0 leaves its step `failed` in the inventory. The `inventory` answer counts the cases. A plan that cannot be made exits 1 with
   `stage` `plan` and its reason; `plan` and `approve` exit 1 with `inventory_missing` when the
   cases cannot be counted. `plan` stores nothing and names the scaffold digest an approval binds.
2. **Approve** with `--approver-profile` for a team run or to apply a known-failing list. In team
   mode only, `--exclude` may name a non-mandatory group in the plan. Every decision names
   the `--evidence` lines that admission checks at the bound head.
   The approval retains the `within` value required by its format. The command stores the
   approval and its inputs under the approval ref and prints the digest.
3. **Run** in single-user mode needs only `--repository` and `--base`. It runs the full selection
   fresh. The gate checks the counted plan and a receipt for each obligation. With `--approval`,
   the stored decisions apply. The output names the verdict, reason, mode,
   whether it blocks, where a blocked run stopped and why admission refused, the counts, each
   obligation, the failed test names, messages and reports when available, a hint with the cure, the recorded
   digest and the green record. Exit 0 unless the result blocks (a run of
   effect level `required` that did not pass): an observing run exits 0 whatever its verdict.

Several checkouts can verify at the same time. In one checkout a second verification is refused at once
(`checkout_busy`): start it again when the first one has ended. `end_unconfirmed` means that an earlier
verification of this checkout left a job whose end nobody can prove. The message names its folder. See
[one verification per checkout](https://github.com/temrax/temrax/blob/main/docs/design/verify-command.md#command).

Each verification step inherits a fixed set of variables for its platform, including the search
path, temporary folder and time zone (`TZ` on both Windows and POSIX). The lists in
`src/verify-plan.ts` contain no credential names. On Windows, two spellings with different
values for the same variable cause `environment_ambiguous`.

State lies below `<home>/.temrax/state/verify`: `evidence` (the local evidence
store), `journal/<store key>` (one per approval store: the repository's common Git directory, the
approval ref and the store's first commit, so a project cloned anew at the same place starts afresh), `results/<run pseudonym>/verify-result.json` (the recorded result, for
`temrax observe --verify-results`) with `output-<command>.log` beside it for a test command that did
not pass, and `jobs` (the job directories of the adapter and the listings, a folder for each verification).
A store destination other than `local` is refused (`store_unsupported`).

A run stopped before a base plan exists (the plan stage) records no verify result.

**Recheck** (REQ-VERIFY-009)

`temrax verify recheck` checks whether the green record named by `--green` applies to the
checkout's `HEAD`. An empty commit or replay with the recorded
tree can count. For a merge onto `--base`, the other parent must have the recorded tree and
the merge must preserve the verified changes. The original head stays on the record. Recheck opens no
slot, runs no listing and starts no step; the installed adapter is asked only `layout` and
`affected` for the paths the base moved by. The rules come from `--base`; the checkout must be
exactly `HEAD`'s tree (`dirty_tree` otherwise). Exit 0 `holds` with the moved paths, exit 1
`stale` with the reason (`green_missing`, `head_not_merged`, `test_impact`, …) and its detail. At
tier 1 (`node`, `python`) every move of the base has a test impact.

Before its first slot acquisition, verification reaps holders proven to have ended.
SIGINT and SIGTERM abort a pending wait or ask the slot API to cancel the active job.
A cancelled verification exits unsuccessfully and supplies no green digest.
Capacity remains reserved until the end is confirmed.

**Aggregate run** (REQ-VERIFY-014, REQ-VERIFY-015 single-user part): `aggregate` is `run` over the
window from `--base` to `HEAD` between `startAggregate` and `finishAggregate` of the marker store at
the base's `git.markerRef`. It starts only on the owner's assignment of exactly that window:
`--assign-candidate` must be `HEAD` and `--base` the marker's last green commit (or, before the
first run, the assigned start), no other run may be marked running, and the marker is written by
compare-and-set; a refused start exits 1 with `stage` `aggregate` and runs nothing. The marker
moves to `HEAD` only for the run's own checked green record, bound to the window, whose approval
runs every group and whose plan covers the whole tree; anything else frees the marker and keeps
the last green commit. The output adds `aggregate` (window, number of merges, end); exit 0 only
when the marker moved. `aggregate-status` prints the marker's revision, last green commit, the
merges since it up to `HEAD`, whether `collection.recommendAfter` recommends a run (it never
starts one) and the running run. `aggregate-release` is the operator's release of the running
marker of `--run` (exit 1 `not_running` or `marker_moved` otherwise); the last green commit stays.

**CI shard** (REQ-VCS-008): `--ci-shard` is the shard job of a run dispatched through
`@temrax/ci-github-actions`, as its workflow template runs it. It reads the `ci-dispatch` record from
`TEMRAX_CI_REQUEST` with the record reader, the shard index from `TEMRAX_CI_SHARD` (it must name a
shard of the record) and the job's `GITHUB_WORKSPACE`, `GITHUB_SHA`, `GITHUB_REPOSITORY` and
`GITHUB_RUN_ID`, each in a fixed form; the job must run the record's repository at its head, and the
checkout must be exactly that head's tree (`ci_environment`, `ci_request_refused`, `ci_unbound`,
exit 3, nothing written). `--ci-out` is one folder name inside the checkout. It then writes the
shard's `ci-shard-result` with `writeShardResult`, bound to the record's repository, head and
nonce, the run and exactly the steps dealt to the shard, and exits 1. **It executes nothing:** the
record names steps by identity only, and the CI checkout holds no plan approval, base or contract
head, so no step can pass admission there. Every obligation is reported `blocked` with no evidence,
so a collection of the run is never green. Running a shard's steps in CI, and dispatching from this
command, are later work.

## `temrax observe`

```text
temrax observe [--repository <dir>] [--root <dir>] [--config-dir <dir>]
               [--vcs local|github] [--ci github-actions|none] [--git <file>] [--gh <file>]
               [--stream operational|evaluation] [--main <ref>] [--delivery-pattern <pattern>]
               [--claude-projects <dir>] [--codex-home <dir>]... [--codex-sessions <dir>]
               [--project-folder <dir>]... [--router-results <dir>]... [--router-job-records <dir>]...
               [--antigravity-conversation <dir>]... [--verify-evidence <dir>]...
               [--verify-results <dir>]... [--queue-runs <dir>]... [--record-repository <owner/name>]
               [--github-repository <owner/name>] [--github-pull-request <n>]
               [--expect <adapter>]... [--measurement-line <delivery>] [--report-version 2|3|4] [--fetch]
temrax observe session --role <name> [--pull-request <n>] [--repository <dir>]
temrax observe emit --kind <kind> --repository <dir> --root <dir> [options]
temrax observe hook --client claude-code
```

Type `temrax observe` in the project folder after a delivery. It needs no option and ends with one
sentence:

```text
Cost per verified outcome: 0.43 to 0.58 USD over 1 change checked by tests (estimate at API list prices).
```

- **What did not land verified**, such as a change whose delivery was refused or whose proof stayed
  open, stands behind it with an amount of its own: `0.04 USD more went into 3 changes that did not land verified.` The cost summary counts landed changes separately when their proof records an explicit `Criterion none` reason and no other proof requirement is left open. The cost of a verified
  outcome does not hold it. The page of `temrax ui` divides both by the verified outcomes and calls that
  all-in. `(partial)` beside such an amount means that a call in it has no known price or no token counts.
- **A verified outcome** is a landed change on the main line that meets all
  [Verified](https://github.com/temrax/temrax/blob/main/docs/delivery/criteria.md#what-verified-means)
  conditions: active named criteria proven on the delivered commit, no unreadable criterion line,
  every required check and review green (with every counted single-user review having read
  `--request-file`), and both local records (gate decision and `delivery-proof`) written; any
  dropped criterion, changed expected value, or file-line proof appears in the same sentence as
  `Verified`. Landed changes without full proof show as **Checks passed, proof open** and do not
  count as `Verified`; deliveries recorded before the project's first `delivery-proof` record stay
  separate under the earlier rule (while the v4 JSON report's `checked` state and
  `figures.costPerCheckedDelivery` remain current for all deliveries whose required checks passed).
  `temrax deliver` stores the gate decision and proof record on this computer. In a single-user
  project with no verified outcomes, `observe` can explain that the main line names results missing
  from the local records. This can happen after deliveries on another computer. In a project with a merge queue the queue's own gate
  record for the landed commit shows it (`--queue-runs`). A review
  counts only where the project requires one, and the sentence names the level where the records
  show it. After a delivery run `git fetch` first, since `observe` reads the fetched default branch
  of `origin` and uses no network.
- **It also runs by itself.** When `temrax deliver` has decided, it starts the same collection in the
  background and does not wait for it, so the usage is kept before a worktree or a session file is
  deleted. Its result never depends on it. To switch background collection off, set `"schemaVersion"`
  to `10` or newer (if your `temrax.config.json` still uses `7`) and add
  `"observation": { "collectAfterDelivery": false }`. This collection fetches the main line and asks
  GitHub for the times of this one pull request (`--fetch`, `--github-repository`,
  `--github-pull-request`). Without an answer these times stay unknown. The sandbox of Antigravity ends
  every program in the background, so there the procedure `temrax-ship` runs the same collection itself.
- **Whose work it was.** `temrax verify run`, `review run`, `qa` and `deliver` note which client
  session called them and on which commit. A session counts for the changes it ran them for, wherever
  it began, and one with several changes is divided at these calls. Work before a call for a change
  that did not land stays without an outcome, unless its last delivery was refused. So does work before a session's first call that is older
  than the branch, when the session was elsewhere or made other commits by then, and so do the closing
  answers after the merge, because a change ends when it lands. A change that somebody merged on GitHub
  by hand counts, too. Where its branch is not known here, the page of `temrax ui` shows the `git fetch`
  that brings it. Claude Code, Codex and Antigravity name their session to the commands they start.
  `temrax observe session --role architect` says that a session plans or
  steers instead of writing, with `--pull-request <number>` for a change it has no commit of. The
  procedures `temrax-spec`, `temrax-define` and `temrax-ship` do this themselves. A sandbox of the
  client can keep the note from being written. The answer then says `not_marked` and what to do. With
  another client, or when one client started the other, a session counts as before, by the worktree it began in.
- **Work from before Temrax is not read.** A session that ended more than a day before the project got
  Temrax belongs to no change that Temrax delivered. The setup is the commit that brought
  `temrax.config.json` to the main line, or an earlier Temrax command here. A change that landed since and
  began earlier moves this day back to its first commit. A session that went on afterwards is read whole,
  with the helpers it called, and what the journal holds already stays. In a shallow clone, and with a
  configuration outside the repository, the day is not known, so every session is read.
- **Whom a session called.** The answers of its advisor and of its helpers (subagents) count for the
  same change, each with its own role and model.
- **The amount is a comparison.** It values the recorded tokens at the providers' API list prices. With
  a subscription this is not the price paid. A range stands where a token's rate is not certain, such
  as a cache write whose lifetime the client did not record.
- **Unknown stays unknown.** When no amount can be given, the sentence says `unknown` and why, never 0.
  When only the review of a change has a known cost, the sentence says so. A review or a QA run whose
  result is not on this computer counts as usage without a known price.
- **Where the data stands.** The journal and the reports are kept outside the project, below
  `<home>/.temrax/state/observation/<project>/`, one place for all worktrees of the project.

The sentence goes to standard error. Standard output holds one JSON line for programs (below).

`observe` stands alone (REQ-PROD-002): it needs no router, no key, no network and no procedure
package. It reads this host's telemetry of one repository and the repository's own Git records,
appends them to the journal of one stream and writes that stream's report. `--codex-home`,
`--project-folder`, `--router-results`, `--router-job-records`, `--verify-results` and `--expect`
are list options and may be given more than once; every other option once.

**The host names the store and the sources** (REQ-OBS-016), so a call on such a host names no
folder: `TEMRAX_OBS_REPOSITORY` the repository, and the variables of the declared namespace's
prefix (`TEMRAX_OBS_<NAMESPACE>_`, for example `TEMRAX_OBS_OBSERVATION_`) the rest: `ROOT`,
`CLAUDE_PROJECTS`, and the lists `CODEX_HOMES`, `PROJECT_FOLDERS`, `ROUTER_RESULTS`,
`ROUTER_JOB_RECORDS` and `VERIFY_RESULTS` (separated by the platform's path list separator). An
option replaces its variable. These variables lie in the observation prefix, which verification
keeps out of its evidence. Without an option and a variable the repository is the checkout around the
current folder. Its data then stands in the project's own place named above, even when the host sets
`ROOT`, since that store belongs to the repository the host names. The verify results are those in
`<home>/.temrax/state/verify/results` whose candidate this repository knows. The router results and
their job records are those in `<home>/.temrax/state/router/results`, where `temrax review run`,
`temrax qa` and `temrax route` keep a copy of each, so the cost of a review and of a QA plan counts
without an option. All projects of a user share that folder. Only the copies of the same GitHub
repository or of the same clone are read, also when a call names the folder; those of other projects
are neither read nor counted. The stored review, QA and gate records are read under the repository
name of the GitHub address of `origin`; `--record-repository` or `RECORD_REPOSITORY` names another
one. A copy that cannot be written is named in the output as the warning `result_not_kept` and changes
neither the result nor the exit code. Outside a checkout the call is refused before anything is read
or written (`missing_option`). `observe emit` still needs the repository and the root.

1. **Configuration** from `temrax.config.json` at the commit selected by `--main`.
   The default is the remembered default branch from delivery when that ref resolves in Git,
   otherwise `refs/remotes/origin/main` when it resolves, or the branch that
   `refs/remotes/origin/HEAD` names when `refs/remotes/origin/main` is absent (a clone records
   `origin/HEAD`, and `git remote set-head origin --auto` updates it). An explicit `--config-dir`
   supplies settings instead.
   Collection and `observe emit` both use this rule. An unresolved ref or unreadable
   configuration never selects settings from the working tree. Version 2 uses the
   `observation` section (destination,
   namespace, free text, path treatment, predicate). Version 1 has no such section: the documented
   defaults apply (`file`, namespace `observation`, free text off, paths pseudonymized, predicate
   `default`). A refused configuration exits 3 (`config_refused`); a predicate the observer does
   not know exits 3 (`predicate_unknown`).
2. **Deliveries** from Git: merges on `--main` (the default is the one of step 1) whose subject
   names a pull request, and commits that a stored merge decision let onto it (a fast-forward or a
   merge commit of `temrax deliver`, whatever the subject says). A delivery is named by its pull
   request number. With `--delivery-pattern` it is the subject's first word when the pattern matches
   it whole, and a merge without one is counted as unregistered. No package list is read. Worktrees from `git worktree list`; work windows from
   each worktree's `HEAD` reflog. **Decided heads:** the gate decision records of the local store
   (`refs/temrax/decisions`, written at submit and read with the schema's exact reader under their
   digest) bind the head of a merged pull request, and every commit off the main line it holds, to
   that merge's delivery. A window or a review whose commit no merge's tree names (the merge queue
   landed the head on a moved base) or that no branch holds any more (deleted after the merge)
   binds through it; a commit two deliveries' heads hold binds to neither.
3. **Telemetry**, read only below the declared folders, through the versioned adapters of
   `@temrax/telemetry`:
   - Claude Code transcripts below `--claude-projects` (default `<home>/.claude/projects`) in a
     project folder whose name is the encoded folder of a worktree of the repository (case folded
     only on Windows and macOS); the encoding is lossy, so each transcript is read only when the
     first folder it records (`cwd`) is a current worktree, and is placed there;
   - Codex rollouts of every Codex home `--codex-home` (or `CODEX_HOMES`) names, default
     `<home>/.codex`: its `sessions` and its `archived_sessions` (an archived thread leaves
     `sessions`), and of `--codex-sessions` when given; read only those whose first line
     (`session_meta`) records the folder of the project;
   - **the project:** a record is read when the folder it records is a current worktree (placed
     there) or lies below a project folder `--project-folder` (or `PROJECT_FOLDERS`) names, and a
     Claude project folder is searched when its name is a worktree's or begins with a project
     folder's. A record of a removed worktree is stored without a place: no window binds it until a
     decision record or a later window does, and its usage counts as unattributed, never lost. The
     store keeps every record it once read after the client deletes it (REQ-OBS-020);
   - a recorded folder is compared as text only, by the platform's own path rules: absolute,
     normalized, trailing separators removed (on Windows `\` and `/`, elsewhere only `/`, where a
     backslash belongs to a name), case folded only on Windows and macOS; it is never resolved, so
     a recorded network share is never reached, and never written;
   - router results (`result.json`) below each `--router-results` folder: a result is journaled
     with the delivery its reviewed commit binds to by ancestry, or without a delivery when it
     names no commit (another format); a result whose commit binds to no delivery yet is not
     journaled and counted (`router_results_awaiting_binding`), so its journal entry never has to
     change when the delivery merges. The probe gates a result shows are a cost gap
     (`router-probe-gate`), since result version 1 records no probe cost; a result of another
     format is one gap of the result source, and its probe gates are not known.
   - verify results (`verify-result.json`, as `temrax verify run` writes them) below each
     `--verify-results` folder, bound to deliveries like router results by the candidate the
     result names; a file the verify result reader refuses (another format, a partial or foreign
     file) is journaled without a delivery as one gap of the `verify-result` source, never as an
     outcome. The results waiting for their binding are named in the command's output line
     (`verifyResultsAwaitingBinding`).
     Without a project folder only sessions started in a current worktree are read. Once
     `observe` has read a session, the append-only journal keeps it after its worktree is removed
     and after the client deletes its file.
     A link (to a file or a folder), a folder that cannot be listed, and a file outside its root or
     above its bound are refused and counted (`source_refused`), never followed or read. A default folder
     that does not exist is read as nothing; a default folder that is no real folder is refused and
     counted. A folder given by option must exist (`source_missing`) and be a real folder
     (`source_refused`); both refuse the command line before anything is read or written. A real
     folder is a folder that the operating system resolves to itself: whatever its spelling (a
     trailing separator, `.`), no link at its own name or among its parents.
4. **Journal**: every event passes the inbox (privacy filter, validation) and the collector, the
   journal's owner, into the stream's journal (`file` or `git-ref`). An event the journal already
   holds is not appended again, and where the comparison before the inbox shows it, it does not go
   through the inbox either.
5. **Analysis and report** of the stream's journal only: attribution by work windows, valuation
   with the bundled price catalog, the configured predicate, `--expect` as the adapters every
   delivery is expected to have events of. The report is written as two new files,
   `<root>/.temrax/<namespace>/<stream>/reports/<UTC time>.md` and `.json`. A root named with
   `--root` or the namespace's `ROOT` variable must be an existing folder outside every checkout;
   the project's own place is created when it is missing. A root inside a checkout gives
   `root_inside_checkout`: collection refuses, `observe emit` warns and exits zero (also when it
   falls back to the checkout), and the hook silently skips publication.
   For `git-ref`, the journal refs belong to `--repository`. Inbox and reports still
   live under the external root.

`observe` writes nothing outside the namespace: no file of the repository, no branch, no
configuration, no telemetry file. Only in a project that
[shares its results](../../docs/delivery/configuration-contract.md#share-the-results-of-landed-changes)
does `observe --fetch` also write `refs/temrax/shared`, here and on the project's Git server. The answer then
has `shared`: `newest` for the newest change on the main line, `changes` with the state (`verified` or
`open`) of each of the newest 50 changes that has a shared result, `unreadable` when a record could not
be read, and `waiting` with `trouble` when this computer could not share a result of its own. The JSON line on standard output: `command`, `exit`, `stream`, `collect` (the
collector's status), `emitted` (inbox outcomes, and in `known` the events that the journal already held), `appended`, `journalLines`, `deliveries`, `gaps`,
`report` (the full path of the report for a person), `reportJson` (the full openable path of the same report for programs), `staleness` and `stalenessLine`
(this collection's time; the last collection before it, the time of the stream's newest report;
the inbox records still pending after it, counted in the inbox whatever the collector's status, or
`unknown` when the inbox cannot be read; and the time of the oldest source record read but not yet
stored, a result or job record waiting for its delivery; `none` when there is none), and, with
`--measurement-line <delivery>` when enabled (`"observation": { "measurementLine": true }` from
configuration version 7 on; default `false`), `measurementLine`: the delivery's line from the
report (REQ-OBS-019; figures, states and identifiers only, `null` for a delivery the report does
not hold). Without the option or when disabled, the field is omitted. Exit 0 when the collector
collected and the report was written; 1 when the collector did not collect (busy, broken journal),
the report then shows what the journal held; 3 for a refused command line or configuration.

The report's sections, states and gaps are fixed English identifiers; the observer package's
README lists them. A display per locale is a later phase.

The observer uses read-only Git commands without transport, user or system configuration. Only `--fetch`
reaches the server.
It checks the usual installation first, then absolute search path entries outside the checkout.
It skips `node_modules` folders, including those above the checkout. Use `--git` to specify
a trusted executable for the reads that accept it.

## `temrax ui`

```text
temrax ui [--file] [--no-open]
```

Run `temrax ui` in the project folder and leave the local terminal open. While connected, the
tab watches for changes and rechecks inputs every minute, including project settings and Git
references. Open snapshots from `<home>/.temrax/state/ui/`.

Start in **Overview** for the latest result and the next step. **Agents** shows who does
each job. **Smart API Router** shows how Temrax pays for jobs, the limits and which providers
may receive project data. Two more areas show what a delivery took.

- **Cost per verified outcome:** what a verified outcome cost, which model at which effort delivers it
  for less (comparing only deliveries with the same kind of check), which changes landed **Verified**,
  **Checks passed, proof open**, or **Not verified**, who checked each one, and any dropped criteria,
  changed expectations, or file-line proofs in the same sentence as `Verified`.
- **Performance:** how long an outcome takes, which model at which effort is fast and passes review,
  and two setups, two periods or the time before and after a change side by side. The page shows a
  difference and does not prove its cause.

Each outcome is a row that opens in place. It has a line for every role of the project: architect,
implementer, advisor and helper, then the roles that `temrax.config.json` names, each with its key. A role
that you add there appears by itself. A line shows the model, the effort and the cost or the times. "Paid
by" says whether the runs went over the API or a subscription. The amount is the API equivalent in both
cases.

What worked stands first. A role is "not used" when its records were read and hold none for this change.
It is "not recorded" when nothing says whether it worked, and the page says why when you point at it. The
block "Measurement" repeats the reason. "Partial" is no fault: a session that began on another branch than main, or a change that
somebody merged by hand, can leave open which change a part of the work was for, and Temrax says so instead of guessing. A cost that is missing is never a zero, and a cost or a time that
only some runs of a role have says for how many it is known.

"≤" marks an upper bound, and only where nothing in the selection is unknown. Otherwise the page calls the
amount recorded and says for how many outcomes the cost is unknown or partly unknown. An outcome is
fully measured when its implementer, QA engineer and reviewers each have a cost or are known as not used. An
outcome with a review also needs a verdict that was stored before it landed, since an earlier review can
have left no record. A figure of its own covers these outcomes alone. Whether an architect, an advisor or
a helper worked is known only where the sessions of the outcome show it, so these roles do not count
here.

A median or an average needs three known values. Below that the page says "too few". The command is
experimental.

- **First use.** If there are no figures yet, the page says the first collection is running.
  A complete collection can take minutes. While another collection runs, the page keeps the
  earlier figures and their time. A missing cost stays unknown.
- **Live page.** Only `temrax ui` started by a person in a local interactive terminal can start
  a temporary service on `127.0.0.1` at a port chosen by the system. The page can talk only to
  that service. The file shows commands to copy. On the live page you can also save agents, review
  lists, payment choices, limits and data release settings to `temrax.config.json` in this
  checkout. If the file has changed, read it again before saving. The page says "Not in effect
  yet" until the change reaches the default branch. Saving settings uses the same checks as the
  terminal commands and stays offline. To refresh the [model lists](#temrax-agents-models),
  open **Model lists** on **Agents** and choose **Look up again**. In **Smart API Router**
  you can enter, check or remove a key in `~/.temrax/keys.env`. The vendor check is the same
  as for `temrax keys set`. The page remembers **Works** only during this live session.
  When the connection ends, you cannot save, refresh lists or change keys.
  The browser opens a private start file. Its one-time code stays out of program
  arguments and command output. A browser installed as a snap opens a private copy of the start
  file in its own folder. Temrax removes the file and any copy when the browser connects, after
  30 seconds or when the command ends.
- **To stop**, close the tab or press Ctrl+C in the terminal. Closing the tab leaves 15 seconds
  for a reload. After 90 seconds without contact the service stops. When the computer wakes,
  the tab has 90 seconds to reconnect. Ctrl+C closes the listener. Give Temrax a moment to finish
  writing. A second Ctrl+C ends the command immediately. If you close the tab before there is
  a saved page, Temrax finishes the first collection and prints the file path.
- **Reports.** The first successful collection writes its usual report. Automatic updates change the page
  without creating a report for each update. On normal shutdown Temrax saves the last successful
  update, if there was one.
- **File mode.** `temrax ui --file` opens a snapshot. `temrax ui --no-open` writes it and prints
  its path without opening a browser. To use files on future calls, set `TEMRAX_UI=file` in your
  user environment. Neither file mode opens a port. The file contains its styles, fonts and data.
  Its content policy forbids network requests. Run the file command again for a new snapshot.
  If a saved page opens while Temrax collects, reload it when the terminal says the update is
  ready. A failed collection leaves the last complete figures in place and reports the problem
  separately. If another command already saved newer figures, Temrax keeps those.
- **After delivery**, run `git fetch`. The page tells you when it cannot see the change yet,
  even if the merge is still waiting on GitHub.
- **A refused delivery** has a row, too: why it was refused, its pull request and what the work on it cost,
  as part of the all-in cost. The row stays until the change lands. When
  somebody merges it by hand under a title without its number after the main branch had moved, nothing shows that
  landing, and the row stays. What refused it has to be recorded on
  this computer, as a test run or a decision of the gate. After a failed test only the collection that
  `temrax deliver` starts knows the pull request, so with `collectAfterDelivery` off the work stays without an
  outcome.
- **The cost of a review and of a QA plan** counts without an option, from the results that Temrax keeps
  on this computer. `--router-results` names another folder for them.
- **Whose work counts** is decided as for `temrax observe`. What a session does after the landing of an
  outcome does not count for it. Work that cannot be placed stays without an outcome, and the page
  names its amount.
- **If a collection fails**, the last complete figures and their time stay visible with the
  reason. If the live connection ends, the tab tells you to run `temrax ui` again.
- **Where the page is.** The command names the saved file. Agents, CI, SSH, WSL and sessions
  without a terminal or a usable desktop get a file. In a Codespace, container or remote shell,
  use the suggested copy command on your own computer.
  If the service or browser cannot start, or the tab does not connect within 30 seconds, Temrax
  closes any listener and names the file. A successful file result exits with 0 even without a
  browser. You can copy the file to your computer with `scp` from a remote shell or `docker cp`
  from a container.
- **File mode on Windows and WSL.** Windows opens the file with `explorer.exe` from the Windows
  folder. WSL also names the Windows path and passes it from `wslpath -w` to Explorer.
  `opened: true` means the file existed and Explorer exited with code 0 or 1 or was still running
  after three seconds. This does not confirm that the browser displayed the file. WSL and Linux
  skip relative search path entries, the checkout and `node_modules` when looking for desktop
  programs.
- **File mode with a snap browser.** A browser installed as a snap, such as Firefox on Ubuntu,
  may be unable to read hidden folders. When it is your default browser, the command opens a
  private copy in `~/snap/<snap>/common/temrax/`.
- **The file is private.** Each call restores your exclusive access to the folder. Before sharing,
  check the page for pull request numbers, models, amounts and delivery titles. Titles can reveal
  commit subjects or matching plan headings.

The project and record options are those of `observe`. The live tab talks only to its own local
service. Naming a GitHub repository for `observe` does not make `ui` contact GitHub. In a team
project `--vcs github --gh <file>` asks GitHub only for the caller's account. A project that stores
its journal in Git (`git-ref`) gets the collected records there, as with `observe`. A wrong option
and a folder that is no project are refused. Whatever else keeps Temrax from reading the project,
such as a configuration it refuses or a missing Git, gives a page that names the reason.

Standard output holds one JSON line when the result is ready. It gives `command`, `exit`, `page`
(always the file path), `opened` (the live tab connected or the file launch succeeded), `journal`
(`collected`, `stored` for an earlier state, `not_set_up` or `unreadable`) and `code` (the reason
or `null`). A successful result has `exit` 0. The live command stays in the foreground. Ctrl+C
ends that process with status 130. Messages go to standard error.
