For maintainers of Temrax. You do not need this page to use it.

# macOS process supervision proof

**Mechanism found: a launchd job in its own resource coalition, with a small native keeper. It
needs no administrator rights.** On macOS a descendant that starts a new session leaves the process
group, is reparented to launchd and cannot be followed by kqueue. A coalition that launchd creates
for a job keeps every forked descendant, and the kernel counts its members for an unprivileged
caller. On Apple Silicon and Intel the coalition keeper met the contract-only oracle at all 18 of its
19 checkpoints that can occur, with every replacement rule exercised. The 19th, a process surviving
a cancellation, excludes the observed outcome of the same cancellation. The process-group baseline reported a confirmed end while a daemon lived and
then let a replacement run.

## Native component checks

Test the native keeper separately from the mechanism comparison. Use the system probe and
the process table for the expected identities and living descendants. A process outside its
original process group still blocks an end receipt. Check both output channels, the refusal of a
shared coalition and the exclusive launch seal before using the keeper in the host adapter.

## Reproduce the observation

On macOS, run `node scripts/macos-proof/run.ts`. The system compiler builds the probe.
The proof builds the keeper in a temporary folder with the pinned cross compiler used for Linux.
It checks the architecture's SHA-256 and asks macOS to verify the ad-hoc signature before
packing and again after npm installation. It never signs a different local copy to fix a failed
build. This exercises the build tools and the prototype. Product qualification remains separate.

The proof then measures the facts below, runs
every case on both mechanisms and prints one JSON document. It exits 1 when the coalition keeper
misses the oracle or a replacement rule at any checkpoint, leaves an oracle checkpoint unobserved
or a replacement rule untested, confirms an end while a job process lives, fails a case or a
control, or leaves a process. Of the two outcomes of a cancellation, exactly one must occur. The workflow `macOS proof` runs the same command on `macos-26` (Apple Silicon)
and `macos-26-intel` for pull requests that change the proof. It is not a required check.

The oracle (`oracle.json`) was written from record 0007, REQ-SUP and claim 9 alone, before the
keeper existed. It names the allowed and the required outcome and the replacement rule for every
checkpoint. The observer is the system's `ps`, read by a per-run marker in the fixture's
arguments. It shares no code with the probe, the keeper or the proof's client (`supervision.ts`).
After every state read the observer lists the job's processes again. A confirmed end followed by a
living job process counts as a violation. A replacement counts as run only by the line its own
process writes. A replacement rule counts as met only when an attempt exercised it: an attempt
that finds the job already ended leaves the rule untested at that checkpoint.

## Installation and background notices

The proof measures two costs of the mechanism before any adapter ships. A quarantine flag can
prevent the first launch. A notification for every transient job would interrupt ordinary work.
Use the same user session for both measurements. Keep the downloaded file unchanged, check
its bytes and signature before starting it, then run the original cases with that installed copy.

Report the number of transient jobs, visible Notification Center windows and the observation
interval. A window is a signal to investigate. No window observed in a hosted session leaves
the question open for a standard account with system integrity protection enabled. The proof
does not change notification settings or request screen recording.

The script needs npm and the system compiler. It installs a disposable tarball from a loopback
URL without running install scripts. The hosted run also checks a file installed from the public
registry (`@temrax/supervisor@0.9.0`) in a separate folder. The registry file is a control for
Internet delivery. It contains JavaScript. Only the local tarball contains the native proof keeper.
The linker signs both targets ad hoc with an empty entitlement dictionary. Either digest mismatch
stops the proof, including a change in the other architecture's bytes.
The quarantine control is a separate marked file. No attribute of the installed keeper is cleared.

A separate process samples on-screen window numbers about every 100 ms, starting before the first
launchd experiment. Its small temporary panel checks visibility. It counts new window numbers of
Notification Center relative to the initial sample. A missing control, missing window list, absent desktop,
reported screen lock or inactive Notification Center makes the observation unavailable. An absent
lock flag leaves the lock state unknown. The script also counts system log entries
from background task management that name the proof. Neither source can identify a banner's text.
The submitted and accepted counts cover the coalition cases, excluding the exploratory jobs.

## Environments

| Runner           | macOS           | Architecture | Node    | Run                                                                      |
| ---------------- | --------------- | ------------ | ------- | ------------------------------------------------------------------------ |
| `macos-26`       | 26.7.2 (25G332) | arm64        | 26.13.1 | [47368369276](https://github.com/temrax/temrax/actions/runs/47368369276) |
| `macos-26-intel` | 26.6.1 (25G76)  | x86_64       | 26.13.1 | same run                                                                 |

Both hosted images run with system integrity protection disabled, and the runner account belongs
to the `admin` group. No step of the proof uses `sudo` or another privilege.

## Kernel and launchd facts

The two architectures gave the same answers.

| Fact                                                                                         | Answer on both                      |
| -------------------------------------------------------------------------------------------- | ----------------------------------- |
| A child started in a new session leaves the root's process group                             | yes                                 |
| After its parent exits, an orphan is reparented to launchd (PID 1)                           | yes                                 |
| A process-group kill of the root reaches that orphan                                         | no; it wrote to the pipe afterwards |
| kqueue `NOTE_TRACK` (follow across forks)                                                    | refused with `ENOTSUP`              |
| kqueue `NOTE_FORK` names the new child                                                       | no                                  |
| kqueue `NOTE_EXIT` for a process that is not a child                                         | delivered                           |
| Unique process IDs grow in fork order; the original parent's ID survives reparenting         | yes                                 |
| A plain child's resource coalition                                                           | the caller's                        |
| A launchd job in the user's `gui` domain gets a fresh coalition                              | yes                                 |
| Descendants stay in it, the new-session orphan included                                      | yes                                 |
| Its counters are readable without privilege; tasks started minus tasks exited is the members | yes                                 |
| After the job's main process is killed, the members and the coalition remain                 | yes                                 |
| `launchctl bootout` of that job ends the remaining members                                   | no                                  |
| The coalition ID answers `ESRCH` once every member exited and the job was removed            | yes                                 |
| `launchctl bootstrap` into the `user` domain from the runner's session                       | refused (error 5)                   |

## Contract cases

Outcomes as the oracle names them; "ran once" means the replacement started and its line appeared
exactly once. Both architectures gave the same outcome at every checkpoint.

| Case and checkpoint                                | Oracle                                    | Coalition keeper                     | Process-group baseline             |
| -------------------------------------------------- | ----------------------------------------- | ------------------------------------ | ---------------------------------- |
| Normal end, after the root's exit                  | confirmed end required                    | confirmed end; replacement ran once  | confirmed end; ran once            |
| Child and grandchild, root exited                  | no confirmed end; replacement refused     | running; refused                     | running; refused                   |
| Child and grandchild, all exited                   | confirmed or unconfirmed                  | confirmed end; ran once              | confirmed end; ran once            |
| Orphan in a new session, pipes closed, alive       | no confirmed end; replacement refused     | running; refused                     | **confirmed end; replacement ran** |
| Orphan exited                                      | confirmed or unconfirmed                  | confirmed end; ran once              | confirmed end; ran once            |
| Pipe writer in a new session, alive after the root | no confirmed end; replacement refused     | running; refused                     | running; refused                   |
| Pipe writer exited                                 | confirmed or unconfirmed                  | confirmed end; ran once              | confirmed end; ran once            |
| Abort, right after the request, tree alive         | no confirmed end; replacement refused     | stop requested; refused              | stop requested; refused            |
| Abort, settled with no process left                | confirmed or unconfirmed                  | confirmed end; ran once              | not reached                        |
| Abort, a process survived the cancellation         | unconfirmed required; replacement refused | not reached                          | **stop requested, orphan alive**   |
| Timeout, right after the limit, tree alive         | no confirmed end; replacement refused     | running; refused                     | running; refused                   |
| Timeout, settled                                   | confirmed end required                    | confirmed end; ran once              | **running, orphan alive**          |
| Client restart, fresh client while the tree runs   | not ended required; replacement refused   | running; refused                     | running; refused                   |
| Client restart, tree ended                         | confirmed or unconfirmed                  | confirmed end; ran once              | confirmed end; ran once            |
| Keeper killed, a job process alive                 | no confirmed end; replacement refused     | unconfirmed (keeper lost); refused   | unconfirmed (keeper lost); refused |
| Keeper killed, no job process left                 | confirmed or unconfirmed                  | crash cleanup after `reap`; ran once | unconfirmed; refused               |
| Replacement while unconfirmed                      | refused                                   | refused, did not run                 | refused, did not run               |
| Replacement while not ended                        | refused                                   | refused, did not run                 | refused, did not run               |
| Replacement after a confirmed end                  | permitted                                 | ran once                             | ran once                           |

The coalition keeper ends a cancelled or expired tree within a few milliseconds. The two checkpoints
right after the request and right after the limit are therefore read with the keeper stopped
(`SIGSTOP`, then `SIGCONT`). For the cancellation it is stopped before the request. For the deadline
it is stopped before the deadline it publishes in wall-clock time, and read 100 ms after it. Such a
checkpoint counts only when the kernel reported the keeper stopped in time (for the deadline, at
least 50 ms before it) and the independent listing at the checkpoint shows the whole tree.
Self-checks of that rule show that a late hold or a missing process does not count. The continuous
check found no confirmed end while a job process lived.

Controls outside the oracle, with the expectation from record 0007 decision 3 and claim 9:

| Control                                                              | Expected                         | Coalition keeper                                      | Baseline       |
| -------------------------------------------------------------------- | -------------------------------- | ----------------------------------------------------- | -------------- |
| A receipt counting six remaining members appears while the tree runs | unconfirmed; replacement refused | unconfirmed (record unreadable); refused              | same           |
| A receipt missing a field appears while the tree runs                | unconfirmed; replacement refused | unconfirmed (record unreadable); refused              | same           |
| A refusal record with no field appears while the tree runs           | unconfirmed; replacement refused | unconfirmed (record unreadable); refused              | same           |
| A well-formed refusal record appears after the keeper bound          | unconfirmed; replacement refused | unconfirmed (record unreadable); refused              | same           |
| A read error and an otherwise matching receipt appear together       | unconfirmed; replacement refused | unconfirmed (record unreadable); refused              | same           |
| A read error appears beside the keeper's own receipt of an ended job | unconfirmed; replacement refused | unconfirmed (record unreadable); refused              | same           |
| Twin: the keeper's own receipt alone                                 | confirmed end; replacement runs  | confirmed end; ran once                               | same           |
| launchd's reply lost before the keeper bound: the client seals       | launch failed; replacement runs  | keeper started, found the seal, no workload; ran once | not applicable |
| launchd's reply lost after the keeper bound                          | job runs; replacement refused    | running; refused                                      | not applicable |

## Mechanism

Each job runs as its own launchd job in the user's `gui` domain, with the keeper as its program.
The keeper refuses before any workload starts when its coalition is the client's, already holds
another process, or cannot be counted. It forks the root into a new session behind a launch gate,
records the root's identity and drains the combined output pipe into the job's output file. It
writes the terminal receipt only when three facts agree: the root's wait status, end of file on
the pipe, and a coalition that holds the keeper alone. A cancellation or the job's deadline kills
every other member of the coalition until that holds. After keeper loss, `reap` reads the recorded
coalition, kills its remaining members and records `crash-cleanup` once the kernel counts no member
or no longer knows the coalition. Otherwise the job stays `unconfirmed`.

The client binds a launch as the Linux adapter does. The keeper publishes its binding record
exclusively before it forks. When launchd answers with an error or no reply, or no binding appears
in time, the client takes that same record itself (the seal): then the keeper refuses to start a
workload and the job is `launch-failed`; if the keeper bound first, the job runs. The client reads
every record through one exact grammar and derives a terminal state only from records that agree: a
refusal before any binding, a seal with nothing after it, a receipt for the recorded root with
counters that show the keeper alone in its coalition, or a cleanup after the keeper ended, never
beside a read error. Records that contradict each other leave the job `unconfirmed`.

Identity is `<boot session ID>:<unique process ID>`. The unique ID is never reused within a boot,
so a reused PID never passes as the recorded process.

Rejected:

- **Process group or session alone.** A descendant in a new session escapes the group kill. When it
  also closes the pipes, the root's wait status and end of file arrive while it lives, and the
  baseline confirms the end too early.
- **kqueue process events.** `NOTE_TRACK` is refused, and `NOTE_FORK` does not name the child.
  `NOTE_EXIT` works only for a process already known.
- **Process listing by ancestry.** The original parent's unique ID links an orphan to the job only
  if every intermediate process was seen alive. A parent that forks and exits between two listings
  breaks the chain. A fail-closed version would turn every unknown parent after the job's start
  into `unconfirmed`.
- **launchd's own process handling.** It leaves the members of a job whose main process died
  running, also after `launchctl bootout`. It is a source of the coalition, not a supervisor.

## Limits

- The coalition interfaces are not public API. They are the `proc_pidinfo` coalition flavor and
  `coalition_info_resource_usage` of the system library. A macOS release may change or restrict
  them. The keeper then refuses before the workload starts: the result is `launch-failed`, never a
  false end.
- Every job is a launchd job with its own label in the user's `gui` domain, so a logged-in session
  is needed. The `user` domain refused the bootstrap from the runner's session. Whether a headless
  login can supply a domain is open. Whether a standard account sees a notice per job stays open.
- The hosted runners have system integrity protection disabled and an administrator account. No
  step uses a privilege. The separate [Mac desktop trial](gaps.md#qualification) used a standard
  account with protection enabled.
- Abort and `reap` signal a member by PID right after reading its coalition. A PID reused in that
  interval would be hit; on a single-user host the PID space would have to wrap within it.
- Processes started for the job through launchd or LaunchServices (`open`, `launchctl submit`, XPC
  services) are not forked from it and inherit no pipe. They run in other coalitions and lie outside
  the contract, as Windows processes started through WSL interop lie outside the Linux contract.
- Deliberate workload interference, privilege separation and multi-user hosts stay outside the
  contract, as on Windows and Linux.

## Prerequisites

macOS 26 on Apple Silicon or Intel (measured), a logged-in user session with a launchd `gui`
domain and a native keeper. Administrator rights, a change to system integrity protection and an
entitlement are not needed. Only the independent probe uses the runner's `cc`. Normal
operation without a local compiler means shipping the keeper built. Apple Silicon runs only signed
code (the linker signs ad hoc), and a quarantined download also meets Gatekeeper.

## Impact on the shared contract and on verify execution

- **Outcomes: no change.** `stop-requested`, `unconfirmed`, `confirmed-end`, `launch-failed` and
  `crash-cleanup` cover every checkpoint. Keeper loss with a proven-empty coalition is the existing
  `crash-cleanup` of the Windows adapter. A keeper that refuses before its workload, or a sealed
  launch, is a helper failure of class `helper_start_failed` with the job proven not running. A
  `policy_blocked` class needs a macOS source of policy records, which this proof did not examine;
  until one is named, the policy evidence is `not_offered`.
- **Records: no format change.** With the boot session ID in lower case, the macOS identity has
  the form that the slots file backend and the host identity probe already accept for POSIX
  (`<boot id>:<start ticks>`). Only the description of the second field widens.
- **Supervisor package (internal).** `host.ts` and `execution.ts` send every host that is not
  Windows to the Linux entry, which refuses macOS before reservation; macOS needs its own branch.
  The keeper is launchd's child, not the client's, so streaming output and input need a channel in
  the job directory instead of inherited pipes. The identity probe needs the native keeper, since
  Node cannot read a unique process ID.
- **Verify execution: no contract change.** Its receipts must carry the execution mechanism and
  the environment as open values, not as a choice between Job Object and subreaper. A macOS receipt
  names the launchd coalition mechanism, the keeper's identity, and the macOS version, architecture
  and launchd domain.
