# Using Temrax on other Git hosts and GitHub Enterprise

Temrax supports single-user delivery on GitLab, Bitbucket, Gitea, and self-hosted HTTPS or SSH
Git servers without GitHub CLI (`gh`) or any platform API call, alongside single-user pull request
delivery on GitHub Enterprise via `--github-host` (built against recorded answers; not yet tested
on a live GitHub Enterprise server).

| Host                                            | Setup (`init`)                         | Verify, `observe`, `ui` | Delivery (`deliver`)                        | Team mode & merge queue     |
| ----------------------------------------------- | -------------------------------------- | ----------------------- | ------------------------------------------- | --------------------------- |
| `github.com`                                    | `npx temrax init`                      | Yes                     | Pull request via `gh`                       | Yes ([team check](team.md)) |
| GitHub Enterprise (recorded answers only)       | `npx temrax init --github-host <host>` | Yes                     | Pull request via `gh` on `<host>`           | No (`github.com` only)      |
| GitLab, Bitbucket, Gitea, self-hosted HTTPS/SSH | `npx temrax init`                      | Yes                     | Conditional fast-forward Git push (no `gh`) | No (`github.com` only)      |
| Local path or `file://` origin                  | `npx temrax init`                      | Yes                     | No (`checkout_refused`: HTTPS or SSH only)  | No                          |

The table describes default delivery. If you [reserve the merge](configuration-contract.md#reserve-the-merge-for-the-owner),
Temrax checks your change and leaves the final step to you on the server.

## GitLab, Bitbucket, Gitea, and self-hosted Git

### Prerequisites

- **Node.js 24.x (`24.12.0` or newer) or 26.x** and **Git 2.38 or newer** (`2.41` or newer on
  Windows).
- A single `origin` remote using `https://` or SSH (`ssh://`, `git@host:group/repo.git`, or
  `git@host:/srv/git/repo.git`) with **no password in the URL**.
- Non-interactive Git authentication already working for `origin` (a Git credential helper for
  HTTPS or an SSH key/agent for SSH) and, for default delivery, permission to fast-forward the default branch.
- **No `gh` installation is needed.** Temrax never contacts GitHub or any other host API on this
  path.

### 1. Set up Temrax on the default branch

Start from a clean, up-to-date default branch (for example `main`) and run:

```sh
npx temrax init
```

Temrax detects your project's test commands, writes `temrax.config.json`, `AGENTS.md`, and the
agent skill files locally, and prints an honest summary note:

> You can use setup, verify run, observe, ui and single-user deliver here. Reviews on the request,
> team mode and a merge queue are not available on this host.

When `origin` is a reachable credential-free HTTPS or SSH address, a local path, or a `file://`
URL, plain `npx temrax init` compares the local default branch (`origin/HEAD`, `HEAD`, or `main`)
against `origin` non-interactively and stops with `base_changed` before writing if they differ. For
credential-bearing URLs, unreachable remotes, or explicit
`npx temrax init --repository "<absolute-path-to-repo>"`, setup stays local and notes that the
branch was not checked against `origin`.

Commit the generated setup files on the default branch and push them:

```sh
git add temrax.config.json AGENTS.md CLAUDE.md .claude .agents .gitignore
git commit -m "Add Temrax setup"
git push origin main
```

Adjust the `git add` list to the exact paths `init` reported under `changed`. If `init` reports any
files under `ignored`, run the printed `git add --force` line so `temrax.config.json` reaches the
default branch.

### 2. Work on a branch and push it first

Create a feature branch, commit your change, and push the branch to `origin`:

```sh
git switch -c feat/my-change
# edit files and tests
git add <files>
git commit -m "Describe the change"
git push -u origin feat/my-change
```

If you want to run verification locally before delivering, pass the checkout's full absolute path
in quotes and the full base commit SHA:

```sh
npx temrax verify run --repository "<absolute-path-to-repo>" --base <full-base-sha>
```

`--repository` requires a fully qualified path (a relative path such as `.` is refused). On bash or
zsh you can pass `"$PWD"` and `$(git rev-parse origin/main)`; in PowerShell, `"$((Get-Location).Path)"`
and `(git rev-parse origin/main)`. When stdin or
stderr is not an interactive terminal, `verify run` and `deliver` write a status line to stderr on
start (`Verifying the change. This can take as long as the tests.` or
`Delivering the change. This can take as long as the tests.`) and repeat every 55 seconds while the
tests run, keeping stdout to one JSON line.

Pushing your branch before `deliver` is required (`branch_unpushed` otherwise). In the default mode Temrax
executes its final push from an isolated disposable bare repository with checkout hooks disabled.
Pushing your branch first ensures your local Git hooks and any remote branch checks have already
run on that exact commit.

### 3. Deliver the verified commit

Run:

```sh
npx temrax deliver
```

Temrax checks that `HEAD` is on a pushed feature branch that fast-forwards the current remote
default branch, runs the test commands configured on the remote default branch against your exact
commit, and refuses to push if any test fails (`red_evidence`, exit `1`)
or if uncommitted files sit in the checkout (`dirty_tree`, exit `1`).

With `operation.merge` set to `"owner"`, Temrax confirms both remote tips and shows the target,
base and checked commit. It leaves the target unchanged. Merge on your server after comparing
those values.

By default, after verification Temrax pushes once from a disposable bare repository outside the checkout
with compare-and-swap (`--force-with-lease`) pinned to the verified base commit and confirms the
remote default branch tip afterwards. On success it exits `0` with `outcome: "merged"`,
`transport: "git-push"`, and a message stating the verified test count, commits, and limit:

> Verified: 1 of 1 criterion, checked by a test. All N tests passed on commit `<head>`. Pushed
> `<head>` to `<target>` on `<host>` from exact base `<base>`. Temrax did not check a merge/pull
> request, approvals, CI checks, or a merge queue. Check that your merge or pull request is closed.

### 4. Inspect local runs and costs

Fetch the updated default branch, then collect and view local results:

```sh
git fetch origin
npx temrax observe
npx temrax ui --no-open
```

Use `npx temrax ui --file` to open the snapshot in your browser. For live updates, run
`npx temrax ui` yourself in a local terminal. `observe` and `ui` distinguish the same repository
path across different hosts, ports, and nested groups (while matching HTTPS and SSH
addresses on the same host and port), omit any username from displayed URLs, and do not generate
GitHub pull-request links for non-GitHub hosts.

On GitLab, Bitbucket and other non-GitHub hosts with `operation.merge` set to `"owner"`,
`observe` and `ui` do not count a later manual merge with Git's default merge message as a delivery.

## GitHub Enterprise

On GitHub Enterprise, Temrax uses `gh` and pull requests on your Enterprise host rather than the
conditional Git push path. Built against recorded answers; not yet tested on a live GitHub
Enterprise server.

### 1. Sign in with `gh` and pin the host once

Plain `npx temrax init` without `--github-host` treats an unpinned non-`github.com` host as a
generic Git host and makes zero GitHub calls. To set up a GitHub Enterprise repository, sign in to
`gh` for that hostname and pass `--github-host <host>` once on the default branch:

```sh
gh auth login --hostname ghe.example.com
npx temrax init --github-host ghe.example.com
```

For offline local setup without contacting the host, pass the checkout's full absolute path in
quotes:

```sh
npx temrax init --repository "<absolute-path-to-repo>" --github-host ghe.example.com
```

Temrax writes `"schemaVersion": 10` (or keeps `11` if already set) and `"githubHost": "ghe.example.com"` into
`temrax.config.json`. Commit and push the setup files on the default branch.

Once the default branch pins `githubHost` (on `origin/HEAD`, `origin/main`, `main`, or a fetched
`origin/<default>` ref), later `init`, `verify run`, `deliver`, `observe`, and `ui` runs keep that
repository on the GitHub Enterprise path — even on a clean feature branch that removes
`temrax.config.json` — and never fall back to the non-GitHub Git push transport.

### 2. Deliver a change through a pull request

Push your feature branch, open a ready (non-draft) pull request targeting the default branch on
your GitHub Enterprise host, and run:

```sh
npx temrax deliver
```

Temrax verifies the merge locally and uses `gh` on the pinned Enterprise host.
If you reserved the merge, follow the pull request link to finish there. Local inspection works the same way (`npx temrax observe`, `npx temrax ui` in a local terminal, or `npx temrax ui --file` for a snapshot).

## What does not work yet

### On GitLab, Bitbucket, Gitea, and self-hosted Git

- **No merge/pull request or CI checks:** `deliver` does not call a host API. It does not check
  whether a merge or pull request is draft, approved, passing host CI, or in a merge train, and it
  does not close the request itself (hosts that auto-close on fast-forward do so on their own).
- **Single-user mode with required verification and gate only:** `temrax init --team`, `teamCheck`,
  team mode, `review.required`, `qa.required`, `approvers`, and merge queues are refused
  (`delivery_mode` or `team_check_host`).
- **Manual merges:** With `operation.merge` set to `"owner"`, a later manual merge with Git's
  default merge message does not appear as a delivery in `observe` or `ui`.
- **Fast-forward only:** If the remote default branch moved, `deliver` refuses with `base_changed`
  or `stale_base` instead of rebasing or retrying. Merge the default branch into your branch, push,
  and run `npx temrax deliver` again.
- **Protected default branches:** If the server rejects direct pushes to the default branch,
  `deliver` refuses with `branch_protected` and leaves the remote unchanged.
- **No passwords in URLs and no local-path delivery:** Origins with an embedded password and
  non-HTTPS/SSH origins (`http://`, `file://`, or local filesystem paths) are refused by `deliver`
  (`checkout_refused`) without printing credentials.

### On GitHub Enterprise

- **Single-user mode only:** `temrax init --team` (`team_check_host`), team mode
  (`enterprise_unsupported`), and merge queues (`enterprise_unsupported`) stay on `github.com`.

## Common stops

| Code                           | Cause                                                             | Next step                                                                                              |
| ------------------------------ | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `branch_unpushed`              | `HEAD` is not yet pushed to `origin`                              | Run the printed `git push -u origin <branch>`, then `npx temrax deliver` again                         |
| `base_changed` or `stale_base` | The remote default branch moved                                   | Run `git fetch origin`, `git merge origin/<target>`, push your branch, then `npx temrax deliver` again |
| `branch_protected`             | The host rejected a direct push to the default branch             | Merge through the host's merge/pull request UI after tests pass                                        |
| `auth_required`                | Non-interactive Git auth failed                                   | Configure your Git credential helper or SSH agent, then retry                                          |
| `update_unconfirmed`           | Push exited `0` but tip confirmation did not match                | Check the remote default branch before retrying                                                        |
| `delivery_mode`                | Base config enables team mode, reviews, QA, approvers, or a queue | Use single-user required verify/gate on other hosts, or use `github.com`                               |
| `checkout_refused`             | Non-HTTPS/SSH origin or password embedded in `origin`             | Switch `origin` to credential-free `https://` or SSH                                                   |
| `github_host_mismatch`         | `origin` does not match the committed `githubHost` pin            | Align `origin` with the pinned host on the default branch                                              |
| `team_check_host`              | `init --team` or `teamCheck` used outside `github.com`            | Remove `teamCheck` or use `github.com`                                                                 |
| `red_evidence` or `dirty_tree` | Failing tests or uncommitted/unignored files (`exit: 1`)          | Fix tests or commit/ignore files, push if needed, and run the same command again                       |

See [When the first check stops](first-check.md), [When setup or delivery stops](when-it-stops.md),
and [Open gaps](gaps.md) for general troubleshooting and full platform limits.
