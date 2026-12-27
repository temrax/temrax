# When setup or delivery stops

For the ten most common first-hour stops and copy-paste fixes, see
[When the first check stops](first-check.md).

When `npx temrax init` or `npx temrax deliver` stops, it writes one JSON line with the reason and,
where possible, the exact next command to run. Nothing is merged until every required check passes.

If you are not sure whether Node.js, Git, GitHub CLI, or the process launcher is ready on this
computer, run the host check first (it changes nothing in your repository):

```sh
npx temrax doctor
```

`"exit": 0` means no counted check was blocked. Optional checks such as `--probe-profiles` appear
as `not_run` until you ask for them. See [What Temrax needs and what it does](needs.md#what-it-needs).

## Understanding a successful delivery (`exit: 0`)

Always check the `outcome` field of a passing delivery:

- **`merged`:** Temrax fast-forwarded `main` to the verified commit.
- **`enqueued`:** Temrax placed the verified commit into your GitHub merge queue. Your own CI tests
  the combined merge group before GitHub merges it; see [Temrax with your merge queue](your-merge-queue.md).
- **`verified`:** The default branch's rules or repository merge settings do not allow Temrax to
  move the branch directly (no merge queue), so Temrax ran the tests and gate without writing to
  GitHub. When a merge command is offered in `next.merge`, it pins the pull request head alone
  (`next.merge` can also be `null`). Check the current default branch and merge method before
  running it: a squash, merge commit, rebase, or newer base can produce a different commit.

If `deliver` ran again without executing tests, check the passing record digest: Temrax can reuse a
matching local run when files, inputs, tools, and policy are unchanged.

## When `npx temrax init` stops or prints a warning

- **`notRun` (tests setup left out):** Setup configured your main tests (including in mixed
  repositories where covered technologies hold at least as many test files as refused technologies
  and markerless Python test folders), or stopped because no runnable test remained, and listed
  skipped or refused suites with their folder, file, and reason (for example Rust doctests, Android
  device tests, Dart/Elixir packages, or an unselected workspace member). Terminal output caps at 20
  entries across `notCovered` and `notRun` (`omitted` gives the rest; run `temrax init --json` for
  both lists in full). Inspect every `notRun` line; if you want those tests verified too, use the
  printed `--test-command` / `--test-reports` flags or add a second command to `temrax.config.json`.
- **`notCovered` (folders with no runnable tests):** Setup found a project folder (such as a helper
  module or benchmark-only package) with no tests it could run.
- **`stack_unsupported` or `stack_unknown`:** Temrax does not have an automatic preset for that
  build layout yet. Delete any partial config if present and run `npx temrax init` with
  `--test-command` and `--test-reports` (when the project lives in a subfolder, printed examples
  include `--test-folder` and use double quotes so they work from the repository root across bash,
  zsh, PowerShell, and `cmd.exe`; if setup printed a bare `temrax ...` command, prefix it with `npx`
  when Temrax is not installed globally; see [Project test commands](../design/test-commands.md)).
- **`ignored` (setup files covered by `.gitignore`):** If a `.gitignore` rule hides
  `temrax.config.json`, a helper file, or another file setup wrote, `temrax init` lists those paths
  under `ignored` and prints the exact `git add --force` command so they enter the setup commit.
- **Self-hiding tool folders (`gitignore`):** Tools such as Husky 9 (`.husky/_/`), pytest
  (`.pytest_cache/`), Hypothesis (`.hypothesis/`), Ruff (`.ruff_cache/`), mypy (`.mypy_cache/`),
  uv (`.venv/`), Gradle Kotlin (`.kotlin/`), Quarkus (`.quarkus/`), Meson build folders, and Claude
  Code (`**/.claude/settings.local.json`, plus `CLAUDE.local.md`, `.claude/agent-memory-local/`,
  `.claude/scheduled_tasks.lock`, `.bundle/`, `vendor/bundle/`, and `*.egg-info/` when present)
  hide themselves from `git status` or belong to one person's computer. `temrax init` adds the
  missing lines to the project's root `.gitignore` and names them under `gitignore` (or under
  `open` if a closer `.gitignore` negates the rule or an unrecognized folder hides itself with its
  own `.gitignore`).
- **Environment setup notes:** When CI workflows, test helper scripts, `CONTRIBUTING.md`, tracked
  `.env*` files, or Windows-incompatible inline POSIX script prefixes set variables outside the
  configured test command, `temrax init` prints one-line notes naming the variables or files to pass
  through `evidence.stack.environment` (without reading `.env*` contents).
- **`init_conflict`:** A file setup manages (`AGENTS.md`, `temrax.config.json`, or a skill file)
  was edited by hand or has uncommitted changes. Restore it from Git (or delete the section between
  `<!-- temrax:start -->` and `<!-- temrax:end -->` in `AGENTS.md`) and run setup again.
- **`branch_unsupported`:** The default branch name contains characters outside the supported
  1–255 ASCII set (`A–Z`, `a–z`, `0–9`, `.`, `_`, `-`, `/`).

## When `npx temrax deliver` stops

- **A test failed or the build did not compile (red run):** Check `failures` or `commands` in the
  JSON output for the failed test names. When a build or compiler error stops before any report is
  written, open the local log file named in `output` (under `<home>/.temrax/state/verify/results/`).
  Fix the failure, commit, push, and run `npx temrax deliver` again. If a test failed on the first
  attempt and passed on the automatic retry, it appears under `retried`.
- **`skippedCommands` (path-scoped test commands):** When test commands declare `paths`, commands
  whose paths were not touched appear under `skippedCommands` in the verification and gate output.
- **`no_results`:** The test command exited `0`, but wrote no readable report or ran zero passing
  tests (for example, all tests were skipped or a module wrote no XML file). Check your test runner
  flags and report paths in `temrax.config.json`.
- **`python_env_tracked`, `python_env_unignored`, `python_env_unsafe_home`, `python_env_invalid`, or
  `python_env_ambiguous`:** An in-project Python virtual environment (such as `.venv/`) failed one
  of its six checks: it contains Git-tracked files, is not ignored by a committed project
  `.gitignore` (an uncommitted `.gitignore` edit does not count until committed), points `pyvenv.cfg`
  `home` inside the checkout, has an invalid `pyvenv.cfg` or
  interpreter, or more than one virtual environment exists in the checkout (activate the right one
  with `VIRTUAL_ENV`). When accepted, `verify run` and `deliver` report the folder in
  `pythonEnvironment`.
- **`dirty_tree` or `tree_changed`:** The checkout has uncommitted changes, or the test run left
  untracked build or cache files behind (such as `.venv/`, `.build/`, `target/`, `build/`,
  `_build/`, or `.kotlin/`). Commit or discard your changes and add generated folders to the
  project's `.gitignore` (your personal global ignore list and `.git/info/exclude` do not count
  because they are not part of the commit; for OS files such as `.DS_Store`, `Thumbs.db`, or
  `desktop.ini`, Temrax prints the exact line to add).
- **`tool_missing` or `tool_not_executable`:** The required tool (`mvn`, `gradle`, `dotnet`, `go`,
  `pnpm`, `gh`, and so on) is missing from `PATH` outside the checkout (on macOS or with version
  managers such as `nvm`, `pyenv`, or Homebrew, if the tool works in your shell, start Temrax with
  the same `PATH`), lives inside the checkout's (or an ancestor's) `node_modules`, npm global
  `lib/node_modules`, or `npx` cache (Temrax skips those folders on `PATH` while accepting
  independent external tool installations such as `pnpm/action-setup`), or a tracked wrapper script lacks its executable bit on Linux/macOS
  (`git update-index --chmod=+x gradlew`). On Windows, tracked `mvnw.cmd` and `gradlew.bat` must
  use lowercase names in Git.
- **`base_changed` or `verify_stale`:** `main` moved in a way that affects tests (or you are
  delivering to a merge queue without the latest `main`). Merge `main` into your pull request
  branch, push, and run delivery again.
- **`no_change`:** The pull request has no file changes compared to `main`.
- **`wrapper_changed`:** A build wrapper (such as `mvnw` or `gradlew`) changed in the same pull
  request as other files. Deliver the build changes and the wrapper upgrade in separate pull
  requests.
- **Protected default branch without a merge queue:** When rules (such as `PULL_REQUEST`) or
  repository merge settings disallow a direct fast-forward, `temrax deliver` no longer stops with
  `queue_required`; it runs verification and the gate, exits `0` with `outcome: "verified"`, and
  prints the head-bound merge command in `next.merge` when an allowed merge method exists. Before
  running tests, delivery also checks whether the local clone matches GitHub (naming
  `git remote set-url`, `GH_TOKEN`/`GITHUB_TOKEN` mismatches, or behind/ahead/diverged
  `pull_refused` states).
- **`update_unconfirmed`:** GitHub did not confirm whether the branch update landed. Check the pull
  request and `main` on GitHub before retrying.
- **Windows `occupied` after an upgrade:** On Windows, if an older version of Temrax reports
  `occupied` during a review, a QA run or `temrax route` after a newer version has run, update every
  installation of Temrax on that computer.
- **GitHub proxy (HTTP 407), organization SAML/SSO (HTTP 403), or rate limits:** Temrax distinguishes
  a corporate proxy failure (pointing to `HTTPS_PROXY` instead of `gh auth login`), an organization
  SSO requirement (`gh repo view <owner>/<repo>`), and GitHub rate limits or failed closed-PR lookups
  (`github_unavailable`, keeping your work and saved verification intact).

## More help

- Ten most common first-hour stops: [When the first check stops](first-check.md)
- Full list of pre-run refusal codes: [Refusals before anything runs](../design/test-commands.md#refusals-before-anything-runs)
- Known platform and language limits: [Open gaps](gaps.md)
- Removing Temrax cleanly from a project: [Remove Temrax from a project](remove.md)

### Image check stops (`#526`)

When [image checks](../image-checks.md) are configured or requested by tests or a QA plan:

- **`image_check_required`:** Inspect the named picture and run `temrax image check --from-tests`
  before retrying `temrax deliver`.
- **`image_batch_missing` / `image_report_invalid`:** Verification produced no batch or an invalid
  request/picture under `TEMRAX_IMAGE_REPORTS` (regular ASCII file names, <= 16 KiB per JSON
  request, <= 256 requests, <= 8 distinct static PNG/JPEG/WebP pictures <= 5 MiB each).
- **`image_demand_missing` / `image_demand_invalid` / `image_demand_unreadable`:** A QA plan's
  `IMAGE` demand did not match the test request, was malformed, or the plan could not be read.
- **`image_limit_exceeded` / `image_too_large` / `image_unreadable` / `image_invalid` /
  `image_answer_invalid`:** Direct or batch image inputs violated size/count/format checks (exit 3)
  or the model returned an invalid answer (exit 2). Pictures taller than 2048 px warn with
  `tall_picture`.
