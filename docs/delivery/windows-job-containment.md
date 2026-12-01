# Windows job containment

**Checkout ownership.** The P1 supervisor supplies an on-demand native monitor and a trusted
controller. The monitor alone locks the checkout, journals generations per logical slot and admits
work. Deployment starts the pair inside its client-independent allocation. The router and future
slots package call `start`, `inspect`, `cancel` and `reap` over a local user-bound channel.
Deployment gives approved callers capabilities for specific operations. Only the controller can
send admission or epoch revocation on its private duplex link. Both processes outlive individual
clients within their deployment jobs and retire after the last job. Qualify this lifetime before
admission.

**Access.** Pin the fixed local volume, storage instance, host identity and verified host image.
Reject reparse points and protect ancestors against replacement. Trust unrestricted deployment
code. Give client observers distinct restricting SIDs and only their assigned generation signal
handle. Each generation gets a fresh restricting SID, disabled administrative groups, removed
privileges, integrity below its observer and an isolated desktop. Protect process, thread and
descendant default DACLs, including owner rights. Deny workloads access to supervision state, other
generations and control handles. Grant runtime and input paths read and execute access. Keep
writable paths separate from control state and other generations. Grant writes only to declared
working paths and generation-private output, temp and profile directories at the workload integrity
level. Qualify a normal child under this profile before use. Retire generation grants after reap.

**Admission.** A request binds checkout, slot, fresh monitor epoch, generation, request ID,
deadline and digest of verified executable, working directory, argv, environment, token and flags.
Pin paths through creation, use an absolute image and C-runtime quoting, and refuse batch files.
One monitor loop serializes intent, revocation and idle closure. Before flushing intent, both peers
hold the only handles to the unnamed kill-on-close job and each holds an output read handle. Create
the root suspended in its own group and nested job, with both breakaway flags clear. Pass only the
designated I/O handles. The controller acknowledges its root handle and birth identity before the
monitor resumes the root. Journal successful resume before reporting running. Close parent writers.
The monitor drains output and enforces deadlines.

**Restart and end.** A client exit leaves the job running. On proven monitor death the controller
gives the retained handles to a new checkout owner. Cancel and reap an interrupted start. Only the
current owner drains. On a late handoff, recovered output may be incomplete. Controller loss closes
admission and the surviving monitor cancels admitted jobs. Reap confirms a generation only after
root exit, zero active members and pipe EOF are bound to a durable receipt. A pre-launch failure
requires proof of zero total and active members. Missing witnesses or history keep the slot
blocked, including after storage replacement.

**Replies and idle exit.** Intent reserves the generation. Acknowledge refusal or revocation after
it is durable. A lost reply is resolved by request ID. Seal the old epoch before idle exit or, in
recovery, after proven owner death. An intact sealed journal with no intent proves the request
never started. An ambiguous outcome blocks replacement. Fresh starts require new authority. Cancel
and reap address the original generation.

**Delivery.** Embed C# in JavaScript. Cold starts require the inbox x64 compiler and time to
compile. Cache by verified compiler, source, flags and image digest. Refuse unsupported hosts. Both
Node lines must independently witness a real restricted workload, group and orphan containment,
held pipe, owner loss, peer loss, cross-generation access and concurrent starts.
