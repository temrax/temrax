For maintainers of Temrax. You do not need this page to use it.

# Windows job containment

The Windows adapter in `packages/supervisor` manages one native helper per job. It handles an
accidentally surviving grandchild or detached pipe writer, supervisor restart, helper crash, a
lost start reply and premature end reports. The workload uses the caller's normal token on a
single-user host. Deliberate interference by the workload or monitor, privilege separation and
multi-user operation are outside the contract.

**Start once.** The caller retains a request UUID before asking for a start. The adapter first
looks up that ID across the job history. A retry returns its ticket and state, including after
a later generation starts. Conflicting command data is refused. To claim a new generation,
publish its fully written request file exclusively at the next generation number before spawning
the helper. Concurrent claimants re-read the winner. Only the original winner spawns. Unknown
outcomes block replacement. Persist the helper PID and creation time before permitting a root.

**Containment.** Create a fresh, request-specific named Job Object in the fixed global namespace. Refuse
a name collision. The helper owns the only long-lived job handle, sets kill-on-close and
associates the completion port while the job is empty. Create the root suspended in a new
console group using `PROC_THREAD_ATTRIBUTE_JOB_LIST` to assign it at birth. Record its PID and creation time before
resume. Only the intended standard I/O handles are inherited. Close the helper's pipe writer.
Ordinary descendants stay in the job, including those with their own console. Use nesting inside
an existing execution job and refuse incompatible nesting. No process requests breakaway.

**Compiler helpers.** The Microsoft compiler leaves `vctip.exe`, which sends usage data, and
`mspdbsrv.exe`, which writes debug information, running after a build. Once the root has ended and
every remaining member of the job has one of these two names, the keeper ends them. It checks name
and membership on an open handle. While any other member runs, or one cannot be read, it ends none
and waits as before. The exit code of the root stays the result. Builds share `mspdbsrv.exe`
unless `_MSPDBSRV_ENDPOINT_` differs, so the keeper sets a new value for every job.

**Observe and cancel.** The job file and request-specific cancellation marker form the local
filesystem channel. A recovered ticket can record cancellation before helper binding. A fresh supervisor verifies the helper's recorded identity, reads the same
job and can request whole-job termination. The helper drains output even after a storage error.
Record normal completion only after the job's completion port delivers
`JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO` and the output reader observes EOF. A missing notification,
read failure or outstanding writer leaves completion unconfirmed. Persist a non-EOF read error before the helper exits. Persist the receipt atomically.

**Helper loss.** Verify helper death by PID and birth time. The process that started the helper
holds its handle and may use it to see that the helper still runs, never that it ended. A recorded
root must also be gone. The keeper owns the only lasting job handle. Its death closes that handle and
triggers kill-on-close. Cleanup checks the fixed job name. In normal use the name is
already gone (`ERROR_FILE_NOT_FOUND`). If a handle still exists, cleanup must reopen
the job, terminate remaining members and confirm zero. Other errors leave the end
unconfirmed.

`crash-cleanup` relies on kill-on-close when the job is gone. It supplies neither
a fresh zero count nor a normal exit and output receipt. A member finishing kernel
cleanup can outlive that result even though it can no longer run user code.
Assignment at birth and disabled breakaway bind ordinary descendants
to this job. Before the helper binds its identity, a dead spawner's reservation may be retired
by winning the same exclusive binding file as the helper. An already bound helper is rechecked.

**Delivery and proof.** The helper is `keeper.py`, run by the unchanged, publisher-signed
`python.exe` of the pinned CPython embeddable runtime (record 0017, amendment of 2026-12-06). The
platform package carries both; the supervisor pins every runtime file and the script by SHA-256.
The first start of a version copies exactly the pinned files once per user into the helper store
(published atomically, never rewritten); every call checks all of them and starts the store's
`python.exe` with the store's `keeper.py`, so the verified files are the started files. Each job
records the version it runs. Recovery checks the original folder, manifest and files for jobs
from 1.0.0 and 1.1.0. Only the retired compiled keeper is replaced by the current one.
An earlier release cannot answer for a job of a later one. A missing or changed runtime
refuses launch. Nothing is compiled or downloaded. Exercise
separate group start, cancellation through the orphan, confirmed end with a held-writer refusal,
and identity across two supervisor lifetimes on local and hosted Windows. Use OS witnesses
independent of the adapter. Try starting a replacement while a writer survives and after an
unknown helper loss. Verify that its executable leaves no launch marker. After a confirmed end,
verify that a replacement actually runs once. Retry a lost start reply and observe one root.
