# Supervisor adapters

Import the Linux/WSL implementation from `@temrax/supervisor/posix`, or the existing Windows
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

The POSIX adapter requires Linux procfs, subreaper support and a local `cc` compiler with libc
headers on first use. C source travels inside the package's JavaScript; no native binary ships.
No root privileges or service installation are needed. WSL2 must have Windows interop disabled:
Windows processes launched through interop cannot be contained by the Linux kernel. WSL1 and
other POSIX kernels refuse before reservation. The environment must stay configured for Linux
workloads throughout the job.

The first argument is the supervisor's job directory (parameter `slot` in the code): the folder
that holds the records of the jobs started there. It is no slot of the slots package.

Retain the request UUID before starting. A retry returns its original generation; changed
command or deadline data refuses. Each job directory admits one active generation. Unknown
completion blocks a new request. A restarted client calls `recover(jobDirectory)` and then
`inspect`, `cancel` or `reap`. Cancellation requests do not themselves mean completion.
The POSIX default deadline is one hour; positive integer milliseconds up to 2147483647 are
accepted. This optional field is specific to the POSIX command.

A detached helper keeps the process tree and output reader across client restarts. Completion
requires no remaining descendants and pipe EOF. A helper crash without a receipt remains
`unconfirmed`, even after reboot; there is no automatic Linux `crash-cleanup` result. Root
identity uses PID and `boot-id:start-ticks`; a signalled root reports 128 plus its signal number.
The output file in the generation directory contains combined stdout/stderr. A storage error
still drains output and reports it incomplete. Paths and arguments must have lossless UTF-8
representations; unsupported native names and ill-formed Unicode refuse rather than normalize.

See the [design](../../docs/delivery/posix-job-containment.md) and the OS acceptance cases in
`test/posix.test.ts`. Checkout-wide slot scheduling is a consumer responsibility; this adapter
retains the existing per-job ownership model.

## The host's supervisor and process identity

The `./host` entry exports `hostSupervisor` (`start`, `inspect`, `cancel`, `recover` of this
platform: Windows, or Linux including WSL 2), `terminalStates` (`confirmed-end`, `launch-failed`,
`crash-cleanup`) and `identityProbe(helperDirectory)`. The probe gives the calling process's
identity as the supervisor records it (Windows: creation time; Linux: `<boot id>:<start ticks>`)
and answers for a recorded identity `living`, `ended` (the operating system proves the process
gone, its PID free or held by another start) or `unknown` (anything not proven, an identity of the
other platform's form included). On Windows the supervisor's native helper is built once into
`helperDirectory`, an absolute folder the user owns, apart from every job directory.
`runEnvironment(extra)` gives a job's environment: `extra` over the caller's, one entry per name as
the platform compares names (Windows without case), leaving out inherited entries a supervised
command cannot receive. The slots package uses this entry and never branches on the platform.

## Streaming execution

The `./execution` entry exports `nativeExecution`, `wslExecution`, `isSupervised`
and the fixed `UnconfirmedEnd` error. A streaming execution accepts explicit `env`
and UTF-8 `input`, returns separate stdout/stderr, and waits for the platform's
confirmed-end evidence. A deadline or abort requests tree cancellation first.
Output is bounded to 32 MiB; overflow cancels the tree and refuses incomplete output.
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
