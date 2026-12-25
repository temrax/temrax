For maintainers of Temrax. You do not need this page to use it.

# Linux and WSL job containment

The POSIX entry supports Linux and WSL2 with Windows interop disabled; other kernels or enabled interop refuse before reservation. Native Windows descendants are outside Linux ancestry. It extends
`start`, `inspect`, `cancel`, `reap`, `recover`, `Ticket` and `State` from the Windows adapter.
In scope: accidental descendants, group/session changes, pipe-holding orphans, supervisor
crash/restart, lost start replies and premature end reports. Deliberate workload interference,
privilege separation, containers and multi-user hosts are outside scope (minor findings at most).

**Start once.** Keep the existing interface per job directory (the supervisor's folder of a job's
records, named `slot` in the code): one independent keeper owns each active
generation. Publish the request UUID, command fingerprint and caller identity in an exclusive
generation directory before spawning. Retry returns the original ticket; conflicts refuse.
Keeper and reap compete for one exclusive binding file: only its winner may fork, or seal a
request whose caller has died. Unknown outcomes block replacement. This retains the Windows
per-job form; checkout-wide scheduling belongs to the later slots consumer.

**Kernel containment.** The package carries [two static keepers](releasing.md#build-req-dist-001).
The supervisor checks the installation, copies the binary for the current architecture into
the private store and verifies its pinned digest before launch. Each job records the version
it runs. Missing procfs or subreaper support refuses launch.
Before forking, the detached single-threaded keeper enables `PR_SET_CHILD_SUBREAPER`. The root
calls `setsid` and waits on a launch pipe until its PID and procfs start ticks are recorded.
Group/session changes preserve ancestry; orphans are adopted by this nearest living subreaper.
The keeper outlives the Node client and keeps the output reader across supervisor restarts.

**Abort and end.** A generation-token cancellation marker or configurable positive job deadline
(default one hour) triggers abort. Read direct children from `/proc/self/task/<pid>/children`,
kill them, reap, then repeat for adopted descendants. A direct child's PID cannot be reused
before this single-threaded parent reaps it. Never signal historical PIDs or a reused group ID.
Only `waitpid(-1, WNOHANG)` returning ECHILD plus EOF on the combined stdout/stderr pipe allows
an atomic token-bound terminal receipt. Root exit, signal delivery or an empty procfs snapshot
is insufficient. Drain continuously: storage failure reports incomplete output; pipe read failure
stays unconfirmed. The keeper exits with its job. If the keeper itself dies without a receipt,
reap stays unconfirmed: subreaper ancestry cannot recover membership after subreaper death.

**Identity and paths.** Recovery verifies both keeper and root identities separately. Identity.created contains boot ID plus procfs start ticks. A live keeper remains running after root exit; a dead keeper without a receipt returns unconfirmed, also from cancel. A boot mismatch stays unconfirmed; Linux never emits crash-cleanup. Only a sealed pre-binding reservation is launch-failed. Signals map to exitCode 128 plus signal number. Command.timeoutMs is included in the request fingerprint. Malformed evidence,
missing receipts or OS query errors remain unconfirmed. Use core's strict path encoding for
inputs and native realpath bytes, preserving supported names exactly and refusing unrepresentable
paths before launch. No replacement decoding; no shell interprets workload arguments.

**Evidence.** Linux CI and WSL2 run claim 9 pairs from the source checkout:
separate group; abort through grandchild and session-changing orphan; EOF versus a surviving
writer; identity across supervisor restart. Every refusal checks an absent replacement launch
marker and every permitted twin observes a real replacement. Add lost-reply/concurrent-start
and deadline cases, plus real keeper loss with a live orphan and blocked replacement. Contrast that with client-only death and recovery through the same keeper. Independently written counter-test observers read native identities and pipe
state without importing implementation observers. Protective review covers only
`packages/supervisor/src/posix/keeper-source.ts` and `packages/supervisor/src/posix/state.ts`.

Kernel references: [subreaper](https://man7.org/linux/man-pages/man2/PR_SET_CHILD_SUBREAPER.2const.html),
[waitpid](https://man7.org/linux/man-pages/man2/waitpid.2.html).
