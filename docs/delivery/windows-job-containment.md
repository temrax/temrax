# Windows job containment

**Interface.** Under `packages/supervisor/src/windows`, `start(slot, command)` takes an absolute
executable, working directory and argument vector. A ticket names one slot generation.
`inspect(ticket)` reads its state, `cancel(ticket)` records a generation-specific request and
`reap(ticket)` checks the keeper's PID and Windows creation time through the OS. A restarted Node
monitor recovers its ticket from the slot. The checkout scheduler belongs to its caller.

**Admission.** A disposable keeper runs independently of Node. It must establish independence from
any enclosing host job before admission. Use Windows-permitted breakaway where available and verify
non-membership. Refuse admission if enclosing limits retain the keeper, including kill-on-close,
denied breakaway or process quotas. Failure to create a nested workload job also fails closed.
The slot requires a local fixed volume and a current-user-owned directory with private write access.
Reject unsafe ACLs and redirected paths. Host administrators, hostile same-user code and work
created through unrelated services are outside this boundary.

The keeper stages its identity in a sibling directory and renames it into the next generation
without replacement. Only one contender wins. It publishes launch intent before calling Windows.
A dead keeper with readable identity and no intent proves no launch and permits the next generation.
After intent, lost evidence permanently blocks replacement. A failed creation permits retry only
with a keeper receipt proving zero total and active members. Flush records before same-volume
write-through rename without replacement. Ignore staging files. Only the keeper writes evidence.
The monitor owns the idempotent cancel request.

**Execution and end.** The keeper owns a private console, the sole handle to a kill-on-close Job
Object with both breakaway permissions disabled, and a combined stdout/stderr pipe. At creation
Windows assigns the root to the job and a new console process group. Only input and the output
writer are inherited. The keeper closes its writer and drains the reader concurrently. Cancellation
terminates the job. Output storage errors switch the drain to discard mode and record incomplete
output and lost bytes. A read error leaves EOF unknown. Only zero active members and observed EOF
permit a terminal receipt with root identity, exit code and output status. The keeper retains its job
handle during bounded receipt-publication retries.

A reserved, running or stop-requested generation blocks a successor. So does an unconfirmed result
with a lost witness after intent, unreadable state, or an outstanding writer. A confirmed end or
proven pre-launch failure admits one successor. Restarting Node preserves the keeper and both OS
witnesses. Losing the keeper after launch intent without a receipt leaves no automatic release.

**Distribution and proof.** Embed original C# 5 source in JavaScript. The inbox x64 .NET Framework
compiler supplies the managed Win32 interop executable. Build in private temporary storage before
reservation. Key cached builds by source and compiler version and publish atomically. First use
adds compilation time. A missing compiler or policy blocking execution is a setup failure.

On both supported Node lines, use the Windows proof job and independent console, process-identity
and writer witnesses. Exercise a detached orphan, restart, concurrent starts, interrupted admission,
stale or corrupt records, keeper loss, restrictive host jobs and output/receipt errors. Hold a writer
past the last member to isolate EOF. Attempt replacement before and after each end condition.
