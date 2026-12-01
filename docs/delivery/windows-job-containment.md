# Windows job containment

The Windows adapter in `packages/supervisor/src/windows` exposes `start(slot, command)`,
`inspect(ticket)` and `cancel(ticket)`. The caller supplies a stable slot in a user-private state
directory, an absolute executable, working directory and argument vector. A ticket binds the slot
to one generation. The checkout monitor owns scheduling. Each active generation has a disposable
native keeper that survives the calling Node process and exits after recording the end.

**Admission and recovery.** An exclusive directory creation reserves the first generation or the
one successor of a confirmed generation. Concurrent starts contend for the same reservation.
An interrupted reservation stays occupied. State lives on a local filesystem under the user's
access controls. The keeper alone publishes complete records by atomic rename. A fresh monitor
reads the original generation, root PID and Windows creation time. Cancellation creates an
idempotent request for that generation alone. The keeper acts on its retained job handle.
A missing keeper, unreadable record or stale ticket cannot authorize a replacement. The caller
must preserve the slot across restarts. Host administrators and hostile code with the same user's
authority are outside this boundary.

**Launch and termination.** The keeper owns a private console, an unnamed Job Object and the read
end of a combined stdout/stderr pipe. It creates the root in a new console process group with
`CreateProcessW`. A startup job list assigns the root at creation. The inherited handle list
contains only standard input and the output writer. The job has kill-on-last-handle-close and
both breakaway permissions disabled. Descendants stay members across reparenting and console
detachment. An incompatible enclosing job or unsupported launch fails closed. Brokered work
started by an unrelated service is outside the process tree.

The keeper closes its writer immediately, drains bytes to the generation's output file, and
queries the job's active process count. Cancellation calls `TerminateJobObject`. For both natural
and requested stops, only zero active members and observed EOF after successful output drain
permit the keeper to publish the terminal receipt for this generation. Until then the slot is
occupied. Losing the keeper closes its job handle and leaves an unconfirmed generation if its
receipt is missing. A vanished PID, timeout or successful cancellation call cannot create a receipt.

**Distribution and evidence.** The JavaScript distribution embeds newly written C# source. On
Windows the adapter compiles it with the inbox 64-bit .NET Framework compiler in private local
storage. Initial compilation adds launch latency. A missing compiler or compilation error returns
a setup failure before workload launch. No binary ships. The existing Windows proof job also runs
the adapter against the OS process-table and console witnesses, checking both sides of group
isolation, tree cancellation, pipe completion and identity across separate monitor processes.
