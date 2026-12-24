# Merge queue and `ci-gate`

The merge queue checks the squash that would land on main. A pull request run admits
one head after the tests near its change. The group run executes the full suite once, on
the content that lands, and decides whether that change can merge.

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

| Event                | CI                                                                           | Required queue workflow                                                  |
| -------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Draft PR             | Jobs skip                                                                    | Check PR scope only                                                      |
| Ready PR             | Admission, format, types and the tests near the change                       | Check PR scope, source and proposed workflow                             |
| Ordinary merge group | Secret scan, full Windows suite and proof where the change can matter there  | Plan, run the full Linux suite with format and types and judge the group |
| Single-user repair   | The Linux share as well: Linux on both Node lines, static, Docker, synthetic | Check the subject and successor without launching the tool under repair  |
| Version change       | Release checks and secret scan in the group, admission alone on the PR       | Plan, verify and judge the group                                         |
| Nightly at 04:43 UTC | Full Linux suite on Node 24.12, full Windows suite and proof                 | No group to judge                                                        |
| Manual run           | Full Linux suite on Node 24.12 and 26, full Windows suite and proof          | No group to judge                                                        |
| Push to main         | Main audit                                                                   | No group to judge                                                        |

## Selection

For a ready PR the planner compares the event base with the tested merge commit. The
[selector](../../scripts/ci/select.ts) takes each changed test and the tests that read a
changed file directly or through one file in between. Imports, package names and paths
written in the text count as reading. Test support counts as part of the test that uses
it. Three tests that read the whole tree always run. Changes to Windows code also run the
selected package tests and the proof on Windows. A PR of Markdown alone skips the type
check. An unreadable diff fails the plan.

The selection is short on purpose and can miss a test. That test then fails in the merge
group and the change does not land. Fix the cause on the branch and submit the new head.

Apart from a version change every merge group runs the full Linux suite and the secret
scan. The full Windows suite and the proof run where the change can alter their result. That holds for broad inputs
such as the lock file and `scripts/ci/`, for every change in a package except its shipped
Markdown, for code outside the packages that a package or a Windows script reads through
any number of files, for data a Windows script reads that way, and for every path the
selector cannot place. Documents, settings
and other scripts stay with the Linux suite. The nightly run repeats Windows on main.

Two changes run less on Windows, because no other test reads them. A change of the measured
times in `scripts/ci/` alone starts no Windows job, as long as no package and no Windows script
names them. A change of the test side of the packages
alone (`packages/<name>/test/`) runs the changed tests and every package test that reads a
changed file, without the proof. A test-side file, also a removed one, that no package test names, or that product code or a
Windows script reads, keeps the full suite, and so does a manifest, a compiler configuration or a dot file there. For every other change the plan's summary names how
many Windows test files the change reaches. That line is a measurement and leaves nothing out.

The [gate](../../scripts/ci/gate.ts) refuses a group plan without the secret scan, with half
of the Linux share or with one Windows job alone, unless the plan marks its Windows tests as
selected and leaves out the proof. The protected base determines whether
the required [queue verifier](../design/queue-gate.md) covers Linux, format and types. Only when both `queue-gate` and `verify` are required does CI leave them to V.
The static job returns to CI if the base's `evidence.stack.checks` names no format or type
check. An unknown change set gives CI both full suites, a [repair](recovery.md#repairing-the-pin-or-wrapper)
the full Linux suite. A single-user change confined to the pin, the required workflow and
the wrapper folder retains CI coverage even when it replaces the repair classifier.
Missing or failed verification stops an ordinary merge.

Use `node scripts/checked-gh.ts ci run` to start `ci.yml` on main when a change needs both
full suites again or a scheduled run is missing. Manual runs require `refs/heads/main` so a
full run cannot satisfy a PR branch's admission check. Each plan belongs to its own event
and commit.

A worker without Git can check the selection rules on an invented tree with
`node --test --test-name-pattern="^rules:" scripts/test/ci-select.test.ts`.
The unfiltered suite also checks the tracked files and requires Git.

## Windows parts

The [partitioner](../../scripts/ci/test-parts.ts) distributes files by measured time.
A Windows matrix uses at most 24 parts. A Linux matrix uses at most eight parts per
Node line. Each runner of a full suite checks that the parts cover the files of its
checkout exactly once. On a pull request, and in a merge group with selected Windows
tests, it checks that every selected file exists and none runs twice. The timing reporter writes one `TEMRAX_FILE_TIME` record per completed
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
