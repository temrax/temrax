# Router results for work

M1.W2 defines the record of a single worker turn (REQ-ROUTER-015, REQ-PROC-007).
The record gives the caller two answers. Did the job finish technically, including the
tool's commit step? What state did the worker report?

## Version boundary

The router writes `result.json` in version 2 for `work` alone. Its evidence is the state of
the package worktree. A review view, finding counts or a verdict would have no meaning here.
The existing dispatch path for `review`, `qa` and `role` keeps version 1, including its exact
reader `parseResult`. That reader refuses a version 2 document with `unsupported_version`.
Consumers of work use `parseWorkResult` from `@temrax/schema/work-result`. It accepts only
version 2. Neither reader infers a version from the operation or retries a refused document
under another schema.

[The version 2 schema](../../packages/schema/result-v2.schema.json) is frozen on merge
(REQ-CORE-002 through REQ-CORE-004). Each object is closed. The reader checks the 1 MiB
UTF-8 limit, JSON syntax, duplicate and reserved keys, fixed secret patterns, exact version
and numeric tokens, structure and the common Git object format of both commits. The router
checks the serialized bytes before creating a new file. This change provides no launch path,
provider permission or client qualification.

## What identifies a turn

- `job` identifies this run. A continuation gets its own job and result.
- `binding.delivery` is the delivery identifier in the same form as the observer's
  `context.delivery`. `binding.base` and `binding.head` name full commits in that repository,
  both 40 or both 64 lowercase hex digits. The base supplies the configuration. The head
  is the one observed after the tool's commit step, even when it did not advance.
  The consumer can check ancestry against the delivered head across several turns.
  The schema alone cannot prove ancestry or delivery membership.
- `worktreeClean` records whether changes remain. A failed commit leaves the actual head
  and worktree state visible.
- `conversation` is the client's opaque continuation identifier. It may be null if the
  turn stopped without one. The brief, answer and local paths have no fields here.

## Completion and refusal

Every turn records `reportState`. With a completed attempt, a conversation, a clean worktree
and no tool failure, the router reads the first line of the answer as it does for `role`.
Technical `status` is then `finished` and `reportState` can be `finished`, `owner_needed` or
`blocked`. A worker asking for a decision has completed the turn.

On a technical stop the router sets both states to `blocked` and requires a structured
`cause`. An absent or unreadable first-line state blocks the job with `state_missing`.
The attempt describes the client run, so a completed attempt can still have a blocked
job, for example if a commit hook refused the changes. A partial answer cannot authorize
completion. A refusal before any client attempt is outside this turn record.

## Attempts and costs

`route` is always `subscription-only`. The `attempts` array has exactly one member, with the
applied model and effort, channel (`codex-cli` or `agy-cli`) and outcome. Even unavailability
ends the turn. There is no second profile, billing switch or model fallback.

The attempt carries input and output token totals, the price catalog identifier and the
API-equivalent cost in USD (REQ-ROUTER-018, REQ-PRICE-002 and REQ-PRICE-003). Missing usage,
an unlisted model or an unknown price leaves the corresponding fields null. An API equivalent
requires both usage and a catalog. The subscription gives no evidence of the charge for an
individual turn, so `amountPaidUsd` is required and always null, even beside a known equivalent.

The current telemetry source reads version 1. A version 2 record gives one
`unknown_format_version` gap with no usage, cost or outcome. Attribution of work to
deliveries and deduplication with client records follow separately.
