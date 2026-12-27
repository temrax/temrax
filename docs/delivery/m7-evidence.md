For maintainers of Temrax. You do not need this page to use it.

# Evidence for server verification and the queue gate

Both controls are required in the [stage plan](self-hosting.md#stage-plan). The count before
the stage change covered five deliveries plus targeted refusal cases. See the
[stage decision](https://github.com/temrax/temrax/pull/312) and
[live queue observations](https://github.com/temrax/temrax/blob/d6bd091f0c4c14e92a9c09e8227c491426627009/docs/delivery/m7-evidence.md#live-evidence-obtained-for-m710).

## What protects a delivery

- The [workflow counter-test](../../scripts/test/queue-gate-v5-workflow.test.ts) mutates job
  permissions, the workflow source and the evidence hand-off. The real workflow must satisfy
  the independent checks.
- The [queue oracle](../../packages/gate/test/queue-run-gegenprobe.test.ts) checks the subject,
  the published records and the reasons that stop a merge. The
  [evidence oracle](../../packages/gate/test/verify-run-gegenprobe.test.ts) checks the execution
  receipts against the trusted plan.
- The [repair counter-test](../../scripts/test/queue-gate-v5-gegenprobe.test.ts) distinguishes a
  bounded single-user repair from a product change. The required workflow and CI still run.

## Time to merge

The [first delivery after the raise](https://github.com/temrax/temrax/pull/326) and the next
four merged deliveries ([327](https://github.com/temrax/temrax/pull/327),
[331](https://github.com/temrax/temrax/pull/331), [333](https://github.com/temrax/temrax/pull/333)
and [329](https://github.com/temrax/temrax/pull/329)) had a median of 12 minutes 45 seconds
from ready to merge. The measurements include a second queue attempt for 333. Each pull
request records its runner time.

## Limits

The [team exercise](https://github.com/temrax/temrax/blob/d6bd091f0c4c14e92a9c09e8227c491426627009/docs/delivery/m7-evidence.md#two-developers-on-github) demonstrated a refusal and
a void result. A live team landing remains open. Separate-session approval needs independent
traces. The receipt oracle has an open case for the order of two simultaneous refusals.
Both readings stop the merge.

[Earlier evidence and tables in Git](https://github.com/temrax/temrax/blob/d6bd091f0c4c14e92a9c09e8227c491426627009/docs/delivery/m7-evidence.md)
