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

**Containment.** Create a fresh, request-specific named Job Object in the local session. Refuse
a name collision. The helper owns the only long-lived job handle, sets kill-on-close and
associates the completion port while the job is empty. Create the root suspended in a new
console group with job assignment applied at creation. Record its PID and creation time before
resume. Only the intended standard I/O handles are inherited. Close the helper's pipe writer.
Ordinary descendants stay in the job, including those with their own console. Use nesting inside
an existing execution job and refuse incompatible nesting. No process requests breakaway.

**Observe and cancel.** The job file and request-specific cancellation marker form the local
filesystem channel. A fresh supervisor verifies the helper's recorded identity, reads the same
job and can request whole-job termination. The helper drains output even after a storage error.
Record normal completion only after the job's completion port delivers
`JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO` and the output reader observes EOF. A missing notification,
read failure or outstanding writer leaves completion unconfirmed. Persist the receipt atomically.

**Helper loss.** After proving helper death, reap opens the recorded job name for query, closing
any probe handle immediately. Windows terminates members on final handle close. For a recorded
root, confirm crash cleanup only when Windows reports the exact name absent and the recorded
PID/birth pair gone. Distinguish this result from ordinary completion with observed EOF and exit
code. This inference covers pipe inheritance within the job. Access errors, a surviving identity,
missing root evidence after launch intent, or a reservation without a bound helper remain unknown.
A proven pre-launch failure may retire its reservation. Each replacement requires terminal evidence.

**Delivery and proof.** Ship C# source embedded in JavaScript. Cold start needs the inbox x64
.NET compiler and compilation time. Missing compiler or setup failure refuses launch. Exercise
separate group start, cancellation through the orphan, confirmed end with a held-writer refusal,
and identity across two supervisor lifetimes on local and hosted Windows. Use OS witnesses
independent of the adapter, including helper loss and a lost start reply.
