# Merge queue and `ci-gate`

The GitHub merge queue of `main` is the only integration path. The binding checks run once, on the
commit that would land (`merge_group`), and a pull request run only admits the pull request to the
queue.

## Jobs

- `plan` (`scripts/ci/plan.ts`) decides which jobs a run owes and writes a contract. Each planned
  job starts only on a successful plan and an explicit `true` for it, so a failed plan starts
  nothing; a valid plan that cannot narrow the change set writes the full set, every output
  included.
- Every job needs only `plan`, so they all start together once the plan has succeeded: the
  expensive jobs (Linux and Windows tests, `resources-docker`, `synthetic-suite`, `windows-proof`)
  do not wait for `static` or `secrets`. A failure of either one saves no runner minutes, but it
  keeps `ci-gate` red, which requires every job. `secrets` scans the whole history, which on a
  merge group is the queue's history audit.
- `ci-gate` (`scripts/ci/gate.ts`) holds the run to the contract. It runs whatever the other jobs'
  result, a failed plan included, and it is red when the planner did not succeed, when the contract
  is unreadable, names another event or commit, misses an obligation or names an unknown one, or
  falls short of the event's minimum, when a job output disagrees with the contract, when a
  required job failed, was cancelled or skipped (for a matrix job: any of its parts), and when a
  job ran that the plan did not require.
- `main-audit.yml` runs on every push to `main`: it scans the whole history with gitleaks and the
  general search list, and it proves that the merge queue is still the only path (a merge queue
  rule, `ci-gate` as the only required status check, and the required queue-gate workflow the
  stage accepts; `scripts/ci/queue-rules.ts`). It has no
  concurrency group, so no waiting run is ever dropped. `ci.yml` does not run on a push.

## Events

| Event              | Jobs                                                                                              |
| ------------------ | ------------------------------------------------------------------------------------------------- |
| Draft pull request | nothing                                                                                           |
| Ready pull request | `plan` and `ci-gate`: admission only (open, not a draft, into `main`, current head, queue proven) |
| `merge_group`      | the selected jobs; green `ci-gate` means they passed                                              |
| Push to `main`     | none in `ci.yml`; `main-audit.yml` scans the history and proves the queue rules                   |

A pull request run admits only while the active rules of `main` prove the queue; without them the
plan fails and `ci-gate` is red. The minimum the gate holds a merge group plan to is `static` and
`secrets`. A green `ci-gate` on a pull request claims no suite; its summary says so.

## Selection

`plan` selects the jobs of a merge group from its change set: the diff from the merge group base
to its head. The rules are `scripts/ci/select.ts`, each changed path by
the first rule that matches:

| Change                                                                                                                                           | Jobs                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Any `package.json`, the lock file, the workspace file, any `tsconfig`, the build scripts, `ci.yml`, `scripts/ci/**`, the hooks, `.gitattributes` | the full set                                                                                                                                  |
| A Markdown file in a package's own folder (shipped prose)                                                                                        | as the next row, plus the packaging check                                                                                                     |
| Any other path in a package                                                                                                                      | the whole Linux suite, Windows, `windows-proof`, `synthetic-suite`; `resources-docker` for the Docker provider, its prerequisites and callers |
| Documents, settings, scripts and root tests outside the packages                                                                                 | the tests that read the path, found by search; a document runs on Linux only; a script reached by a package test gives the full set           |
| `.github/python/requirements.txt`, `scripts/keeper-runtime.ts`, `scripts/windows-proof/**`                                                       | in addition the jobs that run them                                                                                                            |
| Any other path, or an unreadable or empty change set                                                                                             | the full set                                                                                                                                  |

`static` always checks the format. It leaves out the full type check only when every changed path
is Markdown outside the broad inputs: the compiler reads no Markdown. Settings and other JSON files
keep the type check. `test-part` installs gitleaks only when it runs the whole suite or a selected
test that needs it (the hook tests and the checked `gh` command; `GITLEAKS_TESTS` in
`scripts/ci/gate.ts`).

The executable contracts of documents always run their own test: `docs/architecture/**` the
architecture and requirements registers, `docs/glossary.md` the glossary test,
`docs/requirements/**` the requirements register, `packages/router/README.md` the README example.
A selection runs its Linux test files on both Node lines, in one part per 15 files and at most
three; only the whole suite gets five parts per Node line. Everything else of the selection is in the run summary of `ci-gate`.

### Local selection before queueing

The merge group is the first CI run that tests the change. From the root of a clean package
worktree with dependencies installed, run `node scripts/ci/local-selection.ts`. The command
gives the merge group's selector the tracked tree and the diff from the merge base of
`refs/remotes/origin/main` and `HEAD` to `HEAD`. A rename contributes both paths. The command
reports each selected Linux test file, its local result and time or the reason it stays in CI.
A failure or timeout makes the command fail.

The command disables the filesystem monitor, replacement objects and optional locks for each
Git call. It rejects a repository with an `info/grafts` file because grafts can change the
merge base. It refuses to run outside the worktree root or with a dirty worktree. The clean
check includes untracked files even when local status settings hide them.

The command rejects non-regular index entries and files marked
`assume-unchanged` or `skip-worktree`, since Git status can hide edits to those files. It also
rejects private names such as `.env` and `*.p12` among tracked paths and untracked paths under
`scripts/` and `.githooks/` before scanning.

The selector reads the committed blobs in one `git cat-file --batch` call using the object IDs
from the clean index. This keeps local checkout filters and line endings out of the selection.
A missing or incomplete blob stops the command. The selected tests run in the worktree.

Only explicitly listed files under `scripts/test/` and `packages/core/test/` run locally.
Unlisted tests stay in CI even when changed, as do tests that start helpers, slots, launchers,
the keeper or toy executables. Each local file gets a separate Node process with a 30-second
limit. The command creates a scratch folder in the session's temporary directory
(`os.tmpdir()`). The CLI alone sets up its private state folders. Git and Node children
inherit only `PATH` and `SystemRoot` and receive `TEMP`, `TMP` and `TMPDIR` set to the scratch
folder. If cleanup still fails after up to five retries, the command reports the remaining
folder's path and exits with a non-zero status.

For listed in-process tests, Node's permission model allows reads in the worktree and the
temporary folder, writes only in the temporary folder and no child processes. Two tests run
without that restriction. `ci-select.test.ts` calls Git and `ci-runner.test.ts` calls Git
and the real CI planner.

For a concrete selection the command runs every listed file in it. For the whole Linux suite
it runs every listed file present in the tracked tree, even when the test itself is unchanged.
This lets a change to `scripts/ci/plan.ts` alone exercise `ci-runner.test.ts` before queueing.
CI still runs its original plan.
With [`--wsl <distribution>`](../design/local-selection.md), the command also runs selected
tests the host left to CI for changed packages and for changes under `scripts/`.

## Windows parts

When a run owes the Windows package tests, `plan` balances the test files over at most sixteen
parts by their measured times (`scripts/ci/windows-parts.ts`): long files go to different parts, a
file without a measurement weighs 30 seconds, and the part count is the smallest whose predicted
end is within five percent of the fastest plan (sixteen on the weights of 2026-12-10). Each part first proves on its checkout that every package test file is in exactly one part,
then runs its files three at a time (`--test-concurrency=3`): the balance models exactly that value
(`TEST_CONCURRENCY`), so prediction and run agree.

Every part also prints one line per test file, `TEMRAX_FILE_TIME {"file":…,"ms":…}`, from a second
test reporter (`scripts/ci/test-file-times-reporter.ts`) that runs next to the spec reporter. The
time of a file is the wall time the test runner reports when the file is complete (its
`test:complete` event, module loading included), taken from the events that name the file, never
from test titles. The weights are read from the logs of earlier `windows-test` parts, never
from extra runs. A part log holds each of its files once, so pass the logs of all parts of each
of three full runs:

```sh
node scripts/ci/windows-times.ts <saved job log> ...
```

For each file it takes the median over the logs, and writes `scripts/ci/windows-times.json`. It
stops, with the file named and nothing written, when a test file has no measured time above 0, and
it names the files that rest on fewer than three measurements. Refresh the weights when the parts
drift apart.

The Windows jobs (`windows-test-part`, `windows-proof`) do not use `pnpm/action-setup`, which
installs another pnpm through npm first and then switches to the pinned one. They download the
Windows program of the pnpm release that `package.json` pins (`PNPM_VERSION`), check its SHA-256
digest (`PNPM_WIN32_X64_SHA256`, the digest the release page publishes for `pnpm-win32-x64.zip`)
and fail on a mismatch before anything is unpacked. A `pnpm.cmd` next to it starts the unpacked
program, because a package test starts `pnpm.cmd`. Raising pnpm changes both constants.

Draft runs and ready runs of a pull request are in separate concurrency groups, so a draft run never
cancels a ready one. Merge group runs have a group per commit and never cancel each other.

## Parallel jobs

A full run starts all its test parts together: five Linux parts per Node line (ten), up to sixteen
Windows parts, and `static`, `secrets`, `synthetic-suite`, `resources-docker` and
`windows-proof`, which is about thirty jobs at once beside `plan` and `ci-gate`. That is more than
the 20 concurrent jobs of the free GitHub plan, which would queue the rest and lengthen the run, so
the organization needs GitHub Team (60 concurrent jobs on standard runners). Only standard runners
are used. The Linux parts are dealt by Node's `--test-shard` (by file count, not by time), so
their durations differ: in run 47786175368 the three parts of a Node line took 123, 180 and 197
seconds of test time. Five parts bring the slowest Linux part to about 120 seconds and keep it
well before the last Windows part.

## Runners

`plan` and `ci-gate` need no compute and always run on GitHub's `ubuntu-latest`: every run waits for
`plan` and ends with `ci-gate`, and GitHub starts them in seconds. `resources-docker` (it needs the
Docker of GitHub's image) and the Windows jobs also stay on GitHub, and so does `main-audit.yml`,
which runs after a merge and never depends on the variable.

The four other Linux jobs (`static`, `secrets`, `synthetic-suite` and the Linux `test-part`) take
their runner from the `linux-runner` output of `plan` (`scripts/ci/runner.ts`). The input is the
repository variable `CI_RUNNER`:

| `CI_RUNNER`                                                         | Label of the four Linux jobs |
| ------------------------------------------------------------------- | ---------------------------- |
| `ubuntu-latest` (the default in `.github/repository-settings.json`) | `ubuntu-latest`              |
| `ubicloud-standard-2`, `ubicloud-standard-4`, `ubicloud-standard-8` | that label                   |
| anything else, an empty or an unset value included                  | the plan fails               |

A pull request from a fork always gets `ubuntu-latest`, whatever the variable says. A failed plan
starts nothing and leaves `ci-gate` red, so no job can ask for a label outside this list. The Linux
`test-part` keeps the default concurrency of `node --test`, which grows with the cores of the
runner; the Ubicloud sizes other than the default are for measuring and set only temporarily.

## Submitting a pull request

```sh
node scripts/checked-gh.ts pr submit <number> --expected-head <sha>
```

It marks a draft ready, waits for the admission run, and puts exactly that head into the queue
(`enqueuePullRequest` with `expectedHeadOid`) only when its admission `ci-gate` is green. The
admission is the one `ci-gate` job in the latest attempt of the newest `pull_request` run of
`ci.yml` for the pull request's head commit, branch and repository: an older green run never covers
a newer red or running one. The command polls up to five minutes for a running or not yet started
run (a draft run, whose `ci-gate` is skipped, does not count) and refuses a red one with its link;
nothing is enqueued then. Submitting a head that is already queued changes nothing; another head on
the pull request or in the queue is refused. There is no `--admin`.

## Cutover

The owner switched `main` to the merge queue on 2026-12-06: "Require merge queue" (squash, build
concurrency 1, group size 1, all green, status check timeout 25 minutes), `ci-gate` as the required
check, no bypass. `.github/repository-settings.json` holds the read-back. There is no legacy mode
any more: going back to direct merges is a change of `ci.yml` and of the ruleset together, and
`main-audit.yml` is red on every push while the rules and `ci.yml` disagree.

Since 2026-12-09 the organisation ruleset also requires the workflow
`.github/workflows/queue-gate.yml` from `main` for this repository, besides `ci-gate`. It runs the
queue gate's wrapper (`scripts/queue-gate/v3/`), which judges each merge-group commit with the
pinned gate while the stage is `observing`, so it turns red only when the wrapper itself fails or
its would-run check names a reason. [`docs/design/queue-gate.md`](../design/queue-gate.md) holds
the design and the way back for a broken wrapper.

Since row M7.6c the repository workflow `.github/workflows/queue-gate-shadow.yml` runs version 4
of the wrapper beside it in every merge group run, as three jobs: P plans the group commit's verify
obligations with the pinned tool, V runs them in a checkout of the group commit without a token,
and G judges with V's run. It records only: no rule requires it, and its result does not hold the
queue. A later switch reads the shadow's green merge group run on the base commit.

Since row M7.6d1 both workflows display as `queue-gate`. On ready pull requests the shadow runs
G's static checks and skips P and V. The submit selects the required path and required workflow
URL, then checks [the jobs of that run](../design/queue-gate.md#the-pull-request-stage).
