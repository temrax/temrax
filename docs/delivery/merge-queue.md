# Merge queue and `ci-gate`

The GitHub merge queue of `main` is meant to become the only integration path. The binding checks
then run once, on the commit that would land (`merge_group`), and a pull request run only admits the
pull request to the queue. Until the cutover below, CI runs as before (legacy mode).

## Jobs

- `plan` (`scripts/ci/plan.ts`) decides which jobs a run owes and writes a contract. Each planned
  job skips only on an explicit `false` from the plan, so a failed plan runs everything.
- `static` and `secrets` are the preflight: the expensive jobs (Linux and Windows tests,
  `release-dry-run`, `resources-docker`, `synthetic-suite`, `windows-proof`) start only after both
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

| Event              | Legacy mode                                   | Queue mode                                                   |
| ------------------ | --------------------------------------------- | ------------------------------------------------------------ |
| Draft pull request | nothing                                       | nothing                                                      |
| Ready pull request | the full set; green `ci-gate` means it passed | admission only: open, not a draft, into `main`, current head |
| `merge_group`      | the full set                                  | the full set; green `ci-gate` means it passed on the group   |
| Push to `main`     | the full set, unless `tree-check` verifies    | nothing in `ci.yml`; `main-audit.yml` audits the history     |

The full set is every job above. The one proven exception is `release-dry-run`, which the plan
requires only when the change list holds something it can find (`scripts/ci/release-scope.ts`; any
doubt requires it). The minimum the gate holds a plan to is every other job, on a merge group and on
a pull request in legacy mode. A green `ci-gate` on a pull request in queue mode claims no suite;
its summary says so.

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
