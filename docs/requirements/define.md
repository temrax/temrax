# Contract definition

<!-- prettier-ignore -->
| ID | Requirement | Priority | Release and phase | Acceptance | Architecture |
| --- | --- | --- | --- | --- | --- |
| REQ-DEFINE-001 | Withdrawn. A single user describes the work in the pull request. Team contract requirements remain in force. | Withdrawn | Withdrawn | The identifier remains reserved. | [0014](../architecture/adr/0014-configuration-and-procedure-pack.md) |
| REQ-DEFINE-002 | A separate QA engineer plans the tests for changes in the project's harm set before the build. Each expected value is concrete, derived from the requirements, the documented public contract or an invariant, never from the implementation, and names its source. Each refusal has its expected reason and nearest permitted case. | Must | V1 · P5 | Check that the shipped role text starts with the reasoning intent and that every expected value of a QA plan names its source. | [0014](../architecture/adr/0014-configuration-and-procedure-pack.md), [0003](../architecture/adr/0003-client-and-execution-adapters.md) |
| REQ-DEFINE-003 | Withdrawn. DEFINE requires no separate writing agents. | Withdrawn | Withdrawn | The identifier remains reserved. | [0003](../architecture/adr/0003-client-and-execution-adapters.md) |
| REQ-DEFINE-004 | Withdrawn. DEFINE requires no contract review round. Required code reviews follow the base configuration. | Withdrawn | Withdrawn | The identifier remains reserved. | [0014](../architecture/adr/0014-configuration-and-procedure-pack.md) |
| REQ-DEFINE-005 | Offer DEFINE for public interfaces and protective functions. Explain the expected behavior before implementation. | Should | V1 · P5 | For a small fix, check that the draft can state the acceptance case directly. | [0014](../architecture/adr/0014-configuration-and-procedure-pack.md) |
| REQ-DEFINE-006 | Withdrawn. Changes to the single-user order stay visible in the pull request. | Withdrawn | Withdrawn | The identifier remains reserved. | [0014](../architecture/adr/0014-configuration-and-procedure-pack.md) |
