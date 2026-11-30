# Quality attributes

<!-- prettier-ignore -->
| ID | Requirement | Priority | Release and phase | Acceptance | Architecture |
| --- | --- | --- | --- | --- | --- |
| REQ-NFR-001 | Write new code in strict TypeScript using only erasable syntax. Adopted .mjs files use allowJs and migrate under architecture record 0001, decision 8. Develop and test without a build. Require tsc --noEmit in CI and the gate. | Must | V1 · V | Supply scaffold evidence of an observed failing case for each check. | [0001](../architecture/adr/0001-language-and-runtime.md) |
| REQ-NFR-002 | Apply the repository's clean-code rules to source code. | Must | V1 | Include the question in every code review. Apply the rules immediately to new and changed code, and to unchanged adopted code at its next substantive change. | [0016](../architecture/adr/0016-self-hosting-and-stages.md) |
| REQ-NFR-003 | Plan, scaffold, recheck and merge decision must be deterministic and reproducible without a model. | Must | V1 | Run two replays and compare their protocols. | [0011](../architecture/adr/0011-operating-modes-and-gate.md) |
| REQ-NFR-004 | The core must require neither PowerShell nor WSL. Isolate platform dependencies in launchers and adapters. | Must | V1 · P3 | Provide P3 slot-case evidence on Windows and Linux. | [0007](../architecture/adr/0007-job-lifecycle-and-supervision.md) |
| REQ-NFR-007 | Report the share of delivery cost and time spent on verification runs, review, QA and gate. | Should | V1 · P2 | Check the metric against a hand-calculated delivery. | [0016](../architecture/adr/0016-self-hosting-and-stages.md) |
| REQ-NFR-008 | Parameterize time and cost targets per delivery. Treat them as guidance outside version 1 acceptance. | Should | V1 · P5 | Inspect configuration for the targets and release acceptance for their exclusion. | [0016](../architecture/adr/0016-self-hosting-and-stages.md) |
| REQ-NFR-009 | Ship version 1 with setup instructions for both operating modes. | Must | V1 · P6 | Inspect the guide and run the REQ-DIST-008 end-to-end case. | [0016](../architecture/adr/0016-self-hosting-and-stages.md) |
