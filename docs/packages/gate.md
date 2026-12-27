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

`reasonCodes` lists every code a reason can carry.
