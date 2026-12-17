# Merge queue and `ci-gate`

The merge queue checks the squash that would land on main. A pull request run admits
one head. The group run decides whether that change can merge.

## Jobs

The [planner](../../scripts/ci/plan.ts) binds the event, commit, jobs, test files and
matrix to a plan. Jobs start in parallel after a successful plan. The [gate](../../scripts/ci/gate.ts)
runs even after failure. It rejects a failed plan, a mismatched event, SHA or output,
an unknown obligation, an extra job and any required job that fails, skips or is
cancelled. A matrix needs all its parts.

The [push audit](../../.github/workflows/main-audit.yml) scans the full history with
gitleaks and the general search list, checks the active rules and reports repairs.
It runs for every push to main. A failure freezes other merges until the repair or revert.

## Events

| Event                | CI                                                                   | Required queue workflow                                                 |
| -------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Draft PR             | Jobs skip                                                            | Jobs skip                                                               |
| Ready PR             | Check the current head, target, live rules and selected Windows jobs | Validate the source and the proposed workflow                           |
| Ordinary merge group | Static checks, secret scan and selected integration jobs             | Plan, run Linux verification and judge the exact group                  |
| Single-user repair   | Keep the selected Linux work as well                                 | Check the subject and successor without launching the tool under repair |
| Nightly at 04:43 UTC | Full Linux suite on Node 24.12 and 26, full Windows matrix and proof | No group to judge                                                       |
| Manual run           | The same full suites and proof                                       | No group to judge                                                       |
| Push to main         | Main audit                                                           | No group to judge                                                       |

## Selection

The [selector](../../scripts/ci/select.ts) classifies every path in the diff from
the group base to its head. Static checks and the full secret scan are mandatory on
every group. Static checks include formatting. Markdown-only changes outside broad
inputs can omit type checking. Docker and synthetic checks follow the group selection.

For a ready PR the planner compares the event base with the tested merge commit.
The same dependency rule selects the Windows package matrix and the Windows proof
independently. An unreadable diff requests both. A required Windows failure blocks
admission for that head. Later changes on main can affect Windows behavior before
the group lands. The full nightly run checks the integrated tree without making
each merge group wait for another Windows run.

The protected base determines whether the required [queue verifier](../design/queue-gate.md)
covers Linux. Only when both `queue-gate` and `verify` are required can CI leave the
Linux suite to V. An unknown change set or a [repair](recovery.md#repairing-the-pin-or-wrapper)
keeps CI coverage. A single-user change confined to the pin, the required workflow and
the wrapper folder retains CI coverage even when it replaces the repair classifier.
Missing or failed verification stops an ordinary merge.

Use `node scripts/checked-gh.ts ci run` to start `ci.yml` on main if a scheduled run
is missing or a change needs a full check. Both triggers require complete coverage.
Manual runs require `refs/heads/main` so a full run cannot satisfy a PR branch's
admission check. Each plan belongs to its own event and commit.

### Local selection before queueing

A worker without Git can check the selection rules on an invented tree with
`node --test --test-name-pattern="^rules:" scripts/test/ci-select.test.ts`.
The unfiltered suite also checks the tracked files and requires Git.

Use `node scripts/ci/local-selection.ts` in a clean package worktree when a local
reproduction is useful. The result cannot satisfy the server's checks. See the
[delivery rules](../../AGENTS.md#delivery) for the conditions on a submission.

## Windows parts

The [partitioner](../../scripts/ci/test-parts.ts) distributes files by measured time.
A Windows matrix uses at most 16 parts. A Linux matrix uses at most eight parts per
Node line. Each runner checks that the assigned partition covers the expected files
exactly once. The timing reporter writes one `TEMRAX_FILE_TIME` record per completed
file to the job log. Use those measurements to update the weights.

## Runners

The planner, gate, audit and Docker check use GitHub's Ubuntu runner. Windows jobs
use Windows runners. For other Linux jobs the workflow supplies `ubuntu-latest` when
the repository variable `CI_RUNNER` is empty or absent. The [runner selector](../../scripts/ci/runner.ts)
allows that label or the configured standard sizes. A fork PR always uses
`ubuntu-latest`. An unrecognised label fails the plan.

## Submitting a pull request

Run [the launcher](../../scripts/pinned-gate.ts) from a clean main checkout against the
base, expected head and detached tool. Follow the [pin instructions](self-hosting.md#the-pin).
The launcher calls the checked GitHub client with the exact head. Publishing records or
marking the PR ready does not enqueue it.

The client selects the latest matching admission attempts for the head, its branch
and repository. It checks `ci-gate` and the [required workflow](../design/queue-gate.md#the-pull-request-stage).
A draft, a different workflow with the same job name or a successful earlier attempt
cannot satisfy admission. The enqueue mutation binds the expected head. A changed
head needs fresh checks and any applicable reviews.

## Required checks on main

The [rulesets](../../.github/repository-settings.json) require squash, one entry per
group, all checks green, a 25-minute response timeout and empty bypass lists.
The required status check is `ci-gate` from GitHub Actions. The organisation also
requires `.github/workflows/queue-gate.yml` from this repository's main branch.
The [version 5 wrapper](../design/queue-gate.md) plans, verifies and judges the group.
At the required stage every reason blocks. A [single-user repair](recovery.md#repairing-the-pin-or-wrapper)
keeps the required workflow and CI. The push audit checks the effective rules again.
