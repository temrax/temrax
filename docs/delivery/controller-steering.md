For maintainers of Temrax. You do not need this page to use it.

# Steering the delivery controller

An architect session can steer the [delivery controller](controller.md) with commands. A command
changes the order and the amount of work, never whether something is allowed. The worst a wrong one
can do is a detour or a delay.

## Who may steer

Both come from the owner and never from a command:

- **Limits:** `temrax.steering.json` at the base commit of the target says which commands a role may
  give, in which range and for how many hours. This repository has no such file yet, so no command
  counts.
- **Session:** a person gives a session a role with `authorise` and takes it away with `revoke`.

A revoked session ends its running commands at once, and a narrower file ends what it no longer
covers at the next reading. Giving the same right again brings none of them back.

## Commands

| Kind                    | Effect while it runs                                                  |
| ----------------------- | --------------------------------------------------------------------- |
| `put_first`             | These pull requests go first, in this order. One not ready is passed. |
| `gate`                  | Only these may be submitted. Preparation goes on for the others.      |
| `hold`                  | This one is neither prepared nor submitted.                           |
| `set_preparation_limit` | So many places in preparation.                                        |
| `reassign`              | Another owner. Handoffs by anybody else are refused.                  |
| `withdraw`              | Ends a running command.                                               |

Of several gates every one must let a pull request through. Each command names the steering revision
it is based on, which `status` prints. If anything changed since, it is refused. The journal keeps
every command with its answer, also one that reuses the ID of another.

```sh
node scripts/delivery-controller/main.ts what-if --state <dir> --file <command.json>
node scripts/delivery-controller/main.ts command --state <dir> --file <command.json>
```

`what-if` stores nothing. It prints the decisions now and with the command.

## What no command can do

Supply or change evidence, a review, the preliminary decision or an audit. Clear a stop. Submit.
Authorise a repair. Change the policy, the pin, the limits or who is authorised. Touch another
target.

## When no session is there

The controller never waits for one. Only `withdraw` is for good: every other command has an end time
within the granted hours, and after it the normal order applies again. After a `reassign` the package
is free. `anyone` stands for its owner until somebody hands it over and becomes the owner. A new owner
who has handed over by then stays the owner, and a valid attempt stays valid.

## Not in this delivery

- **Proof of the sender.** On one computer under one account the session name is a claim, and the
  journal records the claimed sender. Only the boundary above makes that acceptable, which is one
  more reason not to widen it. Before a real writer exists, the owner decides whether a proof is
  needed.
- **Other resources than places in preparation**, for example "at most two proof runs beside a queue
  group, none during a full run". The controller does not manage them yet. They fit in as a second
  named stock with its own limit, steered by the same command form.
- **A shared limit over several targets.**
