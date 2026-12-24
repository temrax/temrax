# Required workflow check on GitHub

This page describes how to set up Temrax's required GitHub Actions check with
`temrax init --team`. Instead of relying only on a developer's machine, GitHub runs the project's
test commands from `main` on a fresh runner for every pull request or merge group. No Temrax
server, GitHub App or external account is needed.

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

## Setup in six steps

Start from a clean, up-to-date `main` branch on github.com.

1. **Generate the files.** Run `temrax init --team` with either a visible GitHub team that has write
   access to the repository or at least two GitHub accounts:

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
     running Temrax version, with one `# Project setup: this block is yours` section.
   - `.github/CODEOWNERS`: entries covering `.github/CODEOWNERS`, `.github/workflows/temrax.yml`,
     `temrax.config.json` and any wrapper paths configured in `temrax.config.json`. Existing lines
     stay intact; if the file's state is unclear, `init` prints the proposed lines without editing
     it.

   `init --team` makes one read-only call to GitHub to read the repository's owner, visibility and
   numeric ID, writes `temrax-check.ruleset.json` and `temrax-main.ruleset.json` outside the
   repository, and changes nothing on GitHub. If GitHub cannot enforce the rule on this repository
   (for example a personal account or a private repository without a paid plan), `init` says so in
   its first sentence and still writes the files so anyone can prepare the pull request.

2. **Fill in the project setup block.** Edit only the section between
   `# Project setup: this block is yours` and `# Temrax: do not change` in
   `.github/workflows/temrax.yml`. Add the exact runtime versions, `services:` containers,
   dependency installation steps and private registry authentication your build needs (typically
   copied from your existing CI). Dependencies may be cached; build outputs and test results must
   never be cached. A `.NET Framework` project needs a Windows runner (`runs-on: windows-latest`),
   where GitHub Actions `services:` containers cannot run.

3. **Open the setup pull request.** Push the branch and open a pull request to `main`. Because
   `main` does not yet set `teamCheck`, this first run executes the pull request's new
   configuration as a setup trial so you see immediately whether the workflow runs cleanly on the
   runner.

4. **Merge the setup pull request** under your repository's existing rules. Nothing is enforced on
   GitHub yet.

5. **Import the two rulesets on GitHub.**
   - **Private repositories only, first:** open **Settings → Actions → General → Access** on the
     repository and choose **Accessible from repositories in the organization**. Without this,
     GitHub refuses the organization ruleset.
   - **Organization ruleset (`temrax-check.ruleset.json`):** open **Organization Settings → Rules →
     Rulesets → New ruleset → Import a ruleset** and upload `temrax-check.ruleset.json`. It targets
     this repository by ID, requires `.github/workflows/temrax.yml` from `refs/heads/main`, and
     leaves the bypass list empty.
   - **Repository ruleset (`temrax-main.ruleset.json`):** open **Repository Settings → Rules →
     Rulesets → New ruleset → Import a ruleset** and upload `temrax-main.ruleset.json`. It requires
     pull requests with code-owner review, blocks force-pushes and branch deletion, and requires
     either the `temrax` GitHub Actions check with an up-to-date branch (`workflow-pr`) or the merge
     queue requiring every entry to pass (`workflow-queue`).
   - Run `temrax doctor` to confirm that GitHub's active rules match the setup. Already-open pull
     requests need a new push or reopen to trigger the required workflow. With `workflow-queue`, a
     green pull-request check only admits the pull request; the test commands run in the merge
     group.

6. **Verify with one failing and one passing pull request.** Open a pull request that intentionally
   breaks a test and confirm that the check fails and GitHub blocks the merge. Fix the test, push
   again, and confirm that the check passes and merges. Only after that remove the duplicated test
   job from your old CI workflow (keep linters and other checks that Temrax does not run).

## Where the workflow file lives

By default `.github/workflows/temrax.yml` lives in the project repository itself. On a private
repository, GitHub requires setting Actions Access to the organization so the organization ruleset
can invoke the workflow; that lets other private repositories in the same organization call
workflows and actions from this repository.

If not every member of the organization should be able to read this repository, place the workflow
file in a small separate repository dedicated to the check instead and point the organization
ruleset at that repository. The trade-off is that the setup steps no longer live alongside the
project code.

## Optional `CODEOWNERS` additions

Temrax's four `CODEOWNERS` entries protect the workflow file, `temrax.config.json`, wrapper
scripts and `CODEOWNERS` itself, while test scripts and build settings referenced by a command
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
(`TOKEN`, `SECRET`, `PASSWORD`, `KEY`, `AUTH`) is refused in `evidence.stack.environment` (see
[project test commands](../design/test-commands.md)). Code in the pull request can read whatever
its setup steps receive, as in any CI; GitHub withholds secrets from pull requests opened by forks
and Dependabot.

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
  the pull request; both must pass. To remove a folder together with its test command, remove the
  command in a first pull request and delete the folder in the next.
- **Changing `.github/workflows/temrax.yml` or the Temrax version:** because GitHub always executes
  the workflow file from `main` on pull requests, changes to the workflow do not run on the pull
  request itself. Before merging, trigger the workflow manually from GitHub's Actions tab
  (**Run workflow** on your branch, `workflow_dispatch`): Temrax runs the full check and marks the
  summary `"Trial run, no verdict."` so you can verify the new workflow or Temrax version before it
  lands. To roll back a broken Temrax version, revert the version line in a pull request.
- **Turning off a merge queue:** switch `teamCheck` from `"workflow-queue"` to `"workflow-pr"` and
  merge that change first; only then disable the merge queue on GitHub and switch the repository
  ruleset to require the named `temrax` check with an up-to-date branch.

## Emergency path and leaving the setup

- **Emergency bypass:** if a broken workflow on `main` prevents any pull request from turning green,
  an administrator temporarily adds a bypass actor to the GitHub ruleset for the single repair or
  revert pull request, merges it, immediately removes the bypass, and runs `temrax doctor`. GitHub
  records the bypass in Rule Insights; Temrax has no separate emergency path.
- **Returning to single-user mode:** delete the two rulesets (`temrax-check` and `temrax-main`) on
  GitHub, reset Actions Access on a private repository back to `none` if desired, remove `teamCheck`
  from `temrax.config.json`, delete `.github/workflows/temrax.yml`, and remove the four Temrax
  entries from `.github/CODEOWNERS`. Single-user setup and local verification history remain intact;
  see [remove Temrax](remove.md) if you want to remove Temrax altogether.
