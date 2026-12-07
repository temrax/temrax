# Requirements register

Reviewed 2026-11-30.

Use these stable identifiers in delivery contracts. Each contract adopts the acceptance criteria of its assigned requirements. Preserve retired identifiers and never reassign them. Requirements without a phase apply to each package they concern. For a requirement with multiple parts, identify the part in the contract and accept each part separately. Completion requires every part due in the release.

<!-- prettier-ignore -->
| Column | Meaning |
| --- | --- |
| ID | Stable identifier. Each prefix has one table. Other cells may refer to a row by ID. |
| Requirement | Product obligation. A named dependency consumes the supplier's published interface. |
| Priority | Must protects a guarantee or release acceptance. Should belongs in the release and may move by owner decision. May is optional. Withdrawn marks a retired row with no active obligation. |
| Release and phase | Active rows give a release and phase, a starting release for recurring obligations, or an open or excluded allocation. An explicit decision in Acceptance takes precedence over an earlier open allocation. V is the pre-P1 foundation, P1–P6 are delivery phases, RG is review and gate, M6 is the sixth delivery milestone, TM is team mode and PS is the bench. |
| Acceptance | Observable evidence in the indicated phase. A test checks behavior, a mechanics replay uses independent expected states, a probe checks the environment and an end-to-end run exercises a client. Documentary evidence is a repository artifact. A claim number identifies its verification level, oracle and cases. Open assignments name the decision maker where specified. |
| Architecture | Related public decision records. A link supplies architectural context for the obligation. |

## Runtime, evidence and adapters

- [Client adapters (CLIENT)](client.md)
- [Configuration (CONFIG)](config.md)
- [Shared kernel and access (CORE)](core.md)
- [Merge governance (GATE)](gate.md)
- [Observation (OBS)](obs.md)
- [Pricing (PRICE)](price.md)
- [Review (REVIEW)](review.md)
- [Routing (ROUTER)](router.md)
- [Resource slots (SLOTS)](slots.md)
- [Stack and runner adapters (STACK)](stack.md)
- [Process supervision (SUP)](sup.md)
- [VCS and CI adapters (VCS)](vcs.md)
- [Evidence (VERIFY)](verify.md)

## Delivery, evaluation and product

- [Evaluation (BENCH)](bench.md)
- [Product and guarantees (PROD)](prod.md)
- [Security (SEC)](sec.md)
- [Operating modes (TEAM)](team.md)
- [Distribution (DIST)](dist.md)
- [Quality attributes (NFR)](nfr.md)
- [Package planning (SPEC)](spec.md)
- [Contract definition (DEFINE)](define.md)
- [Package delivery (SHIP)](ship.md)
- [Delivery procedure (PROC)](proc.md)

[Claims and case pairs](claims.md) specifies the evidence for each numbered claim.
