For contributors and integrators reading `@temrax/slots` internals. Most users install [`temrax`](../../packages/cli/README.md).

# @temrax/slots

N load slots and one exclusive window per state location, in platform-neutral Node
(REQ-SLOTS-001, REQ-SLOTS-003, REQ-SLOTS-004, REQ-SUP-005 and the requirement that the core needs
neither PowerShell nor WSL; claim 10). Protected runs go through the supervisor; whether a process
lives and whether a run ended is asked of the supervisor, never inferred from time. Records
[0007](../architecture/adr/0007-job-lifecycle-and-supervision.md) decisions 6, 8 and 9 and
[0008](../architecture/adr/0008-persistence-and-state.md) decision 2.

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
alone (REQ-SUP-005): `load` (N), `lanes` (most load slots one hold takes; a process may hold
several holds), `exclusive` (whether the window is offered), `acquisitionDeadlineMs` (longest wait,
counted from the `acquire` call), `runtimeLimitMs` (a hold's runtime
limit), `reportIntervalMs` (elapsed-time reports of a run), `cancelWaitMs` (how long `cancel` waits
for a confirmed end) and `stateDir`. `resources` are bound with `bindResources` and passed as
`resources`; `backend` replaces the file destination of the slot state.

## Admission

`acquire(request, { label, resources, signal, queued })` takes `{ request: 'load', lanes }` (`lanes` 1 by
default) or `{ request: 'exclusive' }` for the window. Before anything is written it refuses
`invalid_request` for lanes outside 1 to `lanes` (and to N), a label that is not a lowercase
identifier or an unconfigured resource name, and `window_not_offered` when `exclusive` is off.

- A **load** request of `lanes` L is admitted when the window is free, the load slots already held
  plus L do not exceed the contender's own N, and L of the numbers 1 to N are free; it takes the
  lowest free numbers. The **window** is admitted when no load slot and no window is held. So the
  two exclude each other whichever was acquired first.
- **Arrival order.** A contender is admitted only when no contender that arrived earlier is still
  waiting, whatever either requests; nobody overtakes. A contender that is not admitted at once
  joins the queue; its arrival is the record revision of the write that queued it. An earlier
  contender stops blocking only when the supervisor proves its process ended or its own
  acquisition deadline passed; a contender that ended stays listed until `reap` drops it.
- The waiting contender polls until it is admitted, its acquisition deadline passes
  (`deadline_passed`, checked before every admission) or its signal aborts (`cancelled`); then it
  leaves the queue. Callers see the queue through `status()`, and their own wait through the
  option `queued`: it is called once, right after the request joined the queue, with the
  acquisition and `window`, which is true when the exclusive window is held, requested by this
  request or requested by a contender that arrived earlier. A notice that throws changes nothing.
  The package emits no observation of its own; the caller decides what a wait means.
- Contenders that share a state location with different N each apply their own N to all load
  slots held there, so no admission exceeds the admitted contender's N. Configure one N per state
  location.

## A hold

`acquire` gives a `Hold`: `acquisition` (32 lowercase hex digits), `entry` (`load` or `window`),
`slots`, `deadline` (the runtime limit, epoch milliseconds) and `environment` (from the resource
leases, never persisted).

- `run({ executable, cwd, args, env, inherit }, { output, report })` (both options optional: `output`
  receives each chunk of standard output and error, `report` the elapsed milliseconds every
  `reportIntervalMs`) starts the command through the supervisor (its records in the hold's job
  directory, the command in `cwd`, `env` and the lease environment over the caller's environment,
  or with `inherit: false` exactly `env` and the lease environment, nothing of the caller's own)
  and waits for its end; the job's time limit is what remains of the runtime limit. Before
  anything launches, the run writes the marker `unstarted-<generation>` into the job directory,
  reserves its start in the hold's record (job token of all zeros) in one write that requires no
  recorded cancellation and an unchanged job, and removes the marker right before it calls the
  supervisor (if the marker cannot be removed, it withdraws the reservation and launches nothing);
  until the job replaces the reservation, `cancel`, `release`, `reap` and `status` see a run that
  has not ended. It refuses
  `cancel_requested` after a cancellation, `run_active` while an earlier run has no confirmed end
  or another run of the hold is under way, `not_held` once the hold is being released or released,
  `not_holder` for a hold of another process. Past the runtime limit the run is cancelled with the
  reason `runtime_limit`: the hold stays, `cancelRequested()` is then true and a further run
  refuses `cancel_requested`. The outcome is `ended` (exit code, output `complete` or
  `incomplete`, the cancel reason or `null`), `launch_failed`, `crash_cleanup`, or `unconfirmed`
  with the supervisor's reason; an unconfirmed run keeps the hold. When the supervisor's helper
  failed, `launch_failed` and `unconfirmed` carry `helper`, the failure with its cause; a helper
  failure before anything was reserved refuses the run `helper_start_failed` or `policy_blocked`.
- `release()` ends the leases and frees the hold. It refuses `run_active` while a run of the hold
  is under way or its latest run has no confirmed end, `end_unconfirmed` while a lease does not
  report `ended` (the hold stays), `not_held` once released, and `not_holder` when the record names
  another process as holder.
- `cancelRequested()` (a promise of a boolean) tells a holder without a run that a cancellation
  was requested.

## Cancel, reap and status

- `cancel(acquisition)` is the only way to end a protected run (REQ-SLOTS-003): it records the
  request in the hold, asks the supervisor to stop the hold's job and waits up to `cancelWaitMs`
  for the confirmed end: `ended`, `unconfirmed` (`end_unconfirmed`) or `refused` (`not_held`, also
  for a waiting contender's acquisition). A hold without a run is `ended` once its holder released
  it within the wait, and also once an operator release removed the hold (whose end then rests on
  the operator's statement). The hold stays held until its holder releases it, `reap` proves the
  holder ended, or the operator releases it. Every other way to end a protected run through this
  package refuses while the run has no confirmed end: `release` and a second `run` (`run_active`),
  `reap` (`holder_living` or `run_unconfirmed`), the operator release (`run_active` while the
  supervisor still works on the job). While `slot run` or `verify` holds its slot, the CLI routes
  SIGINT and SIGTERM through this API. Verification also aborts pending waits and reaps
  its configured folder before the first acquisition. Use `temrax slot status --state-dir <name>`
  to inspect a separate verification folder. The same selector applies to `cancel`,
  `reap` and `release`. Direct operating-system kills and
  calls to the supervisor below this API remain outside its control.
- `reap()` is the release after a crash (REQ-SLOTS-001); the operator release below is its
  operator-confirmed form for one hold and has the same precondition (the holder proven ended). It
  releases a hold only when the
  supervisor proves its holder ended, its latest job reached a terminal state (`confirmed-end`,
  `launch-failed`, `crash-cleanup`; never older than the job the record names; a reserved start
  whose generation never appeared is no job only when its holder ended and its `unstarted` marker
  still stands, since only the holder starts jobs and it removes the marker right before the
  launch; without the marker the launch may have begun and the hold is kept) and every lease's
  adapter `reap` reports `ended`; it drops a
  contender whose process is proven ended. Everything else is kept with the reason
  `holder_living`, `holder_unknown`, `run_unconfirmed` or `lease_unconfirmed`. Released entries are
  recorded in `reaped` (the latest 256). It answers `{ released, kept }`: the released entries as
  recorded, and each kept hold with its acquisition, entry and reason (living contenders are not
  listed).
- `operatorRelease(acquisition, { record })` is the operator's release of a hold that `reap` can
  never end, with the supervisor's positive evidence that no helper of its job works any more:
  no job, a terminal job, a reserved start whose generation never appeared and whose not-started
  marker is gone (the supervisor publishes a generation before it starts any process), or an
  unconfirmed end whose helper the supervisor proved ended (`keeper-lost`, `witness-lost`); and a
  lease whose end its adapter cannot confirm. It refuses `not_held`; `holder_living` or
  `holder_unknown` unless the supervisor proves the holder ended; and `run_active` for every
  other state of the hold's job: running, reserved, stop requested, an unconfirmed end whose
  helper may still work (a failed output reader, an identity the operating system did not
  answer, records that do not fit), and unreadable job records without a matching saved end. A
  job directory counts as absent only when the operating system says that it does not exist; a
  lookup that fails otherwise (no access, no folder) is a job whose records cannot be read.
  `cancel` ends a job the supervisor still works on. Otherwise it first hands the entry
  (acquisition, entry, label, holder, `job`: `none`, `ended`, `unconfirmed` or
  `start_unconfirmed`, and `leases`, the resources the hold records leases of) to `record`;
  when `record` throws, nothing changes. Then it asks each lease's adapter to `reap` (ended leases
  leave the record, as in `reap`) and removes the hold as `reap` does, against the current record
  and its holder, recorded in `reaped` with the reason `holder_ended`, which the supervisor
  proved. The answer adds `leasesUnconfirmed`, the leases whose end their adapter did not confirm.
  The entry is written before anything is attempted: a concurrent `reap` that removed the hold
  first makes the answer `not_held`, so the log names attempts and the answer names the outcome.
  The job directory of a job whose end is not confirmed stays. Before calling it, the operator
  confirms through the operating system that no process of the job remains, or that what an
  unconfirmed lease made was removed.
- A damaged job record can otherwise strand a slot after the holder has died. On a terminal
  answer the slot API saves the end for that acquisition, generation and token. Only after
  the holder is proven dead may recovery use this evidence for an unreadable job. A missing
  or mismatched end, a newer generation or a failed output reader still blocks recovery.
  This evidence neither cancels a job nor proves the end of any lease.
- `status()` reads the record and asks the supervisor about each holder and contender; it writes
  nothing. It answers `revision`, `holds` (acquisition, entry, label, slots, holder, `holderState`
  `living`, `ended` or `unknown`, times, `running`, cancel request), `waiting` (acquisition, label,
  request, arrival, deadline, `holderState`) and `reaped`.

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
directories. An `ended-N` file in a job directory records the acquisition, generation and token
after the supervisor confirmed the end. Missing, partial or mismatched files grant nothing.
`<…>.jobs/identity` holds the supervisor's Windows helper for identity questions. On
Windows the supervisor builds its helper only in folders that no one but the user may write, so the
state root must be such a folder (as the CLI's state folder below the user's home is).

## Refusals

`SlotRefusal` carries one code: `deadline_passed`, `cancelled`, `window_not_offered`,
`invalid_request`, `state_unreadable`, `state_busy`, `state_conflict`, `identity_unavailable`,
`helper_start_failed`, `policy_blocked`, `not_held`, `not_holder`, `run_active`, `cancel_requested`,
`resource_refused`, `end_unconfirmed`. A refusal the supervisor's helper caused carries `helper`,
the failure with its cause.

## Boundaries

The slot-state record and the lock files are the external boundary and are read exactly; values
handed in by Temrax modules (settings, adapters, commands) are trusted. All contenders of one
state location must see the same processes (one PID namespace on Linux); a process of another
platform's identity form is never judged ended. A hostile local user with write access to the state
folder is out of scope.
