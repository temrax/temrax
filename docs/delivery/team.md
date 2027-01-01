# Required workflow check on GitHub

This page describes how to set up Temrax's required GitHub Actions check with
`temrax init --team`. Instead of relying only on a developer's machine, GitHub runs the project's
test commands from `main` on a fresh runner for every pull request or merge group. No Temrax
server, GitHub App or external account is needed.

The single steps of this setup are tested. The whole path with real GitHub protection rules has not
been played through yet.

## What holds once the rules are in place

Once the rules are in place, `main` only receives a state on which the project's test commands ran
on GitHub's runner and passed, whoever or whichever agent delivered it.

Each word in that sentence has a fixed meaning:

- **The project's test commands** are the commands declared in `temrax.config.json` on `main`.
  Temrax does not know which tests a project ought to have.
- **State** is the file tree that lands on `main`, not a specific commit hash or the state of
  external services at that time.
- **Passed** means the command exited `0`, every required test report was present and readable, no
  test case failed, and at least one test case passed. An empty run or a run with only skipped tests
  cannot pass.
- **Whoever** covers every person and agent delivering a change — including contributors who do not
  have Temrax installed — except an administrator who changes or bypasses the GitHub rules.
- **Once the rules are in place** means after the setup pull request has merged and both GitHub
  rulesets are active (the organization workflow ruleset and the repository ruleset on `main`).

What this setup does **not** promise:

- **Test quality.** Deleting or weakening tests still passes as long as at least one test passes.
- **Protection against code that deliberately games the test run.** The pull request's code runs in
  the same runner job as the check, as in any CI workflow. This setup guards against an agent or
  developer skipping checks or taking shortcuts, not against a malicious collaborator.
- **Required code review, QA plans or human sign-off from Temrax.** GitHub handles human approvals
  and code-owner reviews; cross-model review remains optional on the developer's machine.
- **Enforcement against an administrator.** Someone who can edit GitHub rulesets can turn the rule
  off or grant an exception; `temrax doctor` reports any missing rule or bypass, nothing more.

## Before you start

- A GitHub organization on **GitHub Team** or **GitHub Enterprise Cloud (on `github.com`)** (a
  personal account, an organization on the Free plan, and non-`github.com` Enterprise hosts cannot
  enforce this check).
- For step 5, a person who can change organization rulesets (an organization owner), for about a
  quarter of an hour; every other step can be done by anyone with write access to the repository.
- **Temrax 1.1.0 or later** and the **GitHub CLI (`gh`)** signed in on the computer that runs
  `temrax init --team`.

## Setup in six steps

Start from a clean, up-to-date `main` branch on github.com and create a new branch for the setup
pull request (for example `git switch -c temrax-team-setup`).

1. **Generate the files on the new branch.** Run `temrax init --team` with either a visible GitHub
   team that has write access to the repository or at least two GitHub accounts:

   ```sh
   temrax init --team --owner @your-org/maintainers
   ```

   Add `--queue` if the repository uses a GitHub merge queue (available for public organization
   repositories and private repositories on GitHub Enterprise Cloud). A single account is refused
   because GitHub does not let anyone approve their own pull request, so one owner could never
   update the protected files again.

   If the project has not run `temrax init` before, `temrax init --team` runs that setup first and
   then writes at most three additional things inside the repository:
   - `temrax.config.json`: adds `"teamCheck": "workflow-pr"` (or `"workflow-queue"` with `--queue`)
     on `schemaVersion: 10`, keeping `"operation": { "mode": "single-user" }`.
   - `.github/workflows/temrax.yml`: the fixed workflow template pinned to commit SHAs and the
     running Temrax version, with one `# Project setup: this block is yours` section (supporting
     YAML block scalars, per-project `dotnet restore` notes for partial `.sln`/`.slnx` solutions,
     and `pytest` in the Python setup block).
   - `.github/CODEOWNERS`: entries covering `.github/CODEOWNERS`, `.github/workflows/temrax.yml`,
     `temrax.config.json` and any wrapper paths configured in `temrax.config.json`. Existing literal,
     root-anchored, owned lines stay intact; a `CODEOWNERS` file with any pattern, unanchored,
     ownerless, or overlapping rule stays untouched and `init` prints the proposed lines.

   `init --team` makes read-only calls to GitHub to read the repository's owner, visibility, numeric
   ID and organization plan, writes `temrax-check.ruleset.json` and `temrax-main.ruleset.json`
   outside the repository (under `~/.temrax/state/team-rulesets/<slug>/`, printing both paths), and
   changes nothing on GitHub. The organization owner in step 5 needs those two files. If GitHub
   cannot enforce the rule on this repository (for example a personal account or an organization on
   the Free plan), `init` says so in its first sentence and still writes the files so anyone can
   prepare the pull request.

2. **Fill in the project setup block.** Edit only the section between
   `# Project setup: this block is yours` and `# Temrax: do not change` in
   `.github/workflows/temrax.yml`. Add the exact runtime versions, `services:` containers,
   dependency installation steps and private registry authentication your build needs (typically
   copied from your existing CI). Dependencies may be cached; build outputs and test results must
   never be cached. A `.NET Framework` project needs a Windows runner (`runs-on: windows-latest`),
   where GitHub Actions `services:` containers cannot run.

   The Temrax steps install Node 24 first. A project that needs another Node version sets it up in
   its own block and keeps in mind that `temrax team check` then runs on that Node too (Node 24.12
   is the lowest version Temrax supports). A red run can take twice as long as a green one, because
   a failing command runs once more to tell a flaky test from a real failure; leave room in
   `timeout-minutes`.

3. **Open the setup pull request.** Push the branch you created in step 1 and open a pull request to
   `main`. Because `main` does not yet set `teamCheck`, this first run executes the pull request's
   new configuration as a setup trial so you see immediately whether the workflow runs cleanly on
   the runner.

4. **Merge the setup pull request** under your repository's existing rules. Between step 4 and
   step 5 every pull request shows this check red (`source_not_main`), because `main` has the switch
   and no rule starts the file from `main` yet; nothing requires the check in that time. Do step 5
   right after step 4 and tell the team.

5. **Import the two rulesets on GitHub** (performed by an organization owner using the two ruleset
   files printed in step 1).
   - **Private repositories only, first:** open **Settings → Actions → General → Access** on the
     repository and choose **Accessible from repositories in the organization**. Without this,
     GitHub refuses the organization ruleset.
   - **Organization ruleset (`temrax-check.ruleset.json`):** open **Organization Settings → Rules →
     Rulesets → New ruleset → Import a ruleset** and upload `temrax-check.ruleset.json`. It targets
     this repository by ID, requires `.github/workflows/temrax.yml` from `refs/heads/main`, and
     leaves the bypass list empty.
   - **Repository ruleset (`temrax-main.ruleset.json`):** open **Repository Settings → Rules →
     Rulesets → New ruleset → Import a ruleset** and upload `temrax-main.ruleset.json`. It requires
     pull requests with code-owner review on the protected files (`CODEOWNERS`, workflow, config,
     and any wrapper paths; `required_approving_review_count: 0`,
     `dismiss_stale_reviews_on_push: true`), blocks force-pushes and branch deletion, and requires
     either the `temrax` GitHub Actions check with an up-to-date branch (`workflow-pr`) or the merge
     queue requiring every entry to pass (`workflow-queue`). A team that wants a person's approval
     on every pull request can raise the required approving review count in GitHub itself;
     `temrax doctor` accepts that.
   - Confirm that GitHub's active rules match the setup by running the command printed by
     `init --team`:

     ```sh
     temrax doctor --verify-repository <project folder> --vcs github --gh <file> --repository-name <owner/name>
     ```

     When everything holds, `doctor` answers
     `"Every pull request is tested on the state that lands, and GitHub requires an up-to-date branch."`
     (`workflow-pr`) or `"Every group of the merge queue is tested before it lands."`
     (`workflow-queue`). `doctor` reads GitHub rulesets and does not read classic branch protection
     rules. Already-open pull requests need a new push or reopen to trigger the required workflow.
     With `workflow-queue`, a green pull-request check only admits the pull request; the test
     commands run in the merge group.

6. **Verify with one failing and one passing pull request.** Open a pull request that intentionally
   breaks a test and confirm that the check fails and GitHub blocks the merge. Fix the test, push
   again, and confirm that the check passes and merges without another person's approval (unless it
   touches one of the code-owned protected files). Only after that remove the duplicated test job
   from your old CI workflow (keep linters and other checks that Temrax does not run).

## Where the workflow file lives

`.github/workflows/temrax.yml` lives in the project repository itself. On a private repository,
GitHub requires setting **Settings → Actions → General → Access** to **Accessible from repositories
in the organization** so the organization ruleset can invoke the workflow; that lets a workflow in
any other repository of the organization fetch this repository's files.

A team for which that is not acceptable must wait for the form with a separate repository, which
Temrax does not have yet (placing the workflow file in another repository causes the check to refuse
with `source_not_main` and `temrax doctor` to report `other_repository`).

## Optional `CODEOWNERS` additions

Temrax's `CODEOWNERS` entries protect the workflow file, `temrax.config.json`, `CODEOWNERS` itself,
and any configured wrapper scripts, while test scripts and build settings referenced by a command
still come from the pull request (and are listed as a notice in the workflow summary without
failing the run). As optional advice — not a requirement — you can also add `package.json` and tool
settings files (such as `.mvn/maven.config`, `.mvn/jvm.config`, `gradle.properties`,
`Directory.Build.props`, `nuget.config` and `.npmrc`) to `CODEOWNERS` if you want code-owner review
whenever scripts or build flags behind a test command change.

## Credentials and permissions

The workflow requests only `permissions: contents: read`. `GITHUB_TOKEN` is passed only to
`temrax team checkout` to fetch the commit under test and never reaches any project test command.

If your build needs credentials for a private package registry, pass them only to your steps inside
the `# Project setup: this block is yours` block (for example `npm ci`, `dotnet restore`, or a
pre-fetch step writing Maven/Gradle configuration outside the checkout and exposing
`MAVEN_USER_HOME` or `GRADLE_USER_HOME`). Any environment variable name that looks like a secret
(such as `TOKEN`, `SECRET`, `PASSWORD`, `KEY`, `AUTH`, `CREDENTIAL`, `COOKIE` or `TEMRAX_*`; see
[project test commands](../design/test-commands.md)) is refused in `evidence.stack.environment`.
Code in the pull request can read whatever its setup steps receive, as in any CI; GitHub withholds
secrets from pull requests opened by forks and Dependabot.

## Runner usage and cost on private repositories

GitHub-hosted runners are free on public repositories. On private repositories, the GitHub Team
plan includes 18 USD of runner usage per month (about 3,000 Linux minutes in GitHub's example).

Without a merge queue, GitHub requires every branch to be up to date with `main` before merging, so
concurrent pull requests incur extra runs when they update. For a 10-minute test suite (about 22
working days per month):

| Deliveries per day | Sequential (no overlap) | All open together, each updates once before merge | Every open PR updates after every merge |
| -----------------: | ----------------------: | ------------------------------------------------: | --------------------------------------: |
|                  5 |        ~1,100 min/month |                                  ~1,980 min/month |                        ~3,300 min/month |
|                 20 |        ~4,400 min/month |                                  ~8,580 min/month |                       ~46,200 min/month |

Once branch updates become frequent, a merge queue avoids repeated pull-request test runs by
running only admission on pull requests and full tests per merge group. On GitHub, merge queues for
private repositories require Enterprise Cloud.

## Changing configuration, workflow or Temrax version

- **Changing `temrax.config.json`:** open a pull request with code-owner review. Temrax validates
  the new configuration and runs both the existing commands from `main` and the new commands from
  the pull request; both must pass (only wrapper lists already on `main` authorize a standalone
  wrapper edit; `wrapper_changed` stops a proposed wrapper list from self-authorizing changes). To
  remove a folder together with its test command, remove the command in a first pull request and
  delete the folder in the next.
- **Changing `.github/workflows/temrax.yml` or the Temrax version:** because GitHub always executes
  the workflow file from `main` on pull requests, changes to the workflow do not run on the pull
  request itself. Before merging, trigger the workflow manually from GitHub's Actions tab
  (**Run workflow** on your branch, `workflow_dispatch`): Temrax runs the full check and marks the
  summary `"Run by hand: this run does not count for any merge."` so you can verify the new
  workflow or Temrax version before it lands. If fetched `main` already updated
  `.github/workflows/temrax.yml` ahead of a stale pull request or stacked merge group (even if
  later reverted), the check refuses with `workflow_changed_ahead`. To roll back a broken Temrax
  version, revert the version line in a pull request.
- **Step diagnostics and operational bounds in `temrax team check`:** in addition to project test
  commands, built-in `node` and `python` adapters report failing test names and case counts under
  `steps` in JSON and in the step summary (never exposing local private report paths). Commands run
  with base-only environment variables, path-omitted commands appear under `skippedCommands`, log
  groups cap at 1 MiB, and checkout checks that the event commit is a two-parent merge commit
  `(base, head)` whose stacked earlier merge groups above `main`, if any, are single-parent
  commits. Timed-out commands — whether silent or noisy — stay recorded with `remaining` counts for
  skipped follow-up commands, pre-launch command refusals are reported as `no_results`, and
  single-user changes in a repository without `teamCheck` on `main` return `not_set_up`.
- **Checking live rulesets with `temrax doctor` (`T1.3 A`):** run
  `temrax doctor --verify-repository <dir> --vcs github --gh <file> --repository-name <owner/name>`
  to check `team.check` against `main` (reporting `enforced_pr`, `enforced_queue`, `prepared`,
  `incomplete`, `mismatch`, `exception` including `merge_queue` ruleset exceptions, or
  `unreadable`, and naming missing `temrax` up-to-date branch checks clearly). With `teamCheck`,
  open a pull request on GitHub. `temrax deliver` does not automate this workflow.
- **Turning off a merge queue:** switch `teamCheck` from `"workflow-queue"` to `"workflow-pr"` and
  merge that change first; only then disable the merge queue on GitHub and switch the repository
  ruleset to require the named `temrax` check with an up-to-date branch.

## Emergency path and leaving the setup

- **Emergency bypass:** if a broken workflow on `main` prevents any pull request from turning green,
  an administrator temporarily adds a bypass actor to the GitHub ruleset for the single repair or
  revert pull request, merges it, immediately removes the bypass, and runs `temrax doctor`. GitHub
  records the bypass in Rule Insights; Temrax has no separate emergency path.
- **Returning to single-user mode:** delete the two rulesets (`temrax-check` and `temrax-main`) on
  GitHub, reset Actions Access on a private repository back to `none` if desired, remove
  `teamCheck` from `temrax.config.json`, delete `.github/workflows/temrax.yml`, and remove the
  Temrax entries from `.github/CODEOWNERS`. Single-user setup and local verification history remain
  intact; see [remove Temrax](remove.md) if you want to remove Temrax altogether.
