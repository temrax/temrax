For contributors and integrators reading `@temrax/supervisor` internals. Most users install [`temrax`](../../packages/cli/README.md).

# Supervisor adapters

Import the Linux/WSL and macOS implementation from `@temrax/supervisor/posix`, or the existing Windows
implementation from `@temrax/supervisor/windows`. Both expose `start`, `inspect`, `cancel`,
`reap` and `recover`, with the same ticket and state shape.

```ts
const ticket = await start(
  jobDirectory,
  {
    executable: absoluteExecutable,
    cwd: absoluteWorkingDirectory,
    args: ['argument'],
    timeoutMs: 60_000,
  },
  persistedRequestUuid,
);
```

On Linux the adapter requires procfs and subreaper support. The npm package includes
static musl keepers for x64 and arm64. No local compiler, headers, administrator rights
or service installation are needed. WSL2 must have Windows interop disabled:
Windows processes launched through interop cannot be contained by the Linux kernel. WSL1 and
POSIX kernels other than Linux and macOS refuse before reservation. The environment must stay configured for Linux
workloads throughout the job.

The first argument is the supervisor's job directory (parameter `slot` in the code): the folder
that holds the records of the jobs started there. It is no slot of the slots package.

Retain the request UUID before starting. A retry returns its original generation; changed
command or deadline data refuses. One request ID is started by one caller at a time: a retry is
sequential. A `HelperFailure` from `start` proves only that this call reserved nothing; a caller
that reuses an ID concurrently must not infer the request's state from it. The slots and the
streaming execution give every start a fresh ID. Each job directory admits one active generation. Unknown
completion blocks a new request. A restarted client calls `recover(jobDirectory)` and then
`inspect`, `cancel` or `reap`. Cancellation requests do not themselves mean completion.
The POSIX default deadline is one hour; positive integer milliseconds up to 2147483647 are
accepted. This optional field is specific to the POSIX command.

When you omit the request ID, `start` checks the sequence of generation directories and reads
the latest request, as does `recover`. A gap blocks recovery and new starts. Damage to an older
request after its job ended no longer blocks a fresh start. Supplying an ID still checks the
whole history for replay and conflicts. On POSIX, `doctor` checks the full history on a copy.

On Linux a detached helper keeps the process tree and output reader across client restarts. Completion
requires no remaining descendants and pipe EOF. A helper crash without a receipt remains
`unconfirmed`, even after reboot; there is no automatic Linux `crash-cleanup` result. Root
identity uses PID and `boot-id:start-ticks`; a signalled root reports 128 plus its signal number.
The output file in the generation directory contains combined stdout/stderr. A storage error
still drains output and reports it incomplete. Paths and arguments must have lossless UTF-8
representations; unsupported native names and ill-formed Unicode refuse rather than normalize.

On macOS each job gets a one-shot launchd service in the logged-in user's GUI domain.
The command, environment and input travel over a private socket. The keeper waits for the
root's exit status, both output pipes to close and its resource coalition to hold only the
keeper. A detached descendant still prevents replacement. Work launched independently by
LaunchServices or another launchd service is outside this tree.

After keeper loss, the supervisor leaves survivors alone. It reports `crash-cleanup` only
when the kernel proves the exact coalition observed during the keeper's lifetime empty
or absent on the same boot. If the client missed the binding or it changed, the job stays
unconfirmed and the directory stays occupied. A cleanup supplies no exit status or successful test result.
The [mechanism and limits](../delivery/macos-process-proof.md) include two undocumented
kernel queries and a PID reuse window during cancellation. Platform qualification is pending.

See the [design](../delivery/posix-job-containment.md) and the OS acceptance cases in
`test/posix.test.ts`. Checkout-wide slot scheduling is a consumer responsibility; this adapter
retains the existing per-job ownership model.

## The host's supervisor and process identity

The `./host` entry exports `hostSupervisor` (`start`, `inspect`, `cancel`, `recover` of this
platform: Windows, Linux including WSL 2, or macOS), `terminalStates` (`confirmed-end`, `launch-failed`,
`crash-cleanup`) and `identityProbe()`. The probe gives the calling process's
identity as the supervisor records it (Windows: creation time; Linux: `<boot id>:<start ticks>`,
macOS: `<boot session>:<unique process ID>`)
and answers for a recorded identity `living`, `ended` (the operating system proves the process
gone, its PID free or held by another start) or `unknown` (anything not proven, an identity of the
other platform's form included). On Windows the probe runs the current helper version from the
helper store (below).

A wait for a job asks `seenRunning(ticket)` between inspections. On Windows it is true while the
keeper that this very process started lives, seen through the process handle Node holds, and has
published nothing about an end. It starts no process and is no answer about the job: `inspect`
decides after any `false`, and other platforms leave the question out. A Windows inspection asks the
helper for the keeper's identity only when no receipt stands and the keeper is not seen running
that way. That a keeper has ended is always the helper's answer, by process ID and creation time.
The calling process's own creation time is asked once of each helper version, before the first
reservation that names it, and kept after the first exact answer.

`runEnvironment(extra)` gives a job's environment: `extra` over the caller's, one entry per name as
the platform compares names (Windows without case), leaving out inherited entries a supervised
command cannot receive. The slots package uses this entry and never branches on the platform.

## Helper failures

Each platform runs a helper of its own (Windows: `keeper.py` on the `python.exe` of the pinned
CPython embeddable runtime, below, Linux or macOS: the selected keeper). A helper call that does not
start or gives no usable answer keeps what Node and the operating system reported, unchanged: the
call (`birth`, `identity`, `seal`, `cleanup`, `stream`, `file`, `keeper`, or a provisioning step
`provision`, `owner`, `owner-check`, `compiler`, `compile`, `verify`),
the executable, Node's error code and number, the exit status or signal, and the first line of the
helper's error output.

- `policy_blocked`: the call never started and the operating system recorded that its
  application-control policy refused exactly this file. Node reports such a refusal only as
  `UNKNOWN` (libuv has no code for it), so the proof is the Code Integrity log's enforced-block
  record (event 3077) whose file is the helper's path, whose whole-file SHA-256 is the helper's,
  and whose time is not before the call. The log is read with the inbox `wevtutil.exe`, without
  elevation. Linux keeps no such record: there this class never occurs.
- `helper_start_failed`: any other or unproven cause, an unreadable log included.
- `end_unconfirmed`: a job may have started and its end is not proven (`UnconfirmedEnd`, its
  `helper` names the failure when one caused it).

`HelperFailure` (from `./host` and `./execution`) is thrown only while the job is proven not
running: the helper failed before the generation was reserved, or the launch failed and the job's
state then shows the reservation retired (`launch-failed`) or the tree cleaned up
(`crash-cleanup`). A launch that failed on its helper is not waited out: when the first
cancellation proves neither, the end stays unconfirmed and blocks the job directory. An
`unconfirmed` state carries `helper` when a helper failure left it unproven. Prebuilt helpers
(Windows, macOS, and packaged Linux releases) record no permanent `failed-<key>` marker and retry
on the next start; only compiled-from-source helpers record a `failed-<key>` failure for their
version. On Windows, helper publishing retries across transient antivirus locks in 100 ms steps up
to 5 s (bounded by the job's `timeoutMs` deadline, refusing `reservation-held` or `launch-timeout`
without spawning if the deadline expires), allows 15 s for the first cold helper start, and prunes
stale `build-XXXXXX` directories older than 7 days.
`identityProbe().lastFailure()` names the failure behind an `unknown` answer. `exerciseHelper()`
runs the helper verbs from the current version in the helper store, and `policyContext()` reads the Smart App Control state
as context only.

## Helper store

The helper is one versioned artifact per user and platform variant. The helper store is the
folder `TEMRAX_HELPER_STORE` names (an absolute, normalized path) or `.temrax/helpers` in the
user's home folder; tests give each test process a store of its own. Below it one folder per
variant (`win32-x64-python`, `linux-x64`, `linux-arm64`, `darwin-arm64`, `darwin-x64`) holds one folder per version, with the
version's digest in `sha256`.

- **Windows (record 0017, amendment of 2026-12-06).** The keeper is `keeper.py`, run by the
  unchanged, publisher-signed `python.exe` of the pinned CPython embeddable runtime as
  `python.exe -I -S -B keeper.py <verb> …` (isolated, without `site`, writing no bytecode). Both
  come only from the installed platform package `@temrax/keeper-win32-x64`, found through the
  module resolver; the supervisor pins the runtime's 33 files and `keeper.py` by SHA-256
  (`src/windows/runtime-pin.ts`). A version, named by the SHA-256 of the variant and the pins,
  holds exactly those 34 files. Its digest is the SHA-256 of their manifest (`<name> <sha256>`
  lines, sorted). New jobs use only this manifest. Nothing is compiled. A missing
  runtime refuses `helper-runtime-missing` and one that differs from the pins
  `helper-runtime-changed`, before any reservation and without a record: in a checkout,
  `node scripts/keeper-runtime.ts install` puts the pinned runtime into the platform package, the
  only step that downloads it. The Windows package test job also caches the pinned 3.15.2
  archive for the upgrade test. To prepare that fixture before a local Windows test, run
  `node --input-type=module -e "import { prepareUpgradeTest } from './scripts/keeper-runtime.ts'; await prepareUpgradeTest()"`.
  The test reads the archive offline and fails if it is absent. The archive stays outside
  the platform package.
- **macOS.** The optional platform package supplies a signed keeper for Apple Silicon or
  Intel. Diagnosis checks the file against the architecture pin, the logged-in desktop and
  both kernel coalition queries. A failed check blocks use. Each new launch runs this check before reservation.
- **Linux.** The release pins each executable's SHA-256 in `src/posix/linux-pins.ts`.
  Even with a cached copy, a missing or changed installed file refuses a new job before
  reservation. Only contributors running TypeScript directly build from source with
  `cc` and libc headers. The source build has a separate cache key.

Store folders are created with an access of their own (Windows: only the
user) and checked like job directories (owned by the user, writable by no one else, not redirected).
On Windows one start of the checker answers for all folders that are asked about at the same moment,
such as the store, its variant and its version. No answer about a folder is kept for later.

- **Elevated shells (Windows).** An elevated process gives new folders to the Administrators
  group. Store folders the supervisor creates get the user as owner, so the store works from an
  elevated shell. A job directory created there belongs to the Administrators group and is refused
  before any reservation: the cause names the folder (`owner-check`), `temrax doctor` names the
  elevated shell as the likely reason and reports `elevation` as context; it never becomes an
  unconfirmed end.
- **Provisioning** builds a missing version in a temporary folder, runs it once without effect and
  publishes it by renaming the folder to its key; of concurrent provisions one rename wins and all
  get that version. Windows refuses that rename while another program, such as a virus scanner,
  has one of the new files open: while no version exists the rename is tried again for up to five
  seconds, then refused as `helper-publish-failed` with the folder and the advice to start
  again. A version is never rewritten in place: a folder that is not a complete version
  (a link, a missing or changed file) refuses `invalid-helper-artifact`. A failed build of a
  helper that is compiled on the computer is recorded as `failed-<key>` and answers every later
  provisioning of that version; remove that folder to allow one new build. A prebuilt helper (the
  Windows keeper, the macOS keeper, the packaged Linux keeper) keeps no such record: a failed first
  check answers the later provisions of the same process, and the next start of Temrax tries again.
  The first start of a new Windows keeper may take fifteen seconds. Every refusal while provisioning or registering a version comes
  before any reservation and is a `HelperFailure` of the call `provision` (its reason, with the
  folder, as detail): the job is proven not started, never an unconfirmed end.
- **Jobs** record the version they start with (`artifact` in the generation folder: path and
  SHA-256; `jobArtifact(ticket)` reads it) and register a reference beside the versions.
  `inspect`, `reap`, `cancel` and the next start's check of the previous job run exactly the
  recorded version; a missing, changed, incomplete or misplaced one leaves the end `unconfirmed`
  with reason `artifact-unavailable`. A generation started before versions were recorded, or
  recorded with the retired Windows keeper compiled at run time (`win32-x64/<key>/keeper.exe`), is
  inspected with the current version; the retired executable never runs again. Keepers, records and the first cause stay per job.
- **One check before every run.** A job's start, its recovery and the identity probe run a
  version only after one check: the path is a version folder's executable of the variant, the
  variant and version folders pass the ownership and redirection check, the version's `sha256`
  file names the expected digest (on Windows the pinned one), and the version's content has that
  digest. Windows checks all 34 files and refuses extra files, once in a command. For a job recorded with the
  previous Windows version, only its original folder and exact 40-file manifest are accepted.
  The identity probe repeats
  it before every call. A recorded failed build answers before any version of its key. A Windows
  start names the version that stands, checks it when it registers its use, before the reservation,
  and checks it again right before the launch. A refusal at the first check proves the job not
  started. One at the second leaves the reservation to the job's state.
- **Pruning** (after a new version is published) removes a version only when it is not the current
  one, is at least a week old and no job that may still need it references it: a
  job needs its version until its job directory is gone or a later generation was reserved there
  (inspecting even an ended job runs its version).

## Streaming execution

The `./execution` entry exports `nativeExecution`, `wslExecution`, `isSupervised`
and the fixed `UnconfirmedEnd` error. A streaming execution accepts explicit `env`
and UTF-8 `input`, returns separate stdout/stderr, and waits for the platform's
confirmed-end evidence. A deadline or abort requests tree cancellation first.
Output is bounded to 32 MiB; overflow cancels the tree and refuses incomplete output.

On Linux and macOS the keeper passes stdout and stderr on separately, each under back-pressure. It never
blocks on a write: bytes the caller has not taken yet stay held in the keeper, which then reads no
more of that stream, so the workload waits on its own write until the caller reads on. However
slowly the caller reads, the output of a job that ends by itself arrives whole, byte for byte, and
its end is confirmed only after the last byte was passed on. The keeper stops waiting for a caller
only after a stop request (a cancel, an abort) or at the deadline. From then on whatever the caller
does not take at once is dropped and counted in the receipt's lost bytes, and the end is confirmed
with the output `incomplete`; a caller that is gone (its end of a stream closed) is treated the
same at any time. An end confirmed with incomplete output refuses with the error
`output-incomplete`, never as a complete result.
Callers list credential values in `sensitiveValues`, including credentials with arbitrary
environment names or embedded in input. These and recognized credential environment
variables are redacted after joining output chunks; the CLI provider supplies its key explicitly. No streaming
output or input is written to a supervisor job file; the request stores a command
digest. Explicit environment or input on the legacy file-output interface is refused.

The WSL bridge is installed with the package and runs on Linux with the same package
dependencies. The caller supplies its Linux path and the Linux Node executable. Its
stdin/stdout protocol uses bounded length-prefixed frames; workload streams are
base64 payload fields. Only a request-bound response with the actual Linux ticket
and confirmed terminal state permits completion. Lost or malformed transport is
unconfirmed. Existing keeper-loss recovery restrictions remain in effect.
