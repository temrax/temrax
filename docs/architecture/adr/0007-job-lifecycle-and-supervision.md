# 0007 Job lifecycle and process supervision

## Status

The owner confirmed decisions 1–5. Decisions 6–9 establish the scheduling design. Record 0017 amends the environment list of decision 2.

## Context

Long jobs must survive a client restart. A cancellation request and the observed end of a job are different states.

## Decision

1. Provide process supervision as a separate `supervisor` package below `router` and `slots`.
2. Its contract covers starting a job in its own group, process identity, cancelling the process tree, confirmed end and `reap`. Handle Windows, Linux, macOS and WSL separately, and treat Linux containers as Linux environments (record 0017).
3. Confirm the end only when all processes that inherited the pipes have exited. Sending a signal or running `taskkill /T` is insufficient. If the environment cannot confirm the end, return `unconfirmed` and block replacement.
4. For long runs, start a monitor on demand with on-disk state per job. It is not a permanent service. It detaches from the client, is the sole owner per checkout, exits when its last job ends and communicates only over a local user-bound channel. After a monitor crash, `reap` uses process identity to establish the end.
5. Before P1, run a bounded Windows proof without PowerShell covering start, cancellation with a grandchild and orphan, confirmed end and identity after monitor restart. It determines whether a native helper is needed.
6. `slots` manages N load slots and an exclusive window with `cancel` and `reap` in cross-platform Node. Processes run through the supervisor.
7. Resource adapters implement `lease`, `release`, `status`, `cancel` and `reap`. Providers are `postgres-docker`, `compose` and `none`. The slot backend is replaceable.
8. Terminate a protected run only through the slot API's `cancel`. Start a replacement only after confirmed STOP.
9. Set time limits per job in the slot manager and for reviews. Slot count, lanes, acquisition deadline, elapsed-time reporting and job cancellation are separate parameters.

## Consequences

Keep per-job state on the host. Re-estimate P1 after the Windows proof. P3 checks slot cases on Windows and Linux. Delivery packages choose the local channel, partial state at halt and timeout defaults. Job data includes ID, owner, launched processes, bound revision, results, cancellation request and confirmed end. Check Windows child detachment per client before implementing its monitor.
