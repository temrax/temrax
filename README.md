# TEMRAX

**Agents build. Evidence decides.**

Temrax is an open-source project in the category **Verifiable Agentic Delivery**. Its aim is to let a reader trace a delivery decision back to the revision reviewed, the checks that ran and the results they produced.

**Engineered to deliver.** Our manifesto is simple: **Intelligence is probabilistic. Delivery must be verifiable.** The development principle is **Self-hosting. Self-observing. Empirically evaluated.** We intend to use each component in Temrax's own development as evidence warrants.

## What works today

Temrax is experimental, before 1.0. For the two replay cases below, the mechanics are proven. Their effect on real delivery quality, time and cost has yet to be measured.

| Component                                     | Maturity and evidence                                                                                                                                                                                                                                                                                               |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local version control, task format and replay | **Accepted together for two synthetic cases.** Recorded answers drive the local Git adapter. A ready change merges, and a stale base is refused. Each case produced identical protocols in two fresh repositories. Linux CI checks the run for network access. [Replay evidence](docs/delivery/mechanics-replay.md) |
| Windows process supervision                   | **Proof of feasibility and limits.** A detached group started, but an orphan survived a successful tree kill. After restart, the supervisor could identify the root alone. A native helper is needed for reliable whole-job supervision. [Windows observations](docs/delivery/windows-process-proof.md)             |
| Git hooks                                     | **In use in this repository.** The local hooks check staged changes, commit messages and outgoing history for secrets and blocked text. CI checks the general list against repository history. [Hook coverage](.githooks/README.md)                                                                                 |
| Checked GitHub command                        | **In use for supported GitHub writes.** The command checks submitted Markdown and the text and attributes GitHub renders before posting. Its merge operation also checks the merging account's display name. [Checked command](scripts/checked-gh.ts)                                                               |

The local replay uses recorded answers and disabled CI. It establishes neither live model quality nor production readiness. There is no installable release or supported platform matrix yet.

## Roadmap

| Milestone | Planned work                                                                                  |
| --------- | --------------------------------------------------------------------------------------------- |
| M1        | Route model requests, account for their price and supervise the processes that run them.      |
| M2–M3     | Report observations from a run and manage shared execution capacity.                          |
| M4        | Select verification work and test the selection against a synthetic suite and a second stack. |
| M5        | Bind review and merge decisions to a candidate in single-user operation.                      |
| M6        | Connect planning, definition and delivery through client workflows.                           |
| M7        | Exercise concurrent deliveries, CI and the merge gate in team operation.                      |
| M8        | Complete operator guidance, security review and version 1 acceptance.                         |

## Decisions, requirements and evidence

The [architecture register](docs/architecture/README.md) records design decisions. The [requirements register](docs/requirements/README.md) defines what each component must do. The [claims table](docs/requirements/claims.md) identifies the test or observation each claim needs, including the cases where a control must refuse an action.

For bugs, questions and proposals, see [Contributing](CONTRIBUTING.md). Report suspected vulnerabilities through the [private reporting channel](SECURITY.md).

Licensed under the [Apache License, Version 2.0](LICENSE). See the [copyright notice](NOTICE).
