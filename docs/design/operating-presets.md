# Operating presets

Under the [operating modes decision](../architecture/adr/0011-operating-modes-and-gate.md),
the project chooses `operation.mode`. Versions 5 through 7 support both modes. Earlier versions keep
their single-user behaviour. The preset supplies defaults below the protected project. Only
the project can supply the decision to require a server gate and the accounts that can approve.
Filling either in on behalf of the project would grant authority by default.

## Switches and overrides

The table gives the defaults and the project choices for REQ-TEAM-001, REQ-TEAM-002 and
REQ-TEAM-006. Run overrides have a narrower scope than project settings.

<!-- prettier-ignore -->
| Switch | Single-user | Team | Refused in team mode | Permitted twin |
| --- | --- | --- | --- | --- |
| Plan, verdict and gate effect levels | Each defaults to `observing` and can be raised independently | All three `required` | Any one `observing` gives `invalid_document` | State any of the three as `required` |
| Gate location | Local by default, project can require the queue gate | Server decides, local check preliminary | No `queue-gate` decision or an observing one gives `team_queue_gate_required` | Last `queue-gate` record is `required` |
| CI | No required queue workflow by default | Required workflow for pull requests and the merge queue | A later suspension gives `team_queue_gate_required` | A later requirement supersedes an observing record |
| Slots | Local, two load slots, one lane, exclusive window available | Same local pool for local work | More lanes than load gives `invalid_document` | Project can raise load and lanes together |
| Observer journal | `file` | `git-ref` | Run changes destination, `protected_override` | Project can select either local journal destination |
| Router keys | Host supplies values, no credential names by default | Same, only API billing on a server | Run changes credential names, `protected_override`. Server subscription gives `subscription_not_personal` | Project names credentials. A marked personal host can use a subscription outside CI |
| Register | File allowed | Derived from VCS | Project adds a register field to `operation`, `invalid_document` | Use the mode alone to select the register policy |
| Approvers | Empty by default, project can list accounts | Project must list accounts | Missing or empty list gives `team_approvers_required` | One or more distinct accounts |

## Where the decisions take effect

The [queue gate](queue-gate.md#local-and-server-responsibility) already couples the server
decision to the required CI workflow. The last matching entry in `delivery.stages` wins in
list order. A required local gate or a stage for another component cannot substitute for it.
Changing `evidence.store.destination` only selects a store for evidence. It cannot enable CI.
The gate reads the immutable base. A run cannot supply a stage, an account or a different
mode. Checking the live platform for an effective workflow, bypasses and queue support is
the separate doctor check of REQ-TEAM-003.

Both modes inherit `execution.slots` and `credentials.names`. Server concurrency does not
reserve local slots. The route defaults to `api-first`. The [personal-host check](personal-host.md)
applies to both modes at dispatch, including run overrides and fallback. Selecting `team`
does not turn a developer's machine into a server or grant permission to use a subscription.

`observation.destination` selects the local journal. Neither destination publishes it.
The restricted team ref of REQ-OBS-007 is separate. The register form remains open under
REQ-PROC-012. Configuration has no field to choose between issues and pull requests.
