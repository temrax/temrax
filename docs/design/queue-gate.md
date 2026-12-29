# The gate in the merge queue

A pull request head can pass against a base that changes before the merge. The merge
queue tests the proposed squash on the current base. The two required results protect
different decisions. [CI](../delivery/merge-queue.md) checks the candidate and the
effective rules. The [required workflow](../../.github/workflows/queue-gate.yml) runs
the trusted wrapper, which binds the evidence to the candidate GitHub will merge.

## The invocation

GitHub starts this workflow on `pull_request` and `merge_group`. The repository requires
one entry per group, squash and all checks green. Watch the group run itself. A failed
group leaves the queue. Read the failing job before submitting the head again.

| Name | Meaning                     | Source                           |
| ---- | --------------------------- | -------------------------------- |
| B    | Base of the group           | Event and sole parent of Q       |
| H    | Proposed pull request head  | Current queue entry              |
| Q    | Commit to check             | Group event and runner SHA       |
| S    | Workflow and wrapper commit | Required workflow source         |
| P    | Planner                     | Trusted tool selected at S       |
| V    | Verification parts          | Separate runners using Q         |
| G    | Final judgement             | Wrapper at S and the pinned gate |

## The subject

The [subject checks](../../scripts/queue-gate/v5/subject.ts) bind the group to
`refs/heads/main`, require S = B and reject a different SHA or an extra parent of Q.
A candidate cannot select a different verifier by editing the pin in Q. The pinned
gate also resolves the current entry, PR and H and checks the merge tree. A matching
tree alone cannot establish which head passed review.

### Binding to the active rule entry

The organisation requires exactly one matching entry for this repository ID and
`.github/workflows/queue-gate.yml` at `refs/heads/main`, without a fixed workflow SHA.
G checks the effective rules before and after judgement. Missing, ambiguous, unreadable
or redirected entries fail. A job with the same name in an unrelated workflow cannot
stand in for the required run.

## The pull request stage

The independent [PR scope job](../../scripts/queue-gate/pr.ts) runs on opening,
reopening, marking ready and each push, including drafts. It checks out the
workflow source from main. It reads the proposed merge only as Git data, binds
both parents and compares it with its first parent with rename detection off.
The second parent must be the event head. The first must be reachable
from main and equal to or descended from the reported base. This lets
GitHub refresh a merge before it updates the reported base. The actual
first parent supplies the review rules. The workflow supplies the enforcing paths.
The same classifier as local planning and the queue rejects mixed changes.
Unreadable inputs fail the job. This comparison starts no suite, build or review.

On a ready head G also checks the target branch, source from main and static
validity of the proposed successor. P and V skip. A failed scope job blocks the
required run even if G succeeds. On a draft G skips, so a scope result alone
cannot admit the head. The queue judges its actual group independently.

The [static check](../../scripts/queue-gate/v5/would-run.ts) reads the proposed files as
Git objects. It checks both triggers, jobs, dependencies, action commits, the launcher
and its imports, the pin and the stage. These checks catch an unreadable successor
before it can stop the queue. They cannot prove that a future run will succeed.

## The pin and the way back

The [pin](../../temrax.pin.json) identifies a full commit on the first-parent history
of main. A version 2 record has just `schemaVersion` and `commit`. A version 1 record
also supplies the label expected by older tools. The commit selects the tool.

A broken tool could prevent its own replacement. A [repair](../../scripts/queue-gate/v5/repair.ts)
therefore uses CI without starting that tool, under all these conditions.

- The protected pin lies on the first-parent line of main. A successful Git tree
  lookup at that commit returns no entry for `packages/cli/src/gate-queue-run.ts`.
  A non-regular entry, local setup problem or failed tool run cannot prove absence.
- The base configuration selects single-user mode. S and B match the fetched main tip.
- The full diff from B to Q, with rename detection off, contains at least one path.
  Every path is the pin, the required workflow or a directly contained TypeScript
  module of the active version 5 wrapper with a name accepted by the repair predicate.
- The subject and successor checks pass. Both admissions, CI and the required workflow
  still apply. Keep the [required reviews](../delivery/recovery.md) on the repair.
  The missing gate cannot enforce them itself.

P emits no plan, V skips and G reports the repair. The main audit marks the change.
A product file, project configuration change, extra directory or team base rules out
this path. A workflow that cannot even start needs [operator attention](../delivery/recovery.md).
There is no alternate workflow source.

## Local and server responsibility

The [launcher](../../scripts/pinned-gate.ts) checks the main checkout, base and expected
head. It runs the applicable preliminary checks, publishes evidence and submits through
the checked GitHub client. The server judges Q. A local result for H cannot replace it.

In single-user mode the current source uses the PR as the order and selects the full
verification plan without writing a choice. An existing explicit choice for the exact
head still binds the scope, risks and extra reviews. Team mode retains the authorised contract head and its confirmation.
A legacy tool can still require both inputs until its pin changes.

## Trust boundaries of G and V

For a normal group with both controls required, V runs the full Linux suite, format and
types once. CI runs the full Windows suite in the same group where the change can alter
its result and repeats none of V's work. When a repair skips V, CI runs its share. See [CI events](../delivery/merge-queue.md#events).

P plans from the trusted base. Its manifest determines the matrix. Each V runner checks
its assignment and installs the candidate dependencies with scripts disabled before
running the selected work. Candidate processes receive no repository token. A V result
is evidence from candidate execution. Only the trusted jobs bind it to the run and
decide whether the required parts are present.

G takes the plan and part digests from job outputs, verifies their records and judges
the group. Missing parts, invalid records and failed checks cannot become a successful
decision by retrying a different attempt. See [verification parts](verify-parts.md).

## The queue run of `temrax gate`

For an ordinary group the wrapper checks the pinned command's exit and its decision
record. At the required stage every reason blocks. An unavailable tool, a missing
decision, a refusal, a void result or a failed command leaves the run red. The summary
shows the subject, pin, static checks, gate result and effective rules separately.

## The audit of the base

The next group can start before the [push audit](../../.github/workflows/main-audit.yml) of
its base has ended. For each group G [reads that audit](../../scripts/queue-gate/v5/base-audit.ts)
and writes one line into its summary. The last `base-audit` entry in `delivery.stages` at the
trusted workflow commit sets the stage. The current stage is `observing`, also the default
without an entry. G records the answer once and continues without waiting for a green audit.

At `required`, G checks after the pinned command or after the subject and workflow checks
for a permitted tool repair. It retries missing, pending or unreadable answers
at ten-second intervals for up to five minutes. A known failure blocks without polling.
After refreshing the active rules, G confirms a green result within the same time limit.
An older attempt cannot replace one already seen, even if reading its jobs failed. Two
different run IDs cannot establish one successful audit. The proposed configuration
cannot relax this group's check. Pull request admission does not wait for a base audit.

The audit is green when exactly one run of that workflow for B, by a push to main of this
repository, succeeded in its newest attempt, and its job `main-audit` and all four audit
steps (or the legacy three-step set for runs prior to incremental scope selection) succeeded
with it. Otherwise the line names the reason.

| Reason                  | Meaning                                                         |
| ----------------------- | --------------------------------------------------------------- |
| `base_audit_missing`    | No such run for B. An audit of another commit does not count    |
| `base_audit_pending`    | The newest attempt has not ended                                |
| `base_audit_failed`     | The newest attempt failed, timed out or was cancelled           |
| `base_audit_job`        | The job is absent, not unique, skipped or of another run        |
| `base_audit_steps`      | An audit step is absent, renamed or did not succeed             |
| `base_audit_unreadable` | GitHub did not answer, or the answer is incomplete or ambiguous |

The steps are recognised by name, so the line cannot show that an audit step still does its
work. Independent review of the workflow covers that. The [rule for main](../delivery/merge-queue.md#jobs)
also applies after the last read. A later rerun may change the audit result after G has
finished. The audit of the newly merged commit remains necessary.

### One repair on a failed or missing audit

The exception is inactive. It needs the required stage, the owner's numeric account ID in
`QUEUE_REPAIR_OWNER` and a protected `base-audit-repair` environment with that account as
its sole required reviewer. Limit deployments to main. No environment is used in queue-gate.

For a repair with a full plan, copy the repair line from P into
[Approve a base audit repair](../../.github/workflows/queue-repair.yml) on main while V runs.
Check the repository ID, base, pull request, head, group, queue run and attempt before
approving the deployment. G rebuilds that line from the successful pinned result. It
requires one matching successful first attempt on the base, the owner's recorded review
of the same environment and the same open pull request head. A late click cannot reopen a
refusal. Another group or attempt needs a new approval. A tool repair that skips V cannot
use this path. Pending, unreadable or incomplete evidence remains blocking.

The approval applies only to the failed or missing audit. The resulting commit needs its
own push audit. Keep other submissions stopped until it passes.

## The enforcing paths behind `ci-gate`

The [enforcing list](../../scripts/queue-gate/v5/enforcing.ts) identifies the tools
that decide which changes pass. The classifier uses the trusted list to keep edits to
these tools separate from product work. Otherwise a candidate could weaken the checks
that decide its own admission.

## History, retention and evidence import

Use the [published records](published-records.md) for review and team evidence.
The gate uses the prior group's snapshot of record tips to check for a missing or rewound
store. Verification belongs to the current group. Its predecessor supplies no test
results, plans or case counts. Read the PR and its Actions runs for the change history.

## Claim case map

The [independent cases](../../scripts/test/queue-gate-v5-gegenprobe.test.ts) cover
the subject, successor and repair boundary. The [workflow tests](../../scripts/test/queue-gate-v5-workflow.test.ts)
exercise the installed jobs. The [submit cases](../../scripts/test/queue-gate-submit.test.ts)
distinguish a required run from a similarly named check.

## The count

Record elapsed delivery time from ready for review to merge. Count retries and runner
time separately. A run can consume many runner minutes while parts run concurrently.
