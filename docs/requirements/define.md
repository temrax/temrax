# Contract definition

<!-- prettier-ignore -->
| ID | Requirement | Priority | Release and phase | Acceptance | Architecture |
| --- | --- | --- | --- | --- | --- |
| REQ-DEFINE-001 | Use one contract per delivery package with a scaffold covering order, risk tags, declared surfaces and criteria, subject to contract.wordLimits. | Must | V1 · P5 | Replay an overlong contract and a missing field and expect failure. | [0014](../architecture/adr/0014-configuration-and-procedure-pack.md) |
| REQ-DEFINE-002 | A separate QA role must write the test plan. Derive expected values independently of the result under test. | Must | V1 · P5 | In a DEFINE replay check that the plan comes from the QA role's context. Independence of expected values is a text rule. | [0014](../architecture/adr/0014-configuration-and-procedure-pack.md) |
| REQ-DEFINE-003 | Technically restrict DEFINE authors and QA writers to Markdown in configured directories. Depends on Client. | Must | V1 · P5 | Replay an out-of-list write and expect refusal under REQ-CORE-013. | [0003](../architecture/adr/0003-client-and-execution-adapters.md) |
| REQ-DEFINE-004 | DEFINE must never start SHIP and must have exactly one review per contract. | Must | V1 · P5 | Replay DEFINE and verify it ends without starting delivery. | [0014](../architecture/adr/0014-configuration-and-procedure-pack.md) |
| REQ-DEFINE-005 | Provide a project-overridable procedure rule specifying when DEFINE is required and when a fresh package head suffices for a small order or fix. | Should | V1 · P5 | Inspect the rendered text rule. | [0014](../architecture/adr/0014-configuration-and-procedure-pack.md) |
| REQ-DEFINE-006 | A material contract change after merge requires an amendment with its own pull request and review. | Should | V1 · P5 | Replay a task requiring an amendment. | [0014](../architecture/adr/0014-configuration-and-procedure-pack.md) |
