# Package delivery

<!-- prettier-ignore -->
| ID | Requirement | Priority | Release and phase | Acceptance | Architecture |
| --- | --- | --- | --- | --- | --- |
| REQ-SHIP-001 | Start a registered delivery package only with its contract on main and register state READY. A fix or small order without a package ID starts with a new package head under REQ-DEFINE-005. | Must | V1 · P5 | Replay a registered start without READY and check the refusal reason. A fix without a register row starts. | [0014](../architecture/adr/0014-configuration-and-procedure-pack.md) |
| REQ-SHIP-002 | Provide BUILD, REVIEW, visual acceptance where required, GATE and MERGE steps. Start review and verification as soon as the candidate exists. | Must | V1 · P5 | Replay SHIP on each client. | [0014](../architecture/adr/0014-configuration-and-procedure-pack.md) |
| REQ-SHIP-003 | The implementer must work in a separate worktree. Reviewers start fresh, read-only and without author context. | Must | V1 · P5 | Replay a review brief without author history and check its readable scope under claim 5. | [0014](../architecture/adr/0014-configuration-and-procedure-pack.md) |
| REQ-SHIP-004 | Delivery runs must survive interruption, including partial start, resumption and confirmed STOP. Start a replacement only after confirmed STOP. Depends on Client and Execution. | Must | V1 · P5 | Claim 15. | [0003](../architecture/adr/0003-client-and-execution-adapters.md) |
| REQ-SHIP-005 | If a delivery's own merge breaks main, fix or revert within limits.mainRed. Until recovery only the fix may merge. | Should | V1 · P5 | Inspect the rendered text rule. | [0014](../architecture/adr/0014-configuration-and-procedure-pack.md) |
