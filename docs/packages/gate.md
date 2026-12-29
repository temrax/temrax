For contributors and integrators reading `@temrax/gate` internals. Most users install [`temrax`](../../packages/cli/README.md).

# Merge gate

`@temrax/gate` decides whether a delivery may merge. This version holds its core: what the gate
requires, and whether what it received meets it. It reads no files, starts no process and writes
nothing. The design note is [`docs/design/gate.md`](../design/gate.md).

## The required set

`deriveRequired({ contract, config, changed })` derives the required assignments and acceptances
from three inputs only:

- `contract`: the delivery's contract head, used only when its contract store authorizes it as a
  version-2 head (risk tags and declared surfaces);
- `config`: the effective configuration of the base, never of the candidate (`review.required`,
  `review.second`);
- `changed`: the sorted paths the merge changes on the base.

Received verdicts, results and acceptances never change the set.

## The judgement

`judgeDelivery(input, config)` judges every received record against the set: reviews by their
verdict line, QA and role results by their domain state, binding and family on records only. Its
answer holds the required set, the counted records, the bound verify result, the disclosures of a
weaker guarantee and the structured reasons. The gate is open only when there is no reason. It is
closed by default and has no switch that skips a check.

For a single-user review, the gate reads the criteria from the pull request's own history.
It uses the merge candidate to compare files. An approval stays valid after the same criteria
are reordered or the branch incorporates unrelated work from the base. A changed description,
expected value, file, state or reason requires a new review.

With a partial history the gate can still count a matching approval when no criterion is
visible. A visible criterion or a mismatched approval leaves validity unknown. Run
`git fetch --unshallow` and retry. In a workflow, fetch the complete history with
`fetch-depth: 0`. Update the gate in the workflow before sending approvals bound to criteria.
A gate running version 1.5.0 treats those approvals as stale.

`reasonCodes` lists every code a reason can carry.
