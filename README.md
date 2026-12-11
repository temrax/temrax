# TEMRAX

**Agents build. Evidence decides.**

Temrax is an open-source project in the category **Verifiable Agentic Delivery**. Its aim is to let a reader trace a delivery decision back to the revision reviewed, the checks that ran and the results they produced.

**Engineered to deliver.** Our manifesto is **Intelligence is probabilistic. Delivery must be verifiable.** The development principle is **Self-hosting. Self-observing. Empirically evaluated.**

Temrax is still before 1.0. The [acceptance standard](docs/architecture/adr/0015-test-bench.md) for the [tested cases](docs/requirements/claims.md) is **mechanics proven, effect not yet measured**. The effect on delivery quality, time and cost remains an open question.

## Installation

[Release 0.4.0][release] ships five commands. Use `route` to request a review, `doctor` to check the host, `observe` to report on deliveries, `slot` to share execution capacity and `verify` to plan and run checks. The [published CLI][cli] refuses the separate `review` and `gate` commands.

Use [Node.js 24.12.0 or later](packages/cli/package.json) on a [tested line][environments]. On Linux and in WSL, install `cc` and the C library headers for the [helper built at first start][gaps]. Install the CLI in your project and run the [host checks][doctor].

```sh
npm install --save-dev --save-exact temrax@0.4.0
npx temrax doctor
```

npm installs the [matching dependencies](docs/delivery/releasing.md#what-ships), including the optional keeper on Windows x64. To use a [published `@temrax/*` package](CHANGELOG.md#packages) directly, install it at the same version. For example, the [router library][library] can run independently of the CLI.

```sh
npm install --save-exact @temrax/router@0.4.0
```

## Support matrix

The [release evidence][environments] distinguishes process supervision from a complete installation. Check the [remaining gaps][gaps] before choosing a host.

| Runtime or platform                                                      | Evidence for 0.4.0                                                                                                                                                                          |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Node.js](packages/cli/package.json)                                     | [24.x from 24.12.0 and 26.x][environments]                                                                                                                                                  |
| [Windows x64][environments]                                              | [Supervision on Windows 11 and Server 2025][environments]. The [clean install smoke test](docs/delivery/releasing.md#windows-install-proof) leaves [full Windows qualification open][gaps]. |
| [Linux x64][environments]                                                | [Supervision in CI][environments]. [No live client review on native Linux][router-gaps].                                                                                                    |
| [WSL2][environments]                                                     | [Supervision with Windows interop disabled][environments] and [a live review on the WSL launcher][probes].                                                                                  |
| [Linux arm64 and Linux containers][environments]                         | [Implemented, unqualified][environments]                                                                                                                                                    |
| [Windows arm64, WSL1, WSL2 with interop enabled and macOS][environments] | [Refused before reservation][environments]                                                                                                                                                  |

For each [router channel][channels], the table lists its [billing routes][billing] and operations. The [read-profile probes][clients] qualify only the listed client versions and launchers on the [tested host](docs/delivery/router-evidence.md#environment).

| Channel                         | Route and operations                                                                                   | Tested client and launcher                                                         |
| ------------------------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| [`openai-agents-api`][channels] | [`api-first`][billing] for [`review` and `role`][channels]                                             | [Direct API, no CLI](docs/delivery/self-hosting.md#cost-bound-from-reported-usage) |
| [`claude-cli`][channels]        | [`api-first` or `subscription-only`][probes] for [`review`][channels]                                  | [2.1.322, Windows native][clients]                                                 |
| [`codex-cli`][channels]         | [`subscription-only`][probes] or a [billing switch from `api-first`][billing] for [`review`][channels] | [0.167.1, Windows native and WSL2][clients]                                        |

The [library tests][router-gaps] cover restricted `qa` writes on [`claude-cli`][channels]. [`temrax route`][route] refuses `qa`. The [release limits](CHANGELOG.md#non-promises) explain what opting into `non-strict` reading means for data protection.

## Component maturity

These are the [stages in Temrax's own development](docs/delivery/self-hosting.md#stage-plan), including work beyond 0.4.0. A `required` control must pass where it applies. An `observing` control [records its result without enforcing it](docs/architecture/adr/0016-self-hosting-and-stages.md). The dates come from [`delivery.stages`](temrax.config.json).

<!-- stage-plan:start -->

| Component    | Stage     | Since      | Evidence                                                                                            |
| ------------ | --------- | ---------- | --------------------------------------------------------------------------------------------------- |
| `stage0-ci`  | required  | 2026-12-01 | [CI checks](docs/delivery/scaffold-evidence.md)                                                     |
| `hooks`      | required  | 2026-12-01 | [Repository checks](docs/delivery/scaffold-evidence.md)                                             |
| `router`     | required  | 2026-12-03 | [Review routing](docs/delivery/self-hosting.md#raising-the-pin-to-pin-3-and-the-router-to-required) |
| `observer`   | observing | 2026-12-03 | [Journal and reports](docs/delivery/observer-evidence.md)                                           |
| `slots`      | observing | 2026-12-04 | [Shared capacity](docs/delivery/slots-evidence.md)                                                  |
| `verify`     | observing | 2026-12-06 | [Verification plans and runs](docs/delivery/verify-evidence.md)                                     |
| `review`     | observing | 2026-12-09 | [Review assignments and verdicts](docs/delivery/review-gate-evidence.md)                            |
| `gate`       | observing | 2026-12-09 | [Merge decisions](docs/delivery/review-gate-evidence.md)                                            |
| `queue-gate` | observing | 2026-12-09 | [Merge queue runs](docs/delivery/self-hosting.md#the-queue-gate-in-the-merge-queue-run)             |

<!-- stage-plan:end -->

### Other evidence from this repository

| Component                                     | What the evidence shows                                                                                                                                                                                                     |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local version control, task format and replay | [Two synthetic cases](docs/delivery/mechanics-replay.md) replayed identically with recorded answers and CI disabled. One merged a ready change and one refused a stale base.                                                |
| Windows process supervision                   | An [early tree kill](docs/delivery/windows-process-proof.md) left an orphan. The [keeper](docs/delivery/windows-python-keeper-proof.md) passed the process containment cases and [ships with 0.4.0](CHANGELOG.md#packages). |
| Git hooks                                     | [Local hooks](.githooks/README.md) check staged changes, commit messages and outgoing history for secrets and blocked text.                                                                                                 |
| Checked GitHub command                        | The [command](scripts/checked-gh.ts) checks submitted Markdown, rendered text and attributes before posting. It also checks the merging account's display name.                                                             |

## Roadmap

| Milestone | Work                                                                                                 | Status                                                                                                    |
| --------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| M1        | [Routing, pricing and process supervision](docs/delivery/router-evidence.md)                         | [Shipped in 0.4.0][release]                                                                               |
| M2        | [Observation and reports](docs/delivery/observer-evidence.md)                                        | [Shipped in 0.4.0][release]                                                                               |
| M3        | [Shared slots and exclusive runs](docs/delivery/slots-evidence.md)                                   | [Shipped in 0.4.0][release]                                                                               |
| M4        | [Verification across two stacks](docs/delivery/verify-evidence.md)                                   | [Shipped in 0.4.0][release]                                                                               |
| M5        | [Single-user review and merge gate](docs/delivery/review-gate-evidence.md)                           | [Accepted and observing](docs/delivery/self-hosting.md#stage-plan), [unreleased](CHANGELOG.md#unreleased) |
| M6        | [Delivery procedure and client adapters](docs/requirements/proc.md)                                  | [Planned](docs/delivery/self-hosting.md#stage-plan)                                                       |
| M7        | [Team operation and merge queue](docs/design/queue-gate.md)                                          | [In progress](docs/delivery/packages.md#m7-cut-1)                                                         |
| M8        | [Operator guidance](docs/requirements/dist.md) and [version 1 acceptance](docs/requirements/prod.md) | [Planned](docs/requirements/bench.md)                                                                     |

## What Temrax does not promise

The [product requirements](docs/requirements/prod.md) exclude these guarantees from every release.

- Byte-exact evidence
- Full regression and cross-browser runs for every delivery
- Sandbox protection outside qualified environments
- Compliance with rules expressed only in text
- Superiority over other methods

[release]: CHANGELOG.md#packages
[environments]: CHANGELOG.md#qualified-environments
[gaps]: CHANGELOG.md#gaps
[cli]: https://github.com/temrax/temrax/blob/v0.4.0/packages/cli/README.md
[doctor]: https://github.com/temrax/temrax/blob/v0.4.0/packages/cli/README.md#temrax-doctor
[route]: https://github.com/temrax/temrax/blob/v0.4.0/packages/cli/README.md#temrax-route
[library]: https://github.com/temrax/temrax/blob/v0.4.0/packages/router/README.md#use-as-a-library
[channels]: https://github.com/temrax/temrax/blob/v0.4.0/packages/router/README.md#providers
[billing]: https://github.com/temrax/temrax/blob/v0.4.0/packages/router/README.md#billing-and-fallback
[clients]: docs/delivery/router-evidence.md#client-qualification
[probes]: docs/delivery/router-evidence.md#product-probes
[router-gaps]: docs/delivery/router-evidence.md#open-gaps

## Decisions, requirements and evidence

The [architecture register](docs/architecture/README.md) records design decisions. The [requirements register](docs/requirements/README.md) defines what each component must do. The [claims table](docs/requirements/claims.md) identifies the test or observation each claim needs, including the cases where a control must refuse an action.

For bugs, questions and proposals, see [Contributing](CONTRIBUTING.md). Report suspected vulnerabilities through the [private reporting channel](SECURITY.md).

Licensed under the [Apache License, Version 2.0](LICENSE). See the [copyright notice](NOTICE).
