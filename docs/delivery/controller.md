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
- It names what is missing for a submission and whose it is.
- It waits for the green push audit of exactly the current base commit. A delivery counts only when
  the audit of its own landed commit is green.
- After a crash or a lost answer it reads back what happened before it repeats anything.
- It stops a target at a queue entry, landing or record that no confirmed effect of its own
  explains, and never takes another record for its own.

## What it never does

It never submits, publishes, merges or authorises a repair. The only writer is a simulated one in
memory. Submissions still go through the [pinned launcher](self-hosting.md#one-delivery).

## Run it

The replay plays a recorded pilot and the failure cases, without network or state folder. It exits
with 1 when an expectation is missed:

```sh
node scripts/delivery-controller/main.ts replay
```

The other commands keep a journal in a folder that you made, outside every Git checkout:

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

## Compare it with a real queue

```sh
node scripts/delivery-controller/main.ts throughput --file <timeline.json>
```

The file holds the recorded times of packages in the order of their merge groups. The
[recorded row](../../scripts/test/support/delivery-timeline.json) of 28 December shows the
fields. Each handover from one package to the next is played to the real policy. The answer names
when the successor was ready, when it entered and started, when the controller would have submitted
it at the earliest, and the rule that made it later.

- The earliest time leaves out what the submission itself takes, so the real one is later.
- Each handover starts from what really happened to the package before. The delays of a whole day
  would add up and are not the sum of the column.
- Ready means that both admission checks were green at the head. The review is not visible.
- An entry that nobody handed over is listed apart, with the reason that stops the controller.

## Switch it off

Delete the state folder. Nothing else depends on it.

## Known limits

- The lock excludes a second writer on this computer only. Another one, like the pinned launcher, is
  noticed by its queue entry.
- `watch-once` cannot see the preliminary decision, the review or published records, so it never
  reaches a submission.
- GitHub shows a queue entry only once its merge group has a branch. An entry before that is seen
  only for handed-over pull requests. A merge group that was rebuilt unseen lands as an
  unknown commit and stops the target.
- `watch-once` reads the newest 100 audit runs. An older delivery keeps its last known audit.
- A damaged journal is refused. Only a torn last line is cut off: it was never acknowledged.
- The journal is read whole at each start and never shortened.

To be solved before anything real is submitted:

- A reading that was refused is forgotten, so a newer red attempt that only it had seen can be
  missed when the next reading brings the older green one.
- A record that was published and then removed can be published a second time.
- A command that withdraws another one is judged by the limits of the last reading, so it can still
  work shortly after the owner has narrowed them.
