# Client adapters

<!-- prettier-ignore -->
| ID | Requirement | Priority | Release and phase | Acceptance | Architecture |
| --- | --- | --- | --- | --- | --- |
| REQ-CLIENT-001 | Support the stock CLI clients through project instructions and the Temrax CLI. Record the client version as an attribute. | Must | V1 · P5 | Run a first delivery from Codex and Claude Code. Report other clients separately. | [0003](../architecture/adr/0003-client-and-execution-adapters.md) |
| REQ-CLIENT-002 | Let `temrax init` install the shared instructions and the client import and restrictions without overwriting project files. | Must | V1 · P5 | Read the files before and after two initializations. | [0003](../architecture/adr/0003-client-and-execution-adapters.md) |
| REQ-CLIENT-003 | Withdrawn. Record missing capabilities in the client run instead of generating a substitute. | Withdrawn | Withdrawn | The identifier remains reserved. | [0003](../architecture/adr/0003-client-and-execution-adapters.md) |
| REQ-CLIENT-004 | Qualify only the surface used in the run. | Must | V1 · P5 | Record the client, surface, version, observed result and gaps. | [0003](../architecture/adr/0003-client-and-execution-adapters.md) |
| REQ-CLIENT-005 | Version 1 must work without a patched Codex core. Disclose rule-based end of turn as a weaker guarantee. | Must | V1 · P5 | Check its marking in the matrix and guarantee table under REQ-DIST-013. | [0003](../architecture/adr/0003-client-and-execution-adapters.md), [0010](../architecture/adr/0010-distribution-and-packaging.md) |
| REQ-CLIENT-006 | For routed work record the assignment, job, delivery, continuation and confirmed end across interruptions. | Must | V1 · P5 | Trace the same job through an interruption and a safe restart. | [0003](../architecture/adr/0003-client-and-execution-adapters.md) |
| REQ-CLIENT-007 | Confine routed read-only agents to their permitted tools and view. | Must | V1 · P5 | Prove that an unauthorized read or write is refused and an authorized read succeeds. | [0003](../architecture/adr/0003-client-and-execution-adapters.md) |
| REQ-CLIENT-008 | Execution adapters must declare read/write capability, work location, provider session and confirmed-end capability. | Must | V1 · P1 | Test that a writing job cannot start on an adapter lacking confirmed end. | [0003](../architecture/adr/0003-client-and-execution-adapters.md) |
| REQ-CLIENT-009 | Derive router read profiles from `security.readProfile`. Keep project restrictions in the installed client settings. | Must | V1 · P1, P5 | Exercise the configured profile on the host and inspect the installed restrictions. | [0009](../architecture/adr/0009-security-and-trust-boundaries.md) |
| REQ-CLIENT-010 | Exclude a dedicated VS Code extension and a desktop-chat .mcpb extension from version 1. | May | Excluded from V1 | Inspect the shipped scope. | [0003](../architecture/adr/0003-client-and-execution-adapters.md) |
| REQ-CLIENT-012 | Withdrawn. The delivery procedure assigns no extra client duties for risk tags. | Withdrawn | Withdrawn | The identifier remains reserved. | [0003](../architecture/adr/0003-client-and-execution-adapters.md) |
