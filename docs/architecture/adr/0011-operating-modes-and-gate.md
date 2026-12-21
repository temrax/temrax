# 0011 Operating modes and merge gate

## Status

The owner confirmed the principles in 1, 2, 8 and 9, the gate rollout, the single-family mode and the machine account. The details establish the operating design.

## Context

Single-user projects and small teams share a verification core. Teams also need an independent decision on the tree that will actually merge.

## Decision

1. Use one codebase with single-user and team modes. Team mode has a server gate in version 1. Each preset sets every switch. Overrides must preserve the mode's guarantees. Team mode requires an effective server gate loaded from protected configuration. No switch can disable it.
2. `temrax gate` is the merge path from the first product version. Require green verification on the same tree (`--check --execution-plan`), required verdicts with valid content keys for the merge tree under each role's family policy and any required acceptance. Only evidence validity follows content. Bind each publication to the current base, expected head and verified merge tree (REQ-GATE-011 and REQ-GATE-017). If any changes, refuse the old decision even when all evidence still counts. For Temrax development the gate observes after acceptance and becomes required after qualification. Version 1 includes a declared single-family mode for users with only one model family. The user must set it explicitly in configuration. It must never be enabled implicitly. A different model of the same family as all authors then performs the first code review. Mark the weakened guarantee as “same-family review” in the gate result, report and published guarantee table. Without that setting, an assignment lacking an independent family stays blocked. Temrax development keeps cross-family review.
3. Only deterministic work runs on the server, including the gate, aggregate run and observer collector. API reviews are an optional later extension.
4. Single-user mode runs the gate locally. In team mode the same check is required on the server and local verification is preliminary.
5. Use one `verify` command on host and CI. The server independently plans for the expected base, PR heads, actual merge tree and all included package contracts. The architect confirms the server plan scaffold. An unbound green run does not count.
6. A team's plan approval is a separate bound record independent of the implementer's session. Fixed obligations, risk classes and unknown mappings cannot be deselected. The server determines `uncovered`.
7. If the queue forms a different tree, recompute its scaffold there. Carry confirmation forward only if groups, members, fixed obligations, contract set and profile match and the new base changes have no test impact. Otherwise invalidate the binding.
8. Version 1 accepts the developer's attestation in an immutable verdict. The gate reconstructs the role's content key in the same repository, checks current policy and cites the original records it counts. Do not write a transfer record.

   - For both sides, include the path, mode and blob ID of every changed unit the role must judge, including withheld units. Include tests and documentation only when the role judges them. Track direct imports separately from incidental context. Include those dependencies, the view rule digest, contract head digest and profile. Keep commit IDs, PR number and package name as history.
   - An unchanged key survives a new head if base movement affects neither judged paths nor dependencies. Reapply the current base's required lists, round limits and family policy. Combine all author declarations for the key. Reject a family conflict or a newer overlapping non-green result for that role, even after reverting the change.
   - Record the producing tool revision on every record. A pin change affecting protection must decide compatibility with older evidence. Reconstruct a missing legacy key from the recorded base and head or require fresh evidence. Uncertainty never grants credit.
   - Initially count verdicts only within their original pull request. Any later extension must retain all checks, require the same acting account in teams and, after a split, match the final state of every path in the original view.

9. Each repository has a list of approver accounts. Only an approver can supply the owner decision, acceptance or risk acceptance.
10. In team mode `temrax doctor` checks that the required check is effective, direct publication past the gate is blocked, and the queue or substitute is configured. Treat a missing condition as an error.

## Consequences

The gate follows verification and gains a server mode and CI job. A threshold recommends aggregate verification. Team execution needs a protected standing authorization. Version 1 tests concurrent deliveries on GitHub with an agent-operated organization machine account as the second party. The owner retains the approver list.

Delivery packages settle switches, record fields, deputy and second-review rules, and issue- or PR-based registers. Check permissions for writing check runs. API reviews in CI and server-initiated architect wake-up remain future options.
