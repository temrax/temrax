For maintainers of Temrax. You do not need this page to use it.

# Self-hosting Temrax

Temrax runs its own delivery tools from a clean checkout of a known commit. The protected
base chooses the tools, the review paths and the stages. A pull request cannot choose how it
will be judged.

## Stage plan

[`delivery.stages`](../../temrax.config.json) records the stage, date and evidence for each
component. Both raising and lowering a protection require an owner decision and a separate rule
pull request. See [the stage model](../architecture/adr/0016-self-hosting-and-stages.md).

The hooks and CI protect the repository. The router is required when the paths at the base
call for review. Server verification and the queue gate are required. The standalone gate,
standalone review, slot observation and delivery measurements report their results separately.

## The pin

[`temrax.pin.json`](../../temrax.pin.json) names the full commit of the tool. Version 2 has
two fields, `schemaVersion` and `commit`. The commit must be on the first-parent history of
`main`. This keeps a change from validating its own replacement. The pin needs no tag.

Use a separate clone outside the development tree. Fetch `main`, check out that commit
detached and run `pnpm install --frozen-lockfile` in the clone. On Windows also run
`node scripts/keeper-runtime.ts install` there. Leave the clone clean. A tool with a different
commit or a local change cannot review or submit the delivery.

To move the pin, select a tested first-parent commit with a green audit. Submit the change as
a rule pull request using the existing tool. Install the new tool after the merge. See
[tool selection](../design/self-hosting-pin.md) and [repair](recovery.md).

## One delivery

1. [Claim a package](contract-heads.md#claiming-a-package) in a draft pull request.
   In single-user mode the gate uses repository scope with no contract file.
   A team chooses an authorized [contract head](contract-heads.md).
   For paths in the base’s `qa.required`, run the pinned [QA command](../../packages/cli/README.md#temrax-qa)
   in the draft checkout before building. It plans checks from the merge base and the order.
   Keep the order current and use the plan’s expected values as the test oracle.
   Until after the launch on 5 January 2027, `qa.required` is empty in this repository and
   independent review remains required for every path in `review.required`.
2. Work in a separate worktree. Test the change and a case that must be refused. Read
   `review.required` at the base against the changed paths. Run a pinned review only when
   required. Each review must cover the base and head being submitted.
3. Push the tested head and mark the pull request ready. Wait for both admission checks
   (`ci-gate` and the required `queue-gate` workflow) at that head.
4. From the clean checkout on `main`, submit the head through the launcher.

```sh
node scripts/pinned-gate.ts --repository <main-checkout> --tool <tool-clone> \
  --pull-request <number> --expected-head <full-head-commit>
```

The launcher checks the preliminary judgement, publishes the checked records and queues only
the named head. In single-user mode the planner selects the complete work on the group commit.
Only team submissions pass `--contract` and use `verify confirm` before submission.
No single-user confirmation or exclusion is accepted.

Watch the [merge group](merge-queue.md#events) directly. The planner reads the trusted base,
verification runs the selected work, and the gate judges the evidence for the same group.
Every gate reason blocks an ordinary delivery. A drop needs diagnosis before resubmission.
After landing, check [the main audit](merge-queue.md#jobs). If a merge breaks it, only the
repair may land until the audit passes. Fix or revert within 60 minutes.

## What needs review

The base's [path list](../../temrax.config.json) selects the files that enforce these checks.

| Area                                | Damage a missed defect can cause                                       |
| ----------------------------------- | ---------------------------------------------------------------------- |
| Supervision and slots               | A replacement runs while its predecessor still owns the work.          |
| Router confinement and data release | A job reads outside its workspace or sends unreleased files.           |
| Schema readers                      | Malformed input is accepted as evidence.                               |
| Review, verification and landing    | A missing verdict or a result for a different tree authorizes a merge. |
| Hooks and required checks           | A blocked text is published or a required check is skipped.            |

A path ending in `/` covers the whole directory. Other entries match one file.
When a check moves, move its entry with it. Routine command output, tests, documentation
and the pin record alone go through CI and verification.

## Running a pinned review

Use the launcher from the clean checkout on `main`. Put the English request and the fresh
output directory outside both checkouts. Choose the author family and reviewer executable
for the configured route.

```sh
node scripts/pinned-review.ts --repository <main-checkout> --tool <tool-clone> \
  --author <author-client> --author-model <author-profile-model> \
  --base <full-base-commit> --candidate <full-head-commit> \
  --pull-request <number> --prompt-file <request> --out <new-directory>
```

The [starter](../design/review-starter.md#the-role) uses the first eligible reviewer at
the base. Add `--profile <id>` to select one eligible profile without fallback. Supply
`--claude <file>` for an Anthropic reviewer. An OpenAI reviewer can use `--codex <file>`
on Windows. Omit both for a Google reviewer. Add `--check` to check the same authors and
profile against the stored verdict without a model call.

A refused or incomplete run gives no verdict. Fix blockers and majors. A single follow-up may examine those
fixes. Leave minors open and list them in the pull request. Protective changes need a current QA plan and independent expected values.

## Cost bound from reported usage

The default budget policy stops an attempt that would exceed the limit. This project warns when reported API spending exceeds USD 10 per job. This setting
keeps the answer and leaves the other limits in force. An unknown price still blocks the
paid attempt. QA uses the same route and subscription fallback as other jobs. Report API-equivalent cost
separately from the actual charge, which may be unknown. The [router documentation](../../packages/router/README.md#limits-and-budgets)
describes which usage values are available and how the bound works.

## The observer in own use

The [observer](../../packages/cli/README.md#temrax-observe) collects selected records after
delivery. It records gaps when data is missing. A gap cannot change a gate decision. Keep
reports outside the development tree.

## Slots in own use

Reviews take a load slot so that simultaneous jobs cannot contend for the same supervisor
directory. Verification has its own slot state. See [slot evidence](slots-evidence.md).

## Verify in own use

The [queue workflow](../design/queue-gate.md) separates trusted planning, candidate execution
and trusted judgement. A missing group or a receipt from another run cannot make verification
green. See [verification](../design/verify-command.md) for local operations.
