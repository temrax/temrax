# Windows job containment

**Admission authority.** The deployment starts a trusted checkout host before any replaceable
monitor. That host is the launcher. Only it may bind a stable scheduler slot or authorize an
exact executable, working directory and argument vector for an explicit generation. Its authority
comes from a deployment-provisioned control directory: the host principal has write access and
monitor tokens have read access only. A directory supplied by a monitor cannot establish this
authority. This prerequisite needs agreement with the checkout host and Windows CI bootstrap.

The host holds an exclusive open file in that directory throughout the session. It publishes a
fresh binding nonce and its PID and creation time. It owns the handles to a dedicated host Job
Object and to the stricter client job in which it creates monitors. A monitor receives only its
generation ticket and a generation-specific cancel endpoint. There is no monitor command-launch
endpoint. The host uses an anonymous one-way pipe for each keeper, inherits only its read handle
and binds authorization to the active host, nonce and exact next generation. On revocation the
host closes the channel and stops admissions. Host loss closes the pipe and unlocks the binding.
An old request or a second host cannot reuse that binding. A new host must read the same slot history.

**Ordering.** Check the local fixed volume, private ACLs and absence of reparse points. Verify
the trusted binding and host identity. Create the keeper inside the host job at process creation.
Use the retained OS handles to verify host membership and absence from the client job. Verify
the monitor belongs to the client job and the host and keeper predate or were created independently
of it. Keep inherited execution-host restrictions. Refuse incompatible nesting, lost authority or
unverifiable membership before intent. The host qualifies the binding once with disposable state:
terminate a probe monitor and its client job and recover the same keeper and pipe with a new monitor.
No path requests host breakaway. An unconfined direct launch requires an OS check of the caller.

**Workload.** Create and query a kill-on-close nested workload job with both breakaway flags clear.
Publish keeper identity by exclusive directory rename into the authorized generation. Flush intent
before creating the root in its own console group and assigning it to the job at creation. Only input
and the output writer are inherited. Close the keeper's writer and drain to disk. On storage failure
keep draining and count lost output. Cancel terminates the workload job. A terminal receipt requires
zero active members and observed EOF, root identity, exit code and output status. Flush immutable
records before write-through rename. Keep the job handle during bounded receipt retries.

**Recovery.** A proven dead keeper before intent or a creation-failure receipt with zero total and
active members permits retry. After intent, missing evidence blocks replacement across host
lifetimes. A surviving keeper can still confirm the end. Revocation stops pending launches and
requests cancellation of admitted work. No operator override creates an end receipt.

**Interface and delivery.** The host calls `start`. Monitors use `recover`, `inspect`, `cancel`
and `reap` with persisted PID and creation time. JavaScript embeds original C# 5 source. Compile
locally before reservation with the inbox x64 .NET compiler, cache by source and tool identity, and
verify the private cache. First launch costs one compilation. Compiler or policy refusal is a setup
failure. Both Node lines exercise OS group isolation, a live grandchild and detached orphan, an
ordinary grandchild outliving the root, retained writers, host refusal and revocation, concurrent
admission, stale records and interrupted I/O.
