For maintainers of Temrax. You do not need this page to use it.

# Windows keeper over `node:ffi`: prototype proof

**Verdict: meets the containment contract in every proof case, on one condition, and is not ready
as the product's keeper.** The condition: every error code the contract decides on is read from an
ntdll function that returns its `NTSTATUS` as the call's own result. `GetLastError` read through
`node:ffi` is not reliable. The product blockers: the module is experimental, Node 24 lacks it,
and three of the ntdll calls are not part of the documented Windows API.

This is a prototype outside the product. It changes no product path. The keeper in
`packages/supervisor` stays the C# program, and
[windows-job-containment.md](windows-job-containment.md) stays the contract.

## What was built

`scripts/windows-ffi-proof` holds a keeper written as a Node script that calls `kernel32` and
`ntdll` through Node's built-in foreign function interface. It runs under the signed `node.exe` and
ships no binary of its own. It implements the C# keeper's contract for one job:

- **Containment.** A fresh named job in the global namespace, refused on a name collision. The
  keeper holds the only long-lived handle. It sets kill-on-close and no breakaway flag, and it
  associates the completion port while the job is empty. The root starts suspended in a new console
  group, assigned at birth through `PROC_THREAD_ATTRIBUTE_JOB_LIST`, and inherits only its standard
  handles through `PROC_THREAD_ATTRIBUTE_HANDLE_LIST`. The keeper closes its pipe writer.
- **End.** A receipt is written only after `JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO` and a zero active
  count, and only once the output reader has seen the last writer close. The receipt names the
  root's PID, creation time and exit code. Cancellation terminates the whole job. Identity probes
  match a PID together with its creation time.
- **Recovery.** After keeper loss, the job is reopened by its fixed name. Only "not found" counts as
  absent. A present job has its members terminated through the reopened handle, and zero is
  confirmed before release. Any other error leaves cleanup unconfirmed.

`supervisor.ts` is a minimal supervisor over the keeper's file records. Each command-line call is a
fresh lifetime that holds no handle. A replacement may start only after a confirmed end, or after
the keeper's death, a confirmed cleanup and a gone root. `run.ts` holds the proof cases. Its
independent witnesses are the WMI process table and, for membership, `IsProcessInJob` read by the
test oracle. All fixtures are Node scripts: the shared process tree of `scripts/windows-proof` and
`fixture.ts` here.

## The key question: the Windows error code

After helper loss only `ERROR_FILE_NOT_FOUND` may count as absent. So the keeper must read a failing
call's error code exactly. `last-error.ts` checks this.

**Through `GetLastError`: not reliable.** The `node:ffi` documentation of Node 26.13.1 describes no
access to `GetLastError` or `errno`. The Node 26.13.1 source keeps no last-error value after the
native call (`DynamicLibrary::InvokeFunction` in `src/node_ffi.cc`). Between the native call and
JavaScript, the wrapper converts the result into a V8 value and frees memory. A second foreign call
to `GetLastError` therefore reads whatever the thread's slot holds by then. The probe sets a
sentinel, makes the failing `OpenJobObjectW` call, does some ordinary runtime work, then calls
`GetLastError`:

| Failing open of                | Expected | After a missing-file check | After a 1 ms timer | After allocation (GC) |
| ------------------------------ | -------: | -------------------------: | -----------------: | --------------------: |
| a missing job                  |        2 |                      2 / 2 |          258 / 258 |                 0 / 0 |
| a job without access           |        5 |              **2** / **2** |          258 / 258 |               487 / 5 |
| another object type, same name |        6 |              **2** / **2** |            6 / 258 |                 0 / 0 |
| a missing namespace directory  |        3 |              **2** / **2** |          258 / 258 |                 3 / 3 |

Each cell reads local / hosted (the machines are described under "Proof cases").

The bold entries turn a denied or mistyped job into "not found", which is the false absence the
contract forbids. The garbage collector alone overwrote the slot as well, so even back-to-back calls
are only as safe as the runtime code between them. 20,000 back-to-back pairs under allocation churn
showed no mismatch on either machine. That is an observation, not a guarantee.

**Through the call's own status: reliable.** `NtOpenJobObject`, `NtCreateJobObject`,
`NtRemoveIoCompletion`, `NtReadFile` and `NtOpenProcess` return their `NTSTATUS` as their result.
That result is a value in JavaScript and nothing can overwrite it. `RtlNtStatusToDosError` maps it
to the Win32 code that the Win32 wrapper would have set: the same mapping, as a return value.
Across every row and every intervention above, the status path returned the expected code. On
back-to-back calls it agreed with `OpenJobObjectW` everywhere. A name collision fails outright with
`STATUS_OBJECT_NAME_COLLISION`. `CreateJobObjectW` instead succeeds and leaves 183 in the slot. A
port wait that times out returns `STATUS_TIMEOUT`. A pipe whose last writer has closed returns
`STATUS_PIPE_BROKEN`, which maps to `ERROR_BROKEN_PIPE`.

So the keeper uses the status-returning call wherever the contract branches on a code: job
creation, the reopen after helper loss, the port wait, the pipe read and the identity open. Win32
calls remain where only success or failure matters, and every failure there closes the path.

## Calls that block, and how the keeper waits

The keeper is a process of its own, started detached, so nothing it does stalls the supervisor.
Inside the keeper:

- `NtRemoveIoCompletion` waits at most 50 ms per call on the main thread. Between calls the event
  loop runs, which delivers the output reader's result and lets the keeper check the cancellation
  marker and the timeout.
- `NtReadFile` on the output pipe blocks until data arrives or the last writer closes. It runs in a
  `worker_threads` worker (`drain.ts`), which also writes the output file.
- `CreateProcessW`, the job queries and the record writes return promptly.

## Proof cases

Local: Windows 11 build 10.0.26300 with Smart App Control on, using a portable Node 26.13.1 started
from outside the repository. Its `node.exe` carries a valid OpenJS Foundation signature, and the
proof loads no new binary; no Code Integrity event 3077 was logged. Hosted: the
[`windows-ffi-proof` run](https://github.com/temrax/temrax/actions/runs/47602989085) on
`windows-latest`, Windows Server 2025 build 10.0.26100, Node 26.13.1.
Durations are wall time per case, including operating-system queries.

| Case                                          | Local ms | Hosted ms | Result                                                                                                                                                                                            |
| --------------------------------------------- | -------: | --------: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Grandchild and orphan with the pipe held      |     2330 |      1347 | Root, branch, grandchild and the detached orphan were members. The job's only limit was kill-on-close. The orphan wrote to the job pipe after its parent exited, and the job stayed running.      |
| No replacement before a confirmed end         |       80 |       114 | Admission was refused while the orphan lived. The replacement left no launch marker.                                                                                                              |
| Supervisor restart with identity              |      696 |       743 | A fresh supervisor matched the keeper and the root by PID and birth time and rejected a different birth time. WMI saw the same orphan in both lifetimes. A third lifetime requested cancellation. |
| Forced end, then confirmed end                |     1004 |       825 | Whole-job termination removed all five fixture processes. The receipt followed the notification and EOF, with exit code 1. Exactly one replacement then ran.                                      |
| Unconfirmed while EOF is missing              |     1888 |      2643 | A writer outside the job held the pipe after the last member exited. Zero members were recorded, and there was no receipt and no replacement until the writer closed.                             |
| Unconfirmed while the notification is missing |     2253 |      2688 | With the port association withheld, the keeper saw the root end and EOF but recorded neither zero members nor a receipt. Only the keeper's death plus an absent job admitted a replacement.       |
| Helper loss, job gone                         |     1250 |      1251 | Killing the keeper closed the only job handle. Kill-on-close removed every member, the reopen found no name, and cleanup confirmed.                                                               |
| Helper loss, job still open                   |     2232 |      2030 | A second handle kept the job and its four members alive. Cleanup reopened the job, terminated the members and confirmed zero.                                                                     |
| Helper loss, other errors                     |     1165 |      1169 | An event under the job's name and a job without access each left cleanup unconfirmed and admission closed. Once the name was free, cleanup confirmed.                                             |

## Differences from the C# keeper

- The request (command, folder, timeout) is a file in the generation folder, not command-line
  arguments.
- Only the C# keeper's file mode, in which standard error shares the output pipe. Its streaming
  mode, with a second pipe and forwarding, was not built.
- No `AllocConsole`. The root gets a console without a window from `CREATE_NO_WINDOW`. The
  console-group start test of the earlier proof was not repeated.
- Cleanup after helper loss waits up to five seconds for the active count to reach zero after
  termination. The C# keeper reads it once.
- `node:ffi` prints an `ExperimentalWarning` to standard error unless `--no-warnings` is given.
  Workloads that themselves run Node with `node:ffi` add it to their output.

## Risks of the experimental module

- `node:ffi` is Stability 1 (Experimental). It was added in 26.1.0 and has been on by default since
  26.9.0; `--no-experimental-ffi` turns it off. Its call paths, type names and memory helpers may
  change in any Node release. A keeper on it needs a pinned Node line and a probe at every Node
  update.
- Under the permission model the module needs `--allow-ffi`.
- There are no structures, so every Windows structure is laid out by hand for x64. A wrong offset
  corrupts memory without an error. Windows on Arm64 uses the same layouts, but the prototype was
  not run there.
- Pointers are plain `bigint`s. Buffers whose address is stored inside another structure must stay
  reachable for the whole call. The prototype pins them explicitly.
- `NtCreateJobObject`, `NtOpenJobObject` and `NtRemoveIoCompletion` are exported by `ntdll` and
  stable in practice, but Microsoft does not document them. `NtReadFile` and `NtOpenProcess` are
  documented as their kernel `Zw` forms, and `RtlNtStatusToDosError` is documented in `winternl.h`.
  A documented alternative exists only for the port wait: `GetQueuedCompletionStatus` with an
  unbounded wait in a worker, where any failure means "unconfirmed". It has none for job creation
  and reopen.

## What Node 24 users would need

Node 24 has no `node:ffi`, and Temrax promises Node from 24.12. Supervision on Windows under Node 24
would still need the native helper, with its signing problem. Otherwise the minimum Node version for
Windows supervision rises to 26.9. Node 24 is maintained until 2028-04-30.

## Reproduce

Run these commands on 64-bit Windows with Node 26.9 or later:

```text
node --no-warnings scripts/windows-ffi-proof/last-error.ts
node --no-warnings scripts/windows-ffi-proof/run.ts
```

The workflow `.github/workflows/windows-ffi-proof.yml` runs both on the hosted Windows runner when
the prototype changes, or on demand. It is not a required check.
