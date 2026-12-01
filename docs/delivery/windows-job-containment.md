# Windows job containment

A native checkout host survives Node monitor replacement. It owns the job and output reader and
creates the root itself. All processes retain the deployment's enclosing Windows job restrictions.

**Authority.** Deployment pins the checkout slot, control path and host SID before starting monitors.
The CI bootstrap provisions fresh local storage. For monitor and workload it derives separate
restricted primary tokens from the runner, disables administrator groups, removes privileges and
sets restricting SIDs and lower integrity. Use isolated desktops, protected DACLs and an owner-rights
ACE. Verify effective access and reject same-authority clients, nonfixed storage, reparse points and
ancestors permitting untrusted replacement or ACL changes.

| Object                             | Host               | Monitor                       | Workload              |
| ---------------------------------- | ------------------ | ----------------------------- | --------------------- |
| Binding, history, helper cache     | Own and write      | Read public state             | None                  |
| Host process and threads           | Own                | Limited query and synchronize | None                  |
| Admission endpoint and job handles | Exclusive          | None                          | None                  |
| Generation cancel event            | Create and service | Signal this generation        | None                  |
| Output                             | Read pipe          | Read published output         | Standard handles only |

**Admission.** One host holds the slot lock and separately publishes its PID, birth time and epoch.
Before opening its deployment-only local endpoint, it reads existing history and qualifies the
binding with disposable state across two monitor lifetimes. Each request fixes the epoch, next
generation, executable file ID and digest, directory identity, argv, environment, token and flags.
Pin validated image and directory handles through creation. Use an absolute application name,
Windows C-runtime argument quoting and a verified restricted token. Refuse batch scripts.

One host loop orders starts and revocations. A flushed exclusive intent commits admission. A
flushed revocation closes the epoch to subsequent requests, including buffered ones. Acknowledge
only after commit. Between intent and root creation the host serves no other request. Revocation
cancels admitted work. Restart requires fresh authorization and observes prior revocations. No
channel closure, nonce or monitor request grants admission.

**End and recovery.** At creation assign the root to a new console group and an unnamed nested
kill-on-close job with both breakaway flags clear. Inherit only its standard handles. Close the
host's writer and drain to EOF, counting discarded bytes on output failure. Only zero active
members, root exit and observed EOF permit a flushed receipt. Host death closes its sole job
handle. A creation-failure receipt requires zero total and active members.

History is append-only. A replacement host may retry a pre-intent reservation after a signalled
process handle, absent PID or birth mismatch proves host death. After intent, lost evidence
quarantines the logical slot across restarts. Retirement cannot release unresolved work. The cancel
event expires with its generation or host. Monitor operations `recover`, `inspect` and `reap` read
evidence without modifying history.

**Delivery and proof.** Deployment compiles embedded C# 5 once per source, flags and inbox x64
compiler path and digest. Verify and pin the executable in the host-only cache through launch.
Compilation adds first-use latency. Unsupported tools, policy or nesting refuse admission. Both Node
lines exercise independent console, process and pipe witnesses, actual token rights, monitor restart,
live and orphaned descendants, retained writers, concurrent starts, I/O errors and crash or
revocation on either side of intent.
