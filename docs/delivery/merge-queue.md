For maintainers of Temrax. You do not need this page to use it.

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

The [push audit](../../.github/workflows/main-audit.yml) runs on every push to main.
When a strict first-parent ancestor has an unambiguous green audit run and no commit
since that ancestor changed rules, scanner, workflows or audit tooling, [the scope check](../../scripts/ci/main-audit-range.ts)
narrows both gitleaks and the general search list to the newly landed range. Any change
to rules, scanner, workflows or tooling, or any missing or unreadable prior audit, runs
an immediate full-history scan. The audit always checks the active rules and reports
repairs. A failure freezes other merges until the repair or revert.

## Events

| Event                | CI                                                                           | Required queue workflow                                                  |
| -------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Draft PR             | Jobs skip                                                                    | Check PR scope only                                                      |
| Ready PR             | Admission, format, types and the tests near the change                       | Check PR scope, source and proposed workflow                             |
| Ordinary merge group | Secret scan, required Windows tests and proof where the change matters       | Plan, run the full Linux suite with format and types and judge the group |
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

A pull request gives early feedback. The merge group checks the actual commit that
would land. Apart from a version change it runs the full Linux suite and the secret scan.
Where Windows can be affected, its independent proof still runs.

The default Windows check covers all package tests. When the queue verifies Linux and
a complete run on main started less than 24 hours ago and passed, a group that only
modifies mapped package tests or TypeScript sources can run the
[regression set](../../scripts/ci/windows-regressions.ts) plus affected tests.
The planner follows readers through package exports and test helpers without the
two-step limit of pull requests. Windows runners reconstruct that set from the group
commits and require an exact partition. New, renamed or deleted paths, shared fixtures,
changes to the CI rules and unknown mappings keep full Windows coverage.
Documents and settings that cannot affect a Windows result stay with Linux.

A scheduled or manual run on main requires both complete suites and the Windows proof.
A failed or cancelled scheduled run triggers the [daily issue](../../.github/workflows/daily-issue.yml)
in this repository. Check the linked run within the hour. A missing or unsuccessful
recent result keeps full Windows checks in the queue. Before a release, use a successful
full run on the release commit itself. The release check requires its Windows jobs,
proof and gate from a single attempt in addition to the package installation checks.

The [gate](../../scripts/ci/gate.ts) refuses a group plan without the secret scan, with half
of the Linux share or with one Windows job alone. The protected base determines whether
the required [queue verifier](../design/queue-gate.md) covers Linux, format and types. Only when both `queue-gate` and `verify` are required does CI leave them to V.
The static job returns to CI if the base's `evidence.stack.checks` names no format or type
check. An unknown change set gives CI both full suites, a [repair](recovery.md#repairing-the-pin-or-wrapper)
the full Linux suite. A single-user change confined to the pin, the required workflow and
the wrapper folder retains CI coverage even when it replaces the repair classifier.
Missing or failed verification stops an ordinary merge.

Use `node scripts/checked-gh.ts ci run` to start `ci.yml` on main when a change needs both
full suites again or a scheduled run is missing. Manual runs require `refs/heads/main` so a
full run cannot satisfy a PR branch's admission check. Each plan belongs to its own event
and commit. To repeat a failed, cancelled or timed-out manual or scheduled full run on main,
use `node scripts/checked-gh.ts ci rerun <run-id>`. This repeats all jobs on the original
commit even if main has advanced. A successful or unfinished run is refused.

A worker without Git can check the selection rules on an invented tree with
`node --test --test-name-pattern="^rules:" scripts/test/ci-select.test.ts`.
The unfiltered suite also checks the tracked files and requires Git.

## Windows parts

The [partitioner](../../scripts/ci/test-parts.ts) distributes files by measured time.
A Windows matrix uses at most 36 parts with a 15-minute limit per part.
A Linux matrix uses at most twelve parts per Node line. Each runner of a full suite checks that the parts cover the files of its
checkout exactly once. On a pull request it checks that every selected file exists and
none runs twice. The timing reporter writes one `TEMRAX_FILE_TIME` record per completed
file to the job log. Use those measurements to
[update the weights](../design/linux-test-parts.md). The run shows a warning once more than
one test file in twenty has no weight.

## Runners

The planner, gate, audit and Docker check use GitHub's Ubuntu runner. Windows jobs
use Windows runners. For other Linux jobs the workflow supplies `ubuntu-latest` when
the repository variable `CI_RUNNER` is empty or absent. The [runner selector](../../scripts/ci/runner.ts)
allows that label or the configured standard sizes. A fork PR always uses
`ubuntu-latest`. An unrecognised label fails the plan. In `queue-gate`, `scope`, `plan`
and `gate` stay on GitHub's Ubuntu runner while `verify` uses the same allowed list
through the [queue runner selector](../../scripts/queue-gate/v5/runner.ts) and the
repository variable `QUEUE_RUNNER` (defaulting to `ubuntu-latest` when unset or empty).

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
