# VCS and CI adapters

<!-- prettier-ignore -->
| ID | Requirement | Priority | Release and phase | Acceptance | Architecture |
| --- | --- | --- | --- | --- | --- |
| REQ-VCS-001 | Provide separate, independently configurable VCS and CI interfaces. | Must | V1 · V, TM | Test vcs-github with ci-none. | [0012](../architecture/adr/0012-vcs-and-ci-adapters.md) |
| REQ-VCS-002 | Ship GitHub with GitHub Actions and vcs-local in version 1. | Must | V1 | Run the team case on GitHub and replay against vcs-local. | [0012](../architecture/adr/0012-vcs-and-ci-adapters.md) |
| REQ-VCS-003 | Provide GitLab and Bitbucket adapters with their CI providers without redesigning the interfaces. | Should | After V1 | When delivered, exercise claim 12 on the new adapter without changing vcs or ci. | [0012](../architecture/adr/0012-vcs-and-ci-adapters.md) |
| REQ-VCS-004 | Complete both interfaces, their capability matrix and the independent serialization path in version 1. Test them at the bench without a queue. | Must | V1 · TM | Claim 12 without a queue under REQ-GATE-017. | [0012](../architecture/adr/0012-vcs-and-ci-adapters.md) |
| REQ-VCS-005 | Maintain a capability matrix per platform for queue, required check, check status with commit ID, draft status and code-owner approval. The doctor command checks it against configuration. | Must | V1 · TM | Probe a missing capability and expect a fallback or blocked. | [0012](../architecture/adr/0012-vcs-and-ci-adapters.md) |
| REQ-VCS-006 | Implement vcs-local as a bare repository with a pull request represented by a file and a merge performed by a command. | Must | V1 · V | Provide mechanics-foundation evidence. | [0012](../architecture/adr/0012-vcs-and-ci-adapters.md) |
| REQ-VCS-007 | The marker store must support read and compareAndSet. Default to a Git ref with a configurable name. | Must | V1 · P4 | Test concurrent compareAndSet operations. | [0008](../architecture/adr/0008-persistence-and-state.md) |
| REQ-VCS-008 | The CI adapter must support dispatch, results, artifacts and concurrency. Expose runners, shards and services as template variables. | Should | V1 · P4 | Test dispatch and collection against a stub. | [0012](../architecture/adr/0012-vcs-and-ci-adapters.md) |
