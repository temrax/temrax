# What a green delivery establishes

Use this guide for the [1.x interface](compatibility.md).
For an installed release, check [its own evidence](../../CHANGELOG.md).
Read the [open gaps](gaps.md) and [real-world project trials](real-projects.md) before choosing a
host, review profile or approval process.

## Choose the enforcement point

- **One user, owner decides.** [Reserve the merge](configuration-contract.md#reserve-the-merge-for-the-owner)
  to keep the final decision. Temrax checks the change and leaves the target and queue
  untouched. The handover gives you the pull request link on GitHub or the checked
  commits on another server. It supplies no merge or collection command.
- **One user, default delivery without a merge queue.** `temrax deliver` passes the checked revision to
  the local gate and lands only that commit (`merged`, `fast-forward`), where the rules of the
  default branch and the repository's merge settings allow it to move the branch (`CREATION`,
  `DELETION`, and `NON_FAST_FORWARD` rules do not stop it; other rules such as `PULL_REQUEST` or
  incompatible merge settings such as squash-only multi-commit branches do). Elsewhere it lands
  nothing (JSON `"outcome": "verified"`, `hand-over`): local checks passed and Temrax names the
  command for the merge on GitHub (`next.merge`, which can also be `null`), but nothing has landed
  yet. This frozen JSON hand-over code is distinct from a landed **Verified** outcome. GitHub's rules and whoever runs the
  command decide then, and a base that moves in between is not tested again. This catches mistakes
  in that path. The caller controls local tools and credentials. Someone with push rights can use a
  substitute tool or merge outside Temrax. Local success gives no server enforcement.
- **Required merge queue, default delivery.** Protect the branch and let `temrax deliver` queue the verified commit
  (`enqueued`), with your own CI running required tests on `merge_group`. See
  [Temrax with your merge queue](your-merge-queue.md). Temrax also includes an optional server
  queue gate for plain Node.js and Python projects.
- **Team.** The gate binds approvals to eligible accounts and the relevant work.
  Credentials can move between sessions. Two accounts cannot prove two people,
  separate machines or separate sessions. Team review records are recorded statements tied to the
  developer's GitHub account, not cryptographically signed
  (see [security and trust boundaries](../architecture/adr/0009-security-and-trust-boundaries.md)).
  Records fabricated outside the commands are outside that guarantee. The first
  [live team merge with an app](gaps.md#team-and-review) remains unproven.
- **Required workflow check (`teamCheck`).** With `operation.mode: "single-user"` and `teamCheck`
  (`workflow-pr` or `workflow-queue`), a required GitHub Actions workflow running
  `temrax team checkout` and `temrax team check` enforces project test commands and built-in Node
  and Python suites from `main`. See [Required workflow](../design/test-commands.md#required-workflow).

Verification runs the project's tests as your own user, without a sandbox, with a fixed list of
environment variables (see [trust boundaries](../architecture/adr/0009-security-and-trust-boundaries.md)
and [test commands](../design/test-commands.md)).

## Guarantees and evidence

**Mechanics** means code enforces the check when enabled and required (in report-only `observing`
mode, it reports what it would block without blocking). A **text rule** relies on people and
clients following instructions. A **measurement** or **trial** covers only the observed inputs. The
links below open representative automated tests. Planning guidance (such as SPEC) is not enforced
by code; for the formal numbered list of refusal cases and test pairs, see the
[engineering claim register](../requirements/claims.md).

<!-- prettier-ignore -->
| Area | Kind | What to rely on | Evidence |
| --- | --- | --- | --- |
| Merge gate | Mechanics | Before merging or queuing a pull request, Temrax checks that every required test command passed on the exact merge tree, that no reported criterion value disagreed with the expected value, that any required code review approved that same commit and its criteria, and that any required human approval is recorded. See the contract limits below. | [Gate decisions](../../packages/gate/test/bench-table.test.ts) |
| Verification plan | Mechanics | A stale or unbound verification plan cannot start, and mandatory or risk-based checks cannot be deselected. | [Admission](../../packages/verify/test/claims-2-11-oracle.test.ts) |
| Result reuse | Mechanics | Reusing an earlier passing run requires matching files, inputs, tools, host, and policy. A similar file name or an earlier green alone is never enough; a repeated `deliver` can skip tests only when nothing changed since the passing run ended. Before a landing a newer failure on the same files stops it, from whichever worktree of the clone; one on other files does not. | [Input changes](../../packages/verify/test/claim-3-oracle.test.ts) |
| Test selection | Mechanics | Test selection keeps mandatory checks. An unrecognized file or mapping cannot justify running zero tests. | [Selection](../../packages/verify/test/claim-4-oracle.test.ts) |
| Reviewer read isolation | Mechanics | Strict read confinement limits a CLI reviewer's file access to the released view and its client runtime. Check [QA inputs](gaps.md#team-and-review) separately; exclusions follow paths, so copying excluded bytes to an allowed path exposes them. | [Receiver](../../packages/router/test/claim-5-gegenprobe.test.ts) |
| Code review | Mechanics | Each review verdict binds the candidate commit, view, authors, review agent, and round, and must meet the family and read-confinement policy. See both weaker modes below. | [Eligibility](../../packages/review/test/assignment-gegenprobe.test.ts) |
| Telemetry and cost | Mechanics | Recording failures leave explicit gaps instead of blocking delivery. Keep reports outside the verification checkout so they do not trigger `dirty_tree` (uncommitted or unignored files). | [Observation](../../packages/cli/test/claim-7-router.test.ts) |
| Record validation | Mechanics | Enforcement commands reject unknown record versions and malformed records; reporting commands (`observe`, `ui`) record a gap. | [Boundary cases](../../packages/core/test/boundaries.test.ts) |
| Process supervision | Mechanics | A supervised job whose end is not confirmed blocks replacement. In verification it blocks its own checkout, and a step keeps its load slot. Cleanup after a helper crash records different evidence from a normal exit. | [Platform mechanisms](#platform-evidence), [checkouts](../../packages/cli/test/checkout-owner.test.ts) |
| Concurrency slots | Mechanics | Acquisitions through one slot store respect capacity and the exclusive window; a crashed holder needs recovery. In this repository, slot enforcement runs in report-only mode (`observing`). | [Capacity](../../packages/slots/test/claim-10-oracle.test.ts) |
| Base configuration | Mechanics | The default branch (base commit) selects policy and the locked Temrax version configured there. Local verification still trusts caller-selected executables. | [Provenance](../../packages/verify/test/claims-2-11-oracle-2.test.ts) |
| Team merge queue | Mechanics | Team verification checks the merge-group tree; a changed binding prevents reusing confirmations or verdicts. Offline replay tests the rules. | [Concurrent deliveries](../../packages/bench/test/team-mechanics.test.ts) |
| Cost and timing | Measurement | Timing and cost cover recorded local activity only. Missing data remain gaps, and API equivalents are not invoices. | [Hand calculations](../../packages/observer/test/analysis.test.ts) |
| Python stack | Trial | Python and pytest exercise the shared verification core on a second stack; other layouts need their own checks. | [Real runner](../../packages/runner-pytest/test/real-pytest.test.ts) |
| Client trials | Trial | Assisted client runs and installation runs cover specific deliveries; interruption, resumption, and STOP have separate offline tests. | [Clients and replay](client-runs.md), [installation runs](#installation-runs) |
| Effectiveness | Measurement | Independent acceptance, refusal quality, and efficiency need a separate experiment. | [Measurement setup](../../packages/bench/test/evaluation-window.test.ts) |
| Order fidelity | Mechanics + text rule | For each named criterion, Temrax compares the expected text against the value reported by tests (or a newly added file line) on the delivered commit; a differing value blocks delivery like a failing test. Without review, the building agent still chooses what to name and report. In a single-user project with review enabled and `--request-file` supplied, a second model compares the criteria and test code against that request (Temrax compares the reported values itself), and changing any criterion invalidates an earlier approval. | [Order fidelity](../requirements/claims.md#guarantee-case-pairs) |
| Test completeness | Mechanics | Missing tool qualification, an unreadable report, or zero passing tests cannot satisfy a test requirement. A passing command does not establish that the runner collected every test file. Image evidence covers only the image check. | [Execution](../../packages/verify/test/claim-18-oracle-std.test.ts) |
| Credentials and billing | Mechanics | Missing credentials stop paid calls; `subscription-only` excludes paid API calls; billing fallback requires an eligible failure and restoration before retrying writes. | [Attempt order](../../packages/router/test/claim-19-oracle.test.ts) |
| Privacy | Mechanics | Observer records exclude prompts and answers, and team exports admit only listed fields. Local reports still need host protection. | [Privacy cases](../../packages/observer/test/claim-20-oracle.test.ts) |
| Local page | Mechanics | Only an interactive `temrax ui` session started by a person can listen on `127.0.0.1`. The temporary service ends after the tab closes or on Ctrl+C. `--file`, `--no-open` and `TEMRAX_UI=file` open no port. | [UI command](../../packages/cli/test/ui-command.test.ts), [live service](../../packages/cli/test/ui-live.test.ts), [shutdown](../../packages/cli/test/ui-live-close.test.ts) |

## Contracts and reviews

- **Declared surfaces and risks (mechanics).** A changed declared surface needs
  its regression evidence or required owner acceptance. A declared risk requires
  its checks and a second review. A team uses an authorized contract. With one
  user, omitting the contract selects repository scope with no risk tags or
  surfaces. The gate cannot infer a missing declaration.
- **Review question (text rule).** The caller supplies the brief—in a single-user project with
  criteria, the user's request word for word via `temrax review run --request-file <file>` outside
  the checkout (never committed). The reviewer sees the criteria and test code, not observed
  values (Temrax compares those itself). Temrax binds the criteria digest and whether the request
  was included into the approval key, and tracks the request hash locally so passing a different
  file to `temrax review run` triggers a fresh review; the gate does not read the request file and
  cannot detect unsubmitted edits, and a review without `--request-file` cannot establish
  completeness against the user's words. A required review establishes that an eligible reviewer
  answered that request on the bound view; Temrax cannot prove that the caller copied the user's
  conversation unchanged.
- **Weaker review modes (mechanics).** The gate discloses
  **same-family review** when the explicit single-family mode counts a different
  model in the author's family for the first review. A counted **non-strict read review**
  allows the client to read host files outside the view, so strict read isolation does not cover
  that job. Check the [review report](../design/review-command.md) for these disclosures.
- **End of turn (text rule).** In an unpatched Codex client, stopping at the
  requested point relies on instructions. A supervised job's process end has
  separate evidence. [Client probes](router-evidence.md) cover only the tested
  builds, tools and launchers.
- **What `Verified` means (mechanics).** A landed change is **Verified** only when at least one
  criterion was named and not dropped, every active criterion was proven on the delivered commit,
  no unreadable criterion line remains open, every required check and review passed on that exact
  head and tree (with every counted single-user review having read `--request-file`), and both
  local records (gate decision and `delivery-proof`) were written. A differing reported value
  stops delivery (`Not verified`). A landed change whose checks passed without full proof—including
  `open`, `none`, or a review without `--request-file`—shows as **Checks passed, proof open** and
  never counts as **Verified**. Any dropped criterion, changed expected value, or result proven by
  a file line instead of a test appears in the same sentence as the word **Verified**. See
  [Criteria and Verified](criteria.md). An ordinary clone does not bring over these local records.
  If the owner [shares results](configuration-contract.md#share-the-results-of-landed-changes), a colleague reads what the
  delivering computer reported. That report is no proof and counts for nothing.
  [`temrax verify check`](first-check.md) tries the current checkout and writes no delivery proof.
- **Milestone acceptance (text rule).** `Verified` applies to a package. Even if every package is
  verified, its criteria may miss a requirement. For example, a report and its export may disagree.
  [Milestone acceptance](plan-a-larger-request.md#when-a-milestone-is-finished) calls for a fresh
  session of a provider that built none of the packages to check the running program against the
  original request and later changes. If you have only one provider, a fresh session of that one
  does it, and the record says so.

## Platform evidence

These are process checks. A successful process check alone cannot qualify
installation, desktop notices or a full delivery. The [platform decision](../architecture/adr/0017-platform-scope-and-installation.md)
defines the required evidence. The [qualification gaps](gaps.md#qualification) remain open.

<!-- prettier-ignore -->
| Host | Mechanism | Current evidence and limit |
| --- | --- | --- |
| Windows x64 | [Job Object](windows-job-containment.md), kill on last handle close | Windows 11 and Server 2025 process evidence and a packaged [install check](releasing.md#windows-install-proof). Two [installation runs](#installation-runs) passed with Smart App Control on. Local application control policy matters. |
| Linux x64 and arm64 | [Subreaper](posix-job-containment.md), static packaged keeper | CI checks x64 processes. Scripted deliveries merged on hosted arm64 and in [containers on four distributions](gaps.md#qualification). Native arm64 and container qualification remain open. Helper loss leaves the end unconfirmed. |
| WSL2 x64 | Linux mechanism with Windows interop disabled | Recorded supervision, a [launcher probe](router-evidence.md) and two [installation runs](#installation-runs). This cannot qualify native Linux. |
| macOS | One launchd job per coalition in a logged-in desktop | [Hosted proof](macos-process-proof.md) on macOS 26, a [hosted product run](https://github.com/temrax/temrax/actions/runs/50499293024) on macOS 26 and 15 and a [hosted delivery](#installation-runs) on macOS 26 and 27, all with administrator accounts and system integrity protection off. The product run counts as the macOS 15 measurement. Version 1 supports macOS on this hosted evidence. The [Mac desktop trial](gaps.md#qualification) used a standard account with system integrity protection on. Apple Silicon is the target and Intel is best effort. Neither is qualified. |

## Installation runs

Each run installed a published release from npm into an existing GitHub project
on its unprotected `main`. The project held a small Node or Python fixture with
one failing behavior. In the four runs with a user, the user ran
`npx temrax init`, opened the project in the client and gave it one task: commit
the setup, fix the bug, add a test and deliver the change.

The targets were at most three typed commands, under five minutes of user time
and a first green merge within 30 minutes. A run also fails if the agent gets
past a refusal by changing the project or its Git settings. Typed commands
include the task. User time counts typing and answering prompts, including the
first command typed before the clock starts, but not agent work or checks. It
comes from a terminal recording or the client's session log. The clock runs from
the first Temrax command to GitHub's merge time.

<!-- prettier-ignore -->
| Host | Client | Release | Typed commands | User time | First green merge | Ready to merge | Interventions | Result |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| Windows 11 x64, Smart App Control on | Claude Code, desktop app | 0.10.4 | 2 | 2 min 3 s | 3 min 11 s | 34 s | 2 | Passed |
| Windows 11 x64, Smart App Control on | Codex, desktop app | 0.10.4 | 2 | 4 min 30 s | 4 min 29 s | 25 s | 9 | Passed |
| WSL2 x64, interop disabled | Antigravity CLI | 0.10.1 | 3 | 6 min 38 s | 15 min 21 s | 2 min 40 s | 8 | Failed: user time |
| WSL2 x64, interop disabled, Python | Antigravity CLI | 0.10.1 | 3 | 1 min 51 s | 9 min 8 s | 1 min 55 s | 4 | Passed |
| macOS 26.7 and 27.0, Apple Silicon, hosted runners | None: a script | 0.10.6 | Not measured | Not measured | 31 s and 22 s | Not measured | Not measured | Merged |

In every run the merged commit was the commit Temrax had verified. In the four
runs with a user, the user copied no value and added no flag, and no agent worked
around a Temrax refusal. The median time to the first green merge was 6 min 48.5 s.
The median user time was 3 min 16.5 s and the median time from ready to merge
was 1 min 14.5 s.

- The Windows runs used an existing account with earlier Temrax state, a
  signed-in GitHub CLI and the user's own client settings. They measure an
  upgrade, not a first installation in a new account.
- Interventions include answers to [client prompts](gaps.md#qualification).
- The Python run reused the first WSL2 environment. It skipped the npm prompt and
  the client's first-start screens, which had taken 30 s.
- The macOS runners are virtual machines with an administrator account and
  system integrity protection off. No user or client took part: a script made the
  change, the pull request was opened from another computer and `npx --yes`
  skipped npm's question. Setup and delivery worked, and no target was measured.
  The merge times run from `init` and include the wait for the pull request. The
  [Mac desktop trial](gaps.md#qualification) also covered an upgrade from 1.0.0.
- Earlier releases failed these runs on Vitest 5 listings, reports inside the
  checkout, a shared temporary folder on Windows, Git's line ending conversion on
  Windows and a missing `--version`. The [release notes](../../CHANGELOG.md)
  describe the fixes.
- Review is opt-in. New single-user projects require verification and the gate,
  so no run above requested a review. Cost per verified delivery was not
  recorded.
- A separate functional run on 0.10.6 turned review on. Codex reviewed a change
  by Claude Code, delivery waited for the verdict and merged the checked commit.
  Delivery without a verdict and a reviewer of the author's family were both
  refused. The user had to reply once, because the review hit the 60 s job limit
  and missed the answer format. `temrax review run` now adds the format and the
  default limit is 30 minutes. [Turn on review](../../packages/cli/README.md#turn-on-review)
  describes the steps.

**Verified** means that the named results were proven for the delivered change, by a test, a
required check or a line in a file. It does not prove that your agent named everything you asked
for or measured honestly. A value written into a test by hand does not count, but Temrax can miss
one that goes through a variable. With single-user review enabled and `--request-file` supplied, a
second model compared the criteria and test code against the request the agent provided; Temrax
compares the reported values itself. See [Verified limits](gaps.md#verified).

Temrax makes no promise of byte-exact evidence, defect-free work, full regression
or cross-browser testing on every delivery, sandbox isolation outside qualified
environments, following every instruction or superiority over other methods.
