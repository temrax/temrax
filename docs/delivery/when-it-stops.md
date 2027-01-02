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

`"exit": 0` means no counted check was blocked. A bare `npx temrax doctor` lists no `not_run`
checks when prerequisites pass; profile checks appear as `not_run` only when you pass client model
and effort options without `--probe-profiles`. On Windows, if Temrax's default storage lies on a
mapped network drive or UNC share, `temrax doctor` stops and says the folder is on a network drive
and must be on a local disk. See
[What Temrax needs and what it does](needs.md#what-it-needs).

## Understanding a successful delivery (`exit: 0`)

Always check the `outcome` field of a passing delivery:

- **`merged`:** Temrax fast-forwarded the remote branch to the tested commit. For a GitHub
  delivery, Temrax may first merge `main` into your local feature branch, verify the result
  and push that branch. When available, `next.updateMain` and `next.removeWorktree` give
  commands to update the branch and remove the worktree. Read the first sentence for **Verified**
  or **Checks passed, proof open** and any [limits on the proof](criteria.md).
- **`enqueued`:** Temrax placed the commit into your GitHub merge queue. Your own CI tests
  the combined merge group before GitHub merges it; see [Temrax with your merge queue](your-merge-queue.md).
- **`verified` (hand-over — nothing merged yet):** Local checks passed. If the project
  [reserves the merge for you](configuration-contract.md#reserve-the-merge-for-the-owner),
  decide on the server. Temrax offers no merge command and leaves the queue untouched.
  A handover also occurs when branch rules or repository settings prevent a direct merge
  and there is no queue. This frozen JSON outcome is not a landed **Verified**
  delivery. When a merge command is offered in `next.merge`, it pins the pull request head alone
  (`next.merge` can also be `null`). Check the current default branch and merge method before
  running it: a squash, merge commit, rebase, or newer base can produce a different commit.

If `deliver` ran again without executing tests, check the passing record digest: Temrax can reuse a
matching local run when files, inputs, tools, and policy are unchanged.

## When `npx temrax init` stops or prints a warning

- **`notRun` (tests setup left out):** Lists suites setup did not run, with folder, file, and
  reason (for example browser suites like Playwright beside unit tests, Rust doctests, Android
  device tests, Dart/Elixir packages, or unselected workspace members) along with the finished
  entry or flags to include them. Terminal output shows up to 20 entries across `notCovered` and `notRun`;
  run `temrax init --json` for the full lists.
- **`notCovered` (folders with no runnable tests):** Folders such as helper modules or
  benchmark-only packages where setup found no runnable test.
- **`notes` (setup advice in both JSON and terminal):**
  - **Ignored setup files (`ignored`):** When `.gitignore` hides files setup created, `notes` prints
    the exact `git add --force ...` command so they enter the setup commit; pre-existing ignored
    files are named separately to inspect first because they can hold personal settings.
  - **Environment notes** name variables found in CI workflows, test scripts and `CONTRIBUTING.md`.
    Setup checks the names of tracked `.env*` files without reading their contents. List needed
    non-secret variables in `evidence.stack.environment`. When defining a project command at setup,
    use `--test-environment <NAME>` with `--test-command` and `--test-reports`. Temrax passes `TZ`
    from your shell on Windows and POSIX systems. On POSIX systems it also passes `LANG`.
- **Self-hiding tool folders (`gitignore`):** Setup adds missing ignore rules for common tool
  caches and local client settings (such as `.venv/`, `.pytest_cache/`, `.kotlin/`, and
  `**/.claude/settings.local.json`) to the root `.gitignore` and lists them under `gitignore` (or
  `open` if a closer `.gitignore` negates the rule).
- **`stack_unsupported` or `stack_unknown`:** Match the refusal wording in
  [Find the words in the setup message](#find-the-words-in-the-setup-message). Prefix printed
  `temrax` examples with `npx` when you use `npx`. Setup keeps existing test commands.
- **`init_conflict`:** A managed file (`AGENTS.md`, `temrax.config.json`, or a skill file) has
  manual or uncommitted edits. Restore it from Git (or remove the `<!-- temrax:start -->` to
  `<!-- temrax:end -->` block in `AGENTS.md` and commit the change) and run setup again.
- **`configuration_refused` (held `temrax.config.json`):** If another program holds
  `temrax.config.json` open exclusively during `temrax init` or `temrax verify check`, Temrax
  stops and tells you to close that program or retry the same command later.
- **Unowned or network-drive repository (`safe.directory`):** Temrax runs Git without personal or
  system `safe.directory` exceptions. When isolated Git refuses ownership of a checkout (including
  a network drive or another OS account, even with a non-GitHub remote), `temrax init` and
  `temrax verify check` stop with the network-drive or ownership advice instead of continuing
  without committed files.

### Find the words in the setup message

Pair each `--test-command` with its own `--test-reports`, and add `--test-folder` for a command
below the repository root ([Project test commands](../design/test-commands.md#setup)).

If a build or any other step stands beside `node --test`, change the setup on the default branch,
because it decides how a change is tested. Name one script of your own in `evidence.stack` of
`temrax.config.json`, with the [`command` adapter](../design/test-commands.md#configuration) and
`schemaVersion` 10 or later. Join with `&&` in this script all that has to stay checked: the build,
the type check (`tsc --noEmit -p`) for every `tsconfig.json` of your branch and of the default
branch, every other check, and all tests with a JUnit XML report. Temrax no longer runs its own type
check beside this script.

| Words in the message                                                                  | Next step                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test` is a launcher of your own / is not a recognized test runner                    | Follow `package.json` to the underlying runner and keep your project's test paths and preparation steps. Plain-text or TAP runners (such as AVA or tap) need a JUnit XML reporter, adapter, or wrapper writing into `{reports}`. |
| includes build or check step / runs a test runner followed by                         | Keep the build, checks, and test paths in order in one project script that stops on failure, or give each independent test suite its own `--test-command` and `--test-reports`.                                                  |
| Found Deno configuration                                                              | Pass `deno test` with JUnit XML, or if `deno.json` is only for publishing, pass your actual test command and report path instead (including Deno tests if you run them).                                                         |
| Temrax recognizes no project here / matches a Python test filename                    | Confirm the checkout and committed files. Put Python test settings in `pytest.ini` or `pyproject.toml`, or pass a custom runner with `--test-command` and `--test-reports`.                                                      |
| Temrax found no code here yet / Temrax still finds no code here                       | Setup did not stop. Plan first, then add one running test: [When there is no code yet](plan-a-larger-request.md#when-there-is-no-code-yet).                                                                                      |
| Cannot determine how to test                                                          | Check the [.NET discovery limits](../technologies/dotnet.md#discovery-limits), pick the CI target framework and runner, and pass `--test-format trx` with a TRX report path.                                                     |
| Python tests keep suites apart                                                        | Copy the suite paths and exclusions from CI or `tox.ini`, keeping separate environments in separate commands ([Python discovery limits](../technologies/python.md#discovery-limits)).                                            |
| Minitest tests / Cucumber features                                                    | Check [Ruby discovery limits](../technologies/ruby.md#discovery-limits); give each suite its own command and JUnit reporter (for Minitest 5, `minitest-junit`).                                                                  |
| Temrax has no preset for / does not match the detected test runner                    | Run the suite once to verify its JUnit XML (or other supported [report format](../design/test-commands.md#reports)), test paths, and test count, then pass that command and report path to setup.                                |
| This Android project defines / This Android project applies an external Gradle script | Choose the matching unit test task and XML output folder from [Java and Kotlin setup](../technologies/java.md#setup).                                                                                                            |

If you see **“CMakePresets.json has more than one test preset”**, pick the printed command for the
preset your CI runs.

## When `npx temrax deliver` stops

- **`red_evidence` (failed test):** Check `failures` or `commands[].failed`. For messages, read
  `failures[].reasons` or `commands[].reasons`, and the whole report in `failures[].details` or
  `commands[].reports`, when available. When a CTest failure gives only a generic status, Temrax
  can use the test's captured output to show a diagnostic or the end of the output. When a failing
  Mocha `xunit` run writes `skipped="-1"` for a failed hook, Temrax still refuses that report as
  evidence (and `temrax verify check` keeps its `not_run` status and counts), while showing the
  failed hook message locally in `reasons`. When a failing `node --test` JUnit report marks a case
  with `cancelledByParent`, Temrax keeps the report message and adds a hint that a `before` hook or
  an enclosing suite may have failed and to run the test file directly. When a failure message
  identifies one missing ignored entry file of a workspace package in this folder, the hint can
  name the package and entry file so you can run the project's build first and run Temrax again.
  When a failure message identifies one missing ignored file that exists in the main checkout, the
  hint can tell you to run the project's own setup in this worktree rather than copying or
  committing that file.
  Temrax retries once and lists passes under `retried`. Fix the failure, commit, push and rerun
  `npx temrax deliver`. If a test already fails on the default branch, split
  `evidence.stack.commands` there by area using `paths`. Changes outside all paths run every
  command. Or skip the broken test there. A skipped test cannot prove a criterion.
- **`red_evidence` (build stopped):** Read the hint or the log named in `output` under
  `<home>/.temrax/state/verify/results/`.
- **Missing program or variable in a test or build:** Tests inherit a fixed set of shell
  variables including `PATH` (and `APPDATA` on Windows). For project commands, list non-secret
  names under `evidence.stack.environment` or name the program in `evidence.stack.commands[].tool`
  in `temrax.config.json` on the default branch.
- **`interrupted` (“The command did not finish.”):** Check `output` if saved and run the command in
  the same checkout to see why it exited or timed out. When a local record is available for this
  commit, `temrax deliver` reports how the earlier checks ended and names the first failed test if
  known. This message does not change the verdict.
- **`no_results`** means Temrax could not use a test result. Check whether the command started
  and finished. Read `problems` and `output` when available. If the command exited with `0`,
  check for skipped tests, a missing restore step or a report path in `temrax.config.json`
  that does not match the files the tool wrote.
- **`python_env_*` (`tracked`, `unignored`, `unsafe_home`, `invalid`, `ambiguous`):** An in-project
  `.venv/` must hold no Git-tracked files, be ignored by a **committed** `.gitignore`, point
  `pyvenv.cfg` `home` and interpreter links outside the checkout, and be unambiguous (activate one
  via `VIRTUAL_ENV`). Accepted environments appear in `pythonEnvironment`.
- **Python editable installation from another checkout:** An editable installation can point to
  another copy of your project or to a folder that no longer exists. When the sources differ or the
  old folder is missing, Temrax can append the matching source directory in this checkout to
  `PYTHONPATH`. It keeps existing entries first and never adds the project root. It uses a plain
  path in a `.pth` file or, without a matching path, adds `src` only if that installation's
  `top_level.txt` names a package or module under `src` in either copy. Without a match the tests
  still run. See [Python](../technologies/python.md) for layouts and launch options that can still
  load another copy.
- **`workspace_outside_checkout`:** Before running or reusing tests, Temrax checks where
  installed Node workspace packages and local `file:` or `link:` dependencies resolve in
  `node_modules`. That search can reach a parent checkout from a nested worktree. Give each
  worktree its own installation (a shared download cache is fine) and follow the suggested install
  command, such as `yarn install --check-files` for Yarn 1. If a local workspace package has no
  `index.js`, `index.json` or `index.node` (and no `"main"` or `"exports"` entry), build the local
  package or set `"main"` in its `package.json`.

  For Composer projects that autoload their own classes, keep the configured `vendor` folder
  (containing `autoload.php`) and any tracked path package inside this checkout and run
  `composer install`. For Go, if a local path in `go.work` or `go.mod` points outside the checkout
  and Go selects an outside copy of a tracked module, fix the indicated line and run
  `temrax verify check`.

- **`dirty_tree` or `tree_changed`:** When another program holds a file briefly during checkout
  reads on Windows, Temrax retries the read before stopping. Commit or discard uncommitted edits,
  and add generated build or cache folders (`.venv/`, `.build/`, `target/`, `build/`, `_build/`,
  `.kotlin/`) to the committed `.gitignore` (personal ignores and `.git/info/exclude` do not
  count).
- **`tool_missing` or `tool_not_executable`:** Start Temrax with the same `PATH` as your shell,
  keeping required tools outside `node_modules` / `npx` caches. On Linux/macOS, mark tracked
  wrappers executable (`git update-index --chmod=+x gradlew`); on Windows, keep `mvnw.cmd` and
  `gradlew.bat` lowercase in Git.
- **`criteria_missing`, `proof_missing`, or `criteria_unreadable`:** Temrax stops at most twice
  per branch on this computer, once for unnamed results and once for missing, unreadable or
  hardcoded values. Write each criterion name in full, literally, in only one test. Assert the
  result and report the measured value as shown in `next` (Vitest 3.2+, Go 1.25+, pytest parameter
  and `junit_family = xunit1`, JS `fs` import for `TEMRAX_PROOF`). See [Criteria and Verified](criteria.md).
  Push and rerun `temrax deliver`.
- **`result_differs`:** A reported value differs from the expected one. Fix the code, test or
  expectation. Report numbers in the format used in the criterion.
- **`assignment_missing` or `record_stale`:** Follow `hint` to get or renew the review or QA plan.
  At the review limit, stop. Show the user the last findings if available and wait for their consent.
  For `temrax review run --request-file <file>`, put the user's exact words in a UTF-8 file outside
  the checkout (1–65536 bytes, no secrets). On `history_incomplete`, run `git fetch --unshallow`
  first. Then run `temrax deliver` again.
  Changing a criterion can invalidate a review. If the queue runs an older Temrax version,
  update its workflow to match yours and resubmit.
- On **`merge_conflict`**, commit local edits, run `git fetch origin`, then merge the default
  branch into yours (for example `git merge origin/main`). Resolve the conflicts and run
  `git add -- <file>` for each resolved file. Run `git commit`, `git push` and `temrax deliver`
  again.
- **`base_changed`, `verify_stale`, or `stale_base`:** Run `git fetch origin`, merge the default
  branch (for example `git merge origin/main`), push, and run delivery again.
- **`merge_refused` with `merge.refused` set to `update_unconfirmed` on GitHub.** GitHub did
  not confirm the merge. The target branch may have moved. Check whether the pull request
  merged. Only if it is still open, run `git fetch origin`, merge the target into your branch
  (for example `git merge origin/main`), push your branch, and run `temrax deliver` again.
- **`remote_unavailable` or `push_failed` with a certificate error.** For an expired certificate or
  a wrong host name, check the clock, certificate dates, and remote URL; setting a CA file will not
  fix those. For an untrusted company CA, [configure Git for that host](needs.md#network). Older
  Linux Git builds with GnuTLS can print the same verification error for an expired certificate as
  for an untrusted CA, so check the dates there too.
- **`push_failed` or `update_unconfirmed` during a push.** Check the target branch on the
  remote named in the message. If your commit has already landed, do not push it again.
- If `temrax deliver` was interrupted and now says that the branch has no commits ahead of `main`,
  run `git fetch origin` and compare. If `origin/main` already holds your commit, it has landed.
  It has no recorded proof, so Temrax does not count it as Verified.
- **`wrapper_changed`:** Deliver build-wrapper changes (`mvnw`, `gradlew`) in their own pull
  request, separate from other code changes.
- **`pull_refused` or `github_unavailable`:** Check that the local remote, `GH_TOKEN`/`GITHUB_TOKEN`,
  proxy (`HTTPS_PROXY` on HTTP 407), or organization SSO (`gh repo view <owner>/<repo>` on HTTP 403)
  matches GitHub; rate limits keep your work and saved verification intact.

## When the live page or an agent command stops

- **`stale_generation`** means the page updated while you were choosing. Check the current
  settings and try the action again.
- **`config_changed`** means someone updated `temrax.config.json`. Read the latest file, keep
  the other changes and repeat your choice on the updated page. In the terminal, run
  `temrax agents` and use the new command.
- **`config_unwritable`** means Temrax could not lock or write the file. Check the project
  file permissions and close programs locking it. For a lock error, check that Temrax can create and
  protect `~/.temrax/state/config-locks/` for your account. Then try again.
- **`busy` while saving** means another command is updating this checkout. Let it finish,
  then check the latest file before trying again.
- **`confirmation_required`** asks you to review the warnings. Choose **Confirm and save**
  only if you want those changes. Otherwise cancel and revise your choices.
- **`key_name_changed`** means the name for this vendor changed. Check `credentials.names`
  and reopen the entry for that vendor before trying again.
- **`key_name_shared`** means two vendors would use the same name. Give each vendor its own
  name in `credentials.names`. Check model entries and the other vendors' default names too.
  Keep key values out of the project.

## More help

- Ten most common first-hour stops: [When the first check stops](first-check.md)
- [Project test commands that stop before running](../design/test-commands.md#refusals-before-anything-runs)
- Image check stops and limits: [Image checks](../image-checks.md)
- Known platform and language limits: [Open gaps](gaps.md)
- Removing Temrax cleanly from a project: [Remove Temrax from a project](remove.md)
