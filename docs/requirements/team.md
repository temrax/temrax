# Operating modes

<!-- prettier-ignore -->
| ID | Requirement | Priority | Release and phase | Acceptance | Architecture |
| --- | --- | --- | --- | --- | --- |
| REQ-TEAM-001 | Use one codebase with single-user and team presets that set every operating-mode switch. | Must | V1 | Test operation.mode for gate, CI, slots, observer, router key storage, register and approvers. | [0011](../architecture/adr/0011-operating-modes-and-gate.md) |
| REQ-TEAM-002 | Overrides must preserve mode guarantees. Team mode requires an effective server gate from protected configuration that no switch can disable. | Must | V1 · TM | Claim 12. Test rejection of team mode with a local gate. | [0011](../architecture/adr/0011-operating-modes-and-gate.md) |
| REQ-TEAM-003 | In team mode doctor must report an error for an ineffective required check, direct publication outside the gate, or absence of both queue and alternative merge path. | Must | V1 · TM | Claim 12, ineffective required check. | [0011](../architecture/adr/0011-operating-modes-and-gate.md) |
| REQ-TEAM-004 | In team mode record the person from the VCS account in attestations, acceptances, claims and the journal. | Must | V1 · TM | Test rejection of a record without an account. | [0011](../architecture/adr/0011-operating-modes-and-gate.md) |
| REQ-TEAM-005 | Keep all server verification inputs in the repository, refs, pull requests and CI results. Give each host state an owner, a resumption path and a replaceable destination. | Must | V1 · TM | Supply the host-state table. Run team cases without access to other hosts. | [0008](../architecture/adr/0008-persistence-and-state.md) |
| REQ-TEAM-006 | Set the project effect level for verification plan, review verdict and gate to observing or required. Preserve team-mode guarantees. Data release, schema validation, checker provenance and observer isolation always apply. | Should | V1 | Reject a team gate set to observing. Verify that claim 5 still passes with an observing gate. | [0016](../architecture/adr/0016-self-hosting-and-stages.md) |
