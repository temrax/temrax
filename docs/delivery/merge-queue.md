# Merge queue and `ci-gate`

The GitHub merge queue of `main` is meant to become the only integration path. The binding checks
then run once, on the commit that would land (`merge_group`), and a pull request run only admits the
pull request to the queue. Until the cutover below, CI runs as before (legacy mode).

## Jobs

- `plan` (`scripts/ci/plan.ts`) decides which jobs a run owes and writes a contract. Each planned
  job skips only on an explicit `false` from the plan, so a failed plan runs everything.
- `static` and `secrets` are the preflight: the expensive jobs (Linux and Windows tests,
  `resources-docker`, `synthetic-suite`, `windows-proof`) start only after both
  succeeded. `secrets` scans the whole history, which on a merge group is the queue's history audit.
- `ci-gate` (`scripts/ci/gate.ts`) holds the run to the contract. It runs whatever the other jobs'
  result, and it is red when the planner did not succeed, when the contract is unreadable, names
  another event or commit, misses an obligation or names an unknown one, or falls short of the
  event's minimum, when a required job failed, was cancelled or skipped, and when a job ran that the
  plan did not require.
- `main-audit.yml` scans the whole history of `main` on every push, with gitleaks and the general
  search list. It has no concurrency group, so no waiting run is ever dropped.
- `tree-check` stays for pushes in legacy mode until the cutover.

## Modes and events

The repository variable `CI_MODE` selects the mode. Empty or `legacy` is legacy mode. `queue` is
queue mode, and it holds only when the active rules of `main` prove it: a merge queue rule, and
`ci-gate` as the only required check. `queue` without that proof is a contradiction: the plan fails,
every job runs, and `ci-gate` is red.

| Event              | Legacy mode                                   | Queue mode                                                                                              |
| ------------------ | --------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Draft pull request | nothing                                       | nothing                                                                                                 |
| Ready pull request | the full set; green `ci-gate` means it passed | admission only: open, not a draft, into `main`, current head                                            |
| `merge_group`      | the selected jobs                             | the selected jobs; green `ci-gate` means they passed                                                    |
| Push to `main`     | the full set, unless `tree-check` verifies    | `plan` only (about 10 s, checks queue mode); all other jobs skipped; `main-audit.yml` scans the history |

The minimum the gate holds a plan to is `static` and `secrets`, on a merge group and on a pull
request in legacy mode. A green `ci-gate` on a pull request in queue mode claims no suite; its
summary says so.

## Selection

`plan` selects the jobs from the change set: the diff from the merge group base (or the pull
request base) to the commit of the run. The rules are `scripts/ci/select.ts`, each changed path by
the first rule that matches:

| Change                                                                                                                                           | Jobs                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Any `package.json`, the lock file, the workspace file, any `tsconfig`, the build scripts, `ci.yml`, `scripts/ci/**`, the hooks, `.gitattributes` | the full set                                                                                                                                  |
| A Markdown file in a package's own folder (shipped prose)                                                                                        | as the next row, plus the packaging check                                                                                                     |
| Any other path in a package                                                                                                                      | the whole Linux suite, Windows, `windows-proof`, `synthetic-suite`; `resources-docker` for the Docker provider, its prerequisites and callers |
| Documents, settings, scripts and root tests outside the packages                                                                                 | the tests that read the path, found by search; a document runs on Linux only; a script reached by a package test gives the full set           |
| `.github/python/requirements.txt`, `scripts/keeper-runtime.ts`, `scripts/windows-proof/**`                                                       | in addition the jobs that run them                                                                                                            |
| Any other path, or an unreadable or empty change set                                                                                             | the full set                                                                                                                                  |

The executable contracts of documents always run their own test: `docs/architecture/**` the
architecture and requirements registers, `docs/glossary.md` the glossary test,
`docs/requirements/**` the requirements register, `packages/router/README.md` the README example.
A selection runs its Linux test files on both Node lines, in one part per 15 files and at most
three. Everything else of the selection is in the run summary of `ci-gate`.

## Windows parts

When a run owes the Windows package tests, `plan` balances the test files over at most eight parts
by their measured times (`scripts/ci/windows-parts.ts`): long files go to different parts, a file
without a measurement weighs 30 seconds, and the part count is the smallest that still shortens the
run. Each part first proves on its checkout that every package test file is in exactly one part. The
times are read from the logs of earlier `windows-test` parts, never from extra runs:

```sh
node scripts/ci/windows-times.ts <saved job log> ...
```

writes `scripts/ci/windows-times.json`. Refresh it when the parts drift apart.

Draft runs and ready runs of a pull request are in separate concurrency groups, so a draft run never
cancels a ready one. Merge group and push runs have a group per commit and never cancel each other.

## Submitting a pull request

```sh
node scripts/checked-gh.ts pr submit <number> --expected-head <sha>
```

It marks a draft ready and puts exactly that head into the queue (`enqueuePullRequest` with
`expectedHeadOid`). Submitting a head that is already queued changes nothing; another head on the
pull request or in the queue is refused. GitHub may refuse the enqueue while the admission run is
still going; then the same command is sent again once `ci-gate` is green. There is no `--admin`.

## Cutover

The owner switches once, in one window, after `ci-gate` has run green at least once (GitHub offers
only a check with a recent run as a required check):

1. Let running integrations finish; merge nothing during the switch.
2. In the `main` ruleset, turn on "Require merge queue": merge method squash, build concurrency 1,
   minimum and maximum group size 1, "Only merge non-failing pull requests" on (all green), status
   check timeout 30 minutes.
3. In the same ruleset, set the required status checks to `ci-gate` only (GitHub Actions as source),
   with "Require branches to be up to date" still off.
4. Remove the organization admin bypass from the `main` ruleset.
5. Read the ruleset back and compare it with the steps above.
6. Then set the repository variable `CI_MODE` to `queue`.

A pull request then brings `.github/repository-settings.json` in line with the read-back. Going back
is the reverse order: `CI_MODE` empty first, then the ruleset.
