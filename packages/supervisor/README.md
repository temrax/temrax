# Supervisor adapters

Import the Linux/WSL implementation from `@temrax/supervisor/posix`, or the existing Windows
implementation from `@temrax/supervisor/windows`. Both expose `start`, `inspect`, `cancel`,
`reap` and `recover`, with the same ticket and state shape.

```ts
const ticket = await start(
  slotDirectory,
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

Retain the request UUID before starting. A retry returns its original generation; changed
command or deadline data refuses. Each slot directory admits one active generation. Unknown
completion blocks a new request. A restarted client calls `recover(slotDirectory)` and then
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
