# When setup or delivery stops

When `npx temrax init` or `npx temrax deliver` stops, it writes one JSON line with the reason and,
where possible, the exact next command to run. Nothing is merged until every required check passes.

If you are not sure whether Node.js, Git, GitHub CLI, or the process launcher is ready on this
computer, run the host check first (it changes nothing in your repository):

```sh
npx temrax doctor
```

`"exit": 0` means no counted check was blocked. Optional checks such as `--probe-profiles` appear
as `not_run` until you ask for them. See [What Temrax needs and what it does](needs.md#what-it-needs)
and [OS install commands](../../packages/cli/README.md#what-the-computer-needs) for minimum versions.

## Understanding a successful delivery (`exit: 0`)

Not every passing delivery merges immediately on GitHub. Always check the `outcome` field:

- **`merged`:** Temrax fast-forwarded your default branch to the verified commit.
- **`enqueued`:** Temrax placed the verified commit into your GitHub merge queue. Your own CI tests
  the combined merge group before GitHub merges it; see [Temrax with your merge queue](your-merge-queue.md).
- **`verified`:** Your default branch is protected without a merge queue, so Temrax ran the tests
  and gate without writing to GitHub. When a merge command is offered in `next.merge`, it pins the
  pull request head alone (`next.merge` can also be `null`). Check the current default branch and
  merge method before running it: a squash, merge commit, rebase, or newer base can produce a
  different commit.

If `deliver` ran again without executing tests, check the passing record digest: Temrax can reuse a
matching local run when files, inputs, tools, and policy are unchanged. If scoped `paths` are
configured on test commands, `skippedCommands` lists commands whose paths were not touched.

## When `npx temrax init` stops or prints a warning

- **`notRun` (tests setup left out):** Setup configured your main tests, or stopped because no
  runnable test remained, and listed skipped suites with their folder, file, and reason (for
  example Rust doctests, Android device tests, Dart/Elixir packages, or an unselected workspace
  member). Inspect every `notRun` line; if you want those tests verified too, use the printed
  `--test-command` / `--test-reports` flags or add a second command to `temrax.config.json`.
- **`notCovered` (folders with no runnable tests):** Setup found a project folder (such as a helper
  module or benchmark-only package) with no tests it could run.
- **`stack_unsupported` or `stack_unknown`:** Temrax does not have an automatic preset for that
  build layout yet. Delete any partial config if present and run `npx temrax init` with
  `--test-command` and `--test-reports` (if setup printed a bare `temrax ...` command, prefix it
  with `npx` when Temrax is not installed globally; see
  [Project test commands](../design/test-commands.md)).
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
- **`no_results`:** The test command exited `0`, but wrote no readable report or ran zero passing
  tests (for example, all tests were skipped or a module wrote no XML file). Check your test runner
  flags and report paths in `temrax.config.json`.
- **`dirty_tree` or `tree_changed`:** The checkout has uncommitted changes, or the test run left
  untracked build or cache files behind (such as `.venv/`, `.build/`, `target/`, `build/`,
  `_build/`, or `.kotlin/`). Commit or discard your changes and add generated folders to
  `.gitignore`.
- **`tool_missing` or `tool_not_executable`:** The required tool (`mvn`, `gradle`, `dotnet`, `go`,
  `pnpm`, `gh`, and so on) is missing from `PATH` outside the checkout, lives inside `node_modules`
  (Temrax skips `PATH` entries inside `node_modules`), or a tracked wrapper script lacks its
  executable bit on Linux/macOS (`git update-index --chmod=+x gradlew`). On Windows, tracked
  `mvnw.cmd` and `gradlew.bat` must use lowercase names in Git.
- **`base_changed` or `verify_stale`:** Your default branch moved in a way that affects tests (or
  you are delivering to a merge queue without the latest default branch). Merge the default branch
  into your pull request branch, push, and run delivery again.
- **`no_change`:** The pull request has no file changes compared to the default branch.
- **`wrapper_changed`:** A build wrapper (such as `mvnw` or `gradlew`) changed in the same pull
  request as other files. Deliver the build changes and the wrapper upgrade in separate pull
  requests.
- **`update_unconfirmed`:** GitHub did not confirm whether the branch update landed. Check the pull
  request and default branch on GitHub before retrying.

## More help

- Full list of pre-run refusal codes: [Refusals before anything runs](../design/test-commands.md#refusals-before-anything-runs)
- Known platform and language limits: [Open gaps](gaps.md)
- Removing Temrax cleanly from a project: [Remove Temrax from a project](remove.md)
