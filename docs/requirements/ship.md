# Package delivery

<!-- prettier-ignore -->
| ID | Requirement | Priority | Release and phase | Acceptance | Architecture |
| --- | --- | --- | --- | --- | --- |
| REQ-SHIP-001 | Start with the claimed draft under REQ-PROC-012. In team mode, bind the package to its authorized contract. | Must | V1 · P5, TM | Deliver one single-user change from a draft alone. Refuse a team change without its authorized contract. | [0014](../architecture/adr/0014-configuration-and-procedure-pack.md) |
| REQ-SHIP-002 | Build and test the change. Obtain only required reviews and acceptances. Submit the verified change through the gate. | Must | V1 · P5 | Follow a ready change through the gate and inspect the commit that lands. | [0014](../architecture/adr/0014-configuration-and-procedure-pack.md) |
| REQ-SHIP-003 | The implementer must work in a separate worktree. Reviewers start fresh, read-only and without author context. | Must | V1 · P5 | Replay a review brief without author history and check its readable scope under claim 5. | [0014](../architecture/adr/0014-configuration-and-procedure-pack.md) |
| REQ-SHIP-004 | For a routed worker, record partial starts and support resumption and confirmed stop. Wait for a confirmed end before replacing the worker. | Must | V1 · P5 | Claim 15. Interrupt a routed job and check its next start. | [0003](../architecture/adr/0003-client-and-execution-adapters.md) |
| REQ-SHIP-005 | If a delivery breaks main, restrict merges to the repair and fix or revert within the project's deadline. | Should | V1 · P5 | Compare the audit failure and repair times. Check what merged between them. | [0014](../architecture/adr/0014-configuration-and-procedure-pack.md) |
