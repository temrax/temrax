# Known failures by test case

[REQ-VERIFY-012](../requirements/verify.md) needs case identities across the stack boundary.
Suppose two cases in one file exchange outcomes. The step ID and file counts stay the same.
The report digest binds the bytes but cannot tell verify which case recovered and which just
failed. The [evidence table](../delivery/verify-evidence.md) distinguishes the scheduling
tests from the end-to-end aggregate and refresh test.

## How runners name cases

The runners interpret cases before returning file totals. Each has a different limit on what
can be identified exactly.

| Runner     | Identity available inside the runner                                  | Limit                                                                                                  |
| ---------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Node       | Member path, enclosing JUnit suites and case name                     | No listing before execution. A failed file entry can count as a failure without naming any test.       |
| pytest     | Collected node ID including parameters                                | The runner matches JUnit entries to the listing and can fold a failed call and teardown into one case. |
| Vitest     | Member path and full title across the listing, JUnit and JSON results | Titles can repeat. A load failure can appear only in JUnit.                                            |
| Playwright | Member path, title path and project                                   | A project can repeat a case. Image digests cover only capture obligations.                             |

In [stack protocol v1](verify-contracts.md#stack-adapter-protocol-temrax-stack-version-1),
`inventory` returns counts per file and `evidence` adds failure counts, step totals and capture
data. Parsing a stored report again in verify would lose the runner's listing and companion
output checks.

## Exact inventory and evidence

Only inventory and evidence use v2 for case detail. Ordinary requests and responses stay on v1.
The request selects the version so an older caller never receives a new response shape.
Keep the operation, tree, request digest, step and member checks.

- For `evidence`, bind the request to the SHA-256 of the report bytes stored for that attempt.
  The adapter checks the bytes it reads. Return each file's case IDs with their individual
  outcomes (`passed`, `failed`, `skipped`). Failures alone cannot distinguish a pass from a skip.
  Check uniqueness and reconcile all rows with file and step counts.
- For a pre-merge omission, `inventory` also needs the same IDs on a `listed` file, without
  outcomes. Only an exact match of a step's complete, nonempty case set to approved failures
  permits treating the whole step as known failing. A mixed step or a `not_listable` step
  has no such proof. A criterion, consumer, risk or changed test still forces the step to run.

The runner supplies a stable ID within the member, retaining suite, parameter and project
distinctions where applicable. A missing name, ambiguous mapping or duplicate without a stable
discriminator makes exact detail unavailable. Never invent an ID from report order. Refuse
inexact evidence for list use. Ordinary verification without a list keeps its existing path.

## Approval and refresh

The local CLI keeps an immutable `known-failing` v1 record addressed by digest in trusted storage,
scoped to the repository and separate from the published plan approvals because existing readers reject the entire store
on an unknown kind. Bind the full base commit ID, a sorted unique set of (step ID, member path,
case ID) triples and the approving account in the same record. Take the writer from the VCS
adapter. At approval and use, require [a listed person](bot-accounts.md) under the base
configuration. Refuse a malformed record, unknown version, different run base, unlisted account or unsubstantiated case with a structured
reason. A candidate file or a bare step ID cannot authorize an omission.

Pass `--known-failing <digest>` to `verify run` or `verify aggregate` to select a record. The
CLI uses the same inventory for growth checks and case matching. This path disables receipt
reuse and retries. Fixed steps and mandatory groups also run. A broad decision on an
unprotected group can allow omission. The CLI's own approval path conservatively marks
nonmandatory runs as affected.

An [aggregate run](verify-aggregate.md) executes without omissions. With `--refresh-known-failing`,
the CLI uses fresh, checked case outcomes to propose a replacement for the commit actually tested, which will be the base
of a later run. The evidence digest binds the recorded result, attempt records,
report digests, case outcomes and exact set. The terminal shows the record for explicit
consent before storage. Select the returned digest on a later run. Older records stay
immutable. This local path does not publish a list to CI or the merge queue. If execution stops on
red, only the observed cases can inform the proposal. Never infer recovery for the remaining
steps or advance the green marker on that run.

Report a matching failure as `expected` in the CLI while keeping it failed in counts, receipts
and the verdict. Report a listed case that passes so it can be removed. A skipped or unseen
case supplies no proof of recovery. In the two-case example, the newly failing sibling remains
an ordinary failure and the run stays red.
