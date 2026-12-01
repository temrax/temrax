# Windows job containment

**Authority.** Deployment starts one trusted M1.6 `slots` controller per checkout under the configured
host account. The controller compiles and verifies the native host and starts it on demand under
its own primary token. It alone retains the write end of a fresh anonymous admission pipe. The
host inherits only the read end. Neither a user SID nor a published epoch authorizes admission.
Unrestricted code under the deployment account is trusted. Deployment must isolate untrusted
code under restricted tokens. Every process stays inside its enclosing deployment jobs.

**Rights.** Before clients start, deployment pins the canonical local slot, storage instance and
host SID. Require a fixed local volume, reject reparse points and protect ancestors from replacement or ACL changes. Give each monitor a distinct
restricting SID and every generation a fresh workload restricting SID, with administrator groups
disabled, privileges removed and workload integrity strictly below monitor integrity. Use isolated
desktops. Set protected process and thread DACLs at creation and token default DACLs for descendants.
Restrict owner rights. Refuse admission unless effective access matches this matrix.

| Object                                     | Controller and host | Monitor                       | Workload             |
| ------------------------------------------ | ------------------- | ----------------------------- | -------------------- |
| Admission, job handles, cache and ledger   | Own                 | Read public state only        | None                 |
| Controller and host processes and threads  | Manage              | Limited query and synchronize | None                 |
| Monitor processes and threads              | Manage              | Own instance only             | None                 |
| Another generation's processes and threads | Manage              | Limited query                 | None                 |
| Anonymous cancel event                     | Create and service  | Signal assigned generation    | None                 |
| Workload output                            | Drain               | Read published bytes          | Write inherited pipe |

**Start and revoke.** The host exclusively locks the slot. Its separate binding names the storage
instance, PID, birth time and fresh random epoch. Qualify it across two disposable monitor lifetimes.
Only the controller calls the host start interface. It sends a single-use authorization on the private pipe binding epoch, next generation,
deadline and command digest. The digest covers pinned executable identity and hash, pinned working
directory, argv, environment, token and creation flags. Hold validated handles through creation,
set the absolute application name and use Windows C-runtime quoting. Refuse batch files.

One host loop commits admission by flushing exclusive intent, then creates the restricted root in
its own group and unnamed nested kill-on-close job before processing another request. Both breakaway
flags are clear. Flush revocation before acknowledging it. Revocation closes that epoch, drops
queued requests and cancels admitted jobs. Controller EOF requests revocation. The host enforces deadlines. It gives a verified replacement
monitor only an event signal handle in the explicit inheritance list at monitor creation.

**End and restart.** Close the host writer and drain through storage errors to EOF. A receipt requires
zero active members, root exit and EOF. Failed creation requires zero total and active members.
After the last receipt, close admission, expire handles, release the lock and exit. The controller
may start a fresh host for new work. Never replay requests or reservations across epochs. Record
abandonment before intent only on proven host death (signalled handle, absent PID or birth mismatch).
A crash after intent without a receipt quarantines the logical slot, including after reprovisioning.
Never initialize a known logical slot with missing history. Monitor `reap` reads evidence.

**Delivery and proof.** Embed C# 5 in JavaScript. The controller's private cache binds source, flags,
compiler path and digest to a recorded output digest. Pin the verified image through launch. First
use needs the inbox x64 compiler and compilation time. Unsupported policy or nesting refuses
admission. Both Node lines exercise independent OS group, process and pipe witnesses, restricted
access across generations, concurrent admission, monitor restart, orphan cancellation and crashes
or revocation on either side of intent.
