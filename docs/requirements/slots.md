# Resource slots

<!-- prettier-ignore -->
| ID | Requirement | Priority | Release and phase | Acceptance | Architecture |
| --- | --- | --- | --- | --- | --- |
| REQ-SLOTS-001 | Allocate N load slots and one exclusive window in platform-neutral Node. After a crash only reap may release a slot. | Must | V1 · P3 | Claim 10 and P3 evidence on Windows and Linux. | [0007](../architecture/adr/0007-job-lifecycle-and-supervision.md) |
| REQ-SLOTS-002 | Expose resources as adapters with lease, release, status, cancel and reap. Ship postgres-docker and none in version 1 and support replacing the backend. | Must | V1 · P3 | Add a stub resource without changing slots. | [0007](../architecture/adr/0007-job-lifecycle-and-supervision.md) |
| REQ-SLOTS-003 | End a protected run only through cancel on the slot API. | Must | V1 · P3 | Claim 10. Replay cancellation outside the slot API and expect refusal. | [0007](../architecture/adr/0007-job-lifecycle-and-supervision.md) |
| REQ-SLOTS-004 | Load slots and the exclusive window must exclude one another in both acquisition orders. | Should | V1 · P3 | Claim 10, concurrent load and exclusive acquisition. | [0007](../architecture/adr/0007-job-lifecycle-and-supervision.md) |
| REQ-SLOTS-005 | Provide the compose resource provider. | May | After V1 | The P3 delivery package decides the release. When delivered, use the test from REQ-SLOTS-002. | [0007](../architecture/adr/0007-job-lifecycle-and-supervision.md) |
