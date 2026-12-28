For maintainers of Temrax. You do not need this page to use it.

# Delivery controller

The controller takes a finished pull request from "handed over" to "audited on main" without a
running model. This first version decides, records and simulates.

## What it does

- It stores each handoff in a journal and syncs it to the disk before it acknowledges it. The
  acknowledgement grants no right of admission.
- It reads the world as a whole, and again after anything happened, before each submission.
- It orders the handoffs of a target: satisfied dependencies first, then the order of arrival. A
  priority in a handoff is only shown.
- It names what is missing for a submission and whose it is: a machine check, a reviewer, the
  package owner or the repository owner.
- It waits for the green push audit of exactly the current base commit. A delivery counts only when
  the audit of its own landed commit is green.
- After a crash or a lost answer it reads back what happened before it repeats anything.
- It stops a target at a queue entry, landing or record that no confirmed effect of its own
  explains. It never takes over another record in the place of its own.

## What it never does

It never submits, publishes, merges or authorises a repair. The only writer is a simulated one in
memory. GitHub is only read. Submissions still go through the
[pinned launcher](self-hosting.md#one-delivery).

## Run it

The replay needs no network and no state folder. It plays the five queue attempts of a recorded
pilot and the failure cases, and exits with 1 when an expectation is missed:

```sh
node scripts/delivery-controller/main.ts replay
```

The other commands keep a journal in a folder that you have made, outside every Git checkout:

```sh
node scripts/delivery-controller/main.ts handoff --state <dir> --file <handoff.json>
node scripts/delivery-controller/main.ts status --state <dir>
node scripts/delivery-controller/main.ts watch-once --state <dir> --repository <owner/name>
node scripts/delivery-controller/main.ts reconcile --state <dir> --target <id:ref> --by <name> --note <text>
```

An architect session can [steer](controller-steering.md) the order of the work. `watch-once` reads
GitHub once. `reconcile` records that a person has looked at a stopped target. No command removes a
lock: `lock_left_behind` names the file to delete after looking. `handoffOf` in
[pilot.ts](../../scripts/delivery-controller/pilot.ts) shows the fields of a handoff.

## Switch it off

Delete the state folder. Nothing else depends on it, and the pinned launcher works as before.

## Known limits

- The lock excludes a second writer on this computer only. Another one is noticed by its queue
  entry, and so are the entries of the pinned launcher.
- `watch-once` cannot see the preliminary decision, the review or published records. It reports the
  first two as `not_observed`, so it never reaches a submission.
- GitHub shows a queue entry only once its merge group has a branch. An entry before that is seen
  only for pull requests that were handed over. A merge group that was rebuilt unseen lands as an
  unknown commit and stops the target.
- `watch-once` reads the newest 100 audit runs. An older delivery keeps its last known audit.
- A damaged journal is refused. Only a torn last line is cut off: it was never acknowledged.
- The journal is read whole at each start and is never shortened.
