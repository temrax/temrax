# @temrax/slots

N load slots and one exclusive window per state location, in platform-neutral Node
(REQ-SLOTS-001, REQ-SLOTS-003, REQ-SLOTS-004, REQ-SUP-005 and the requirement that the core needs
neither PowerShell nor WSL; claim 10). Protected runs go through the supervisor; whether a process
lives and whether a run ended is asked of the supervisor, never inferred from time. Records
[0007](../../docs/architecture/adr/0007-job-lifecycle-and-supervision.md) decisions 6, 8 and 9 and
[0008](../../docs/architecture/adr/0008-persistence-and-state.md) decision 2.

```ts
import { openSlots } from '@temrax/slots';
import { executionSettings } from '@temrax/core/execution';

const slots = openSlots({ stateRoot, settings: executionSettings(config) });
const hold = await slots.acquire({ request: 'load', lanes: 1 }, { label: 'verify' });
try {
  const outcome = await hold.run({ executable, cwd, args });
} finally {
  await hold.release();
}
```

## Settings

`settings` is `executionSettings(config)` of `@temrax/core/execution`; each slot parameter acts
alone (REQ-SUP-005): `load` (N), `lanes` (most load slots one hold takes), `exclusive` (whether the
window is offered), `acquisitionDeadlineMs` (longest wait), `runtimeLimitMs` (a hold's runtime
limit), `reportIntervalMs` (elapsed-time reports of a run), `cancelWaitMs` (how long `cancel` waits
for a confirmed end) and `stateDir`. `resources` are bound with `bindResources` and passed as
`resources`; `backend` replaces the file destination of the slot state.

## Admission

- A **load** request of `lanes` L is admitted when the window is free, the load slots already held
  plus L do not exceed the contender's own N, and L of the numbers 1 to N are free; it takes the
  lowest free numbers. The **window** is admitted when no load slot and no window is held. So the
  two exclude each other whichever was acquired first.
- **Arrival order.** A contender is admitted only when no contender that arrived earlier is still
  waiting, whatever either requests; nobody overtakes. A contender that is not admitted at once
  joins the queue; its arrival is the record revision of the write that queued it. An earlier
  contender stops blocking only when the supervisor proves its process ended or its own
  acquisition deadline passed.
- The waiting contender polls until it is admitted, its acquisition deadline passes
  (`deadline_passed`) or its signal aborts (`cancelled`); then it leaves the queue.
- Contenders that share a state location with different N each apply their own N to all load
  slots held there, so no admission exceeds the admitted contender's N. Configure one N per state
  location.

## A hold

`acquire` gives a `Hold`: `acquisition` (32 lowercase hex digits), `entry` (`load` or `window`),
`slots`, `deadline` (the runtime limit, epoch milliseconds) and `environment` (from the resource
leases, never persisted).

- `run(command, { output, report })` starts the command through the supervisor in the hold's job
  directory and waits for its end; the job's time limit is what remains of the runtime limit. It
  refuses `cancel_requested` after a cancellation, `run_active` while an earlier run has no
  confirmed end, `not_holder` in another process. Past the runtime limit the run is cancelled with
  the reason `runtime_limit`. The outcome is `ended` (exit code, output `complete` or
  `incomplete`, the cancel reason or `null`), `launch_failed`, `crash_cleanup`, or `unconfirmed`
  with the supervisor's reason; an unconfirmed run keeps the hold.
- `release()` ends the leases and frees the hold. It refuses `run_active` while the hold's latest
  run has no confirmed end, `end_unconfirmed` while a lease does not report `ended` (the hold
  stays), and `not_holder` in another process.
- `cancelRequested()` tells a holder without a run that a cancellation was requested.

## Cancel, reap and status

- `cancel(acquisition)` is the only way to end a protected run (REQ-SLOTS-003): it records the
  request in the hold, asks the supervisor to stop the hold's job and waits up to `cancelWaitMs`
  for the confirmed end: `ended`, `unconfirmed` (`end_unconfirmed`) or `refused` (`not_held`). The
  hold stays held until its holder releases it or `reap` proves the holder ended.
- `reap()` is the only release after a crash (REQ-SLOTS-001). It releases a hold only when the
  supervisor proves its holder ended, its latest job reached a terminal state (`confirmed-end`,
  `launch-failed`, `crash-cleanup`) and every lease's adapter `reap` reports `ended`; it drops a
  contender whose process is proven ended. Everything else is kept with the reason
  `holder_living`, `holder_unknown`, `run_unconfirmed` or `lease_unconfirmed`. Released entries are
  recorded in `reaped` (the latest 256).
- `status()` reads the record and asks the supervisor about each holder and contender; it writes
  nothing.

## Files

The state location is `slotStateLocation(stateRoot, stateDir)` =
`<stateRoot>/execution/<stateDir>`; it holds only:

- `state.json`: the slot-state record of `@temrax/schema/slot-state`, read as exact UTF-8 (a byte
  order mark or invalid byte refuses) and parsed with `parseSlotState` after every read and before
  every write. A record that does not parse refuses `state_unreadable` and is never replaced; only
  a missing file is the empty state.
- `lock-<token>`: one lock file per caller in the state lock, three lines: the token, the owner's
  process ID and its start identity. A caller holds the lock when its own lock file is the only one
  present. A lock file is removed by its owner, or by another caller once the supervisor proves its
  owner ended; a lock file that does not name an owner exactly, a living owner and an owner the
  supervisor cannot judge keep the lock, and the caller refuses `state_busy` after 60 seconds.
- `pending-<token>` and `state-<token>.tmp`: a caller's files before their rename.

The job directories of protected runs are `<stateRoot>/execution/<stateDir>.jobs/<acquisition>`
(a state folder name never holds a dot), apart from the state location and from the CLI's job
directories; `<…>.jobs/identity` holds the supervisor's Windows helper for identity questions. On
Windows the supervisor builds its helper only in folders that no one but the user may write, so the
state root must be such a folder (as the CLI's state folder below the user's home is).

## Refusals

`SlotRefusal` carries one code: `deadline_passed`, `cancelled`, `window_not_offered`,
`invalid_request`, `state_unreadable`, `state_busy`, `state_conflict`, `identity_unavailable`,
`not_held`, `not_holder`, `run_active`, `cancel_requested`, `resource_refused`, `end_unconfirmed`.

## Boundaries

The slot-state record and the lock files are the external boundary and are read exactly; values
handed in by Temrax modules (settings, adapters, commands) are trusted. All contenders of one
state location must see the same processes (one PID namespace on Linux); a process of another
platform's identity form is never judged ended. A hostile local user with write access to the state
folder is out of scope.
