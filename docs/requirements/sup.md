# Process supervision

<!-- prettier-ignore -->
| ID | Requirement | Priority | Release and phase | Acceptance | Architecture |
| --- | --- | --- | --- | --- | --- |
| REQ-SUP-001 | Provide separate supervision for Windows, Linux, macOS and WSL, and run the Linux supervision inside Linux containers, including launch in a new group, identity, tree cancellation, confirmed end and reap. | Must | V1 · P1 | Claim 9 for each target environment of record 0017 with the evidence it names there. A container launcher follows REQ-ROUTER-020. | [0007](../architecture/adr/0007-job-lifecycle-and-supervision.md), [0017](../architecture/adr/0017-platform-scope-and-installation.md) |
| REQ-SUP-002 | Confirm the end only after all processes inheriting the pipes have ended. Otherwise report unconfirmed and block replacement starts. | Must | V1 · P1 | Claim 9, grandchild, orphan and unconfirmed end. | [0007](../architecture/adr/0007-job-lifecycle-and-supervision.md) |
| REQ-SUP-003 | For long runs start a supervisor on demand as sole owner per checkout. Persist per-job state on disk, detach from the client and exit with the last job. | Must | V1 · P1 | Claim 9, supervisor restart. Test that a second supervisor cannot start and the supervisor outlives the client and exits with the last job. | [0007](../architecture/adr/0007-job-lifecycle-and-supervision.md) |
| REQ-SUP-004 | Windows supervision must work without PowerShell. | Must | V1 · V | Before P1 provide Windows evidence of launch, cancellation with grandchild and orphan, confirmed end and identity after restart. | [0007](../architecture/adr/0007-job-lifecycle-and-supervision.md) |
| REQ-SUP-005 | Give every job a time limit. Parameterize slot count, lanes, acquisition deadline, runtime reporting and job cancellation separately. | Should | V1 · P1, P3 | Test that a job exceeding its deadline reaches confirmed end. | [0007](../architecture/adr/0007-job-lifecycle-and-supervision.md) |
