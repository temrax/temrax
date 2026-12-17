# TEMRAX

**Agents build. Evidence decides.**

Temrax is an open-source project in the category **Verifiable Agentic Delivery**. Its aim is to let a reader trace a delivery decision back to the revision reviewed, the checks that ran and the results they produced.

**Engineered to deliver.** Our manifesto is **Intelligence is probabilistic. Delivery must be verifiable.** The development principle is **Self-hosting. Self-observing. Empirically evaluated.**

Temrax is still before 1.0. The [acceptance standard](docs/architecture/adr/0015-test-bench.md) for the [tested cases](docs/requirements/claims.md) is **mechanics proven, effect not yet measured**. The effect on delivery quality, time and cost remains an open question.

## Installation

The short path below belongs to this development build. For the published CLI see
[the 0.9.0 instructions](https://github.com/temrax/temrax/blob/v0.9.0/README.md#installation).
Use Node.js 24.12 or a later 24.x, or Node.js 26.x, Git and a signed-in GitHub CLI.

## First pull request

Start with an existing GitHub project on its current `main` branch. This example uses
Vitest, an npm version 3 lockfile and an unprotected default branch you can update.
Start from the trusted project root. With a distribution that includes this build,
`npx temrax init` installs and runs the tool in npm's cache if there is no project
copy. Check the package name and version at the npm prompt. The published 0.9.0
build still requires the [previous delivery commands](https://github.com/temrax/temrax/blob/v0.9.0/README.md#first-pull-request).
If your trusted installation is already on PATH, run

```sh
temrax init
```

Setup checks the project, GitHub access and process supervision. It writes the
instructions for Codex and [Antigravity](https://antigravity.google/docs/rules/)
in `AGENTS.md`. Claude Code imports them through `CLAUDE.md` and gets local read
restrictions. Setup preserves existing instructions and stops on conflicting settings.
New single-user projects require verification and the gate. Use Git and GitHub CLI
from their standard installation locations. On a blocked launcher, run [doctor][doctor].

Open the project in your client and give it the task, for example
“Commit the setup on main, then fix the empty-cart total and deliver the change.”

The agent uses an external Temrax installation and obtains any required reviews.
It installs locked Node tools in a new worktree. For Python it creates a trusted
external environment with `venv --copies`, installs pytest and the project's dependencies,
then activates it. Verification hashes a regular interpreter file and refuses symlinks.
An explicit `TEMRAX_PYTHON` takes precedence over the active environment. It runs `temrax deliver` on the pushed branch. Temrax finds
the one ready pull request on that branch, verifies the checked-out commit and
passes the evidence to the gate. Only the checked head can land. A moved base
requires a fresh check. On `update_unconfirmed`, inspect GitHub before writing again.

See [compatibility](docs/delivery/compatibility.md) for the expert commands,
[the Node adapter](packages/stack-node/README.md#static-checks) for lockfile support
and [the CLI manual][cli] for team delivery and diagnostics.

## Support matrix

The [release evidence][environments] distinguishes process supervision from a complete installation. Check the [remaining gaps][gaps] before choosing a host.

| Runtime or platform                                                      | Evidence for 0.9.0                                                                                                                                                                          |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Node.js](packages/cli/package.json)                                     | [24.x from 24.12.0 and 26.x][environments]                                                                                                                                                  |
| [Windows x64][environments]                                              | [Supervision on Windows 11 and Server 2025][environments]. The [clean install smoke test](docs/delivery/releasing.md#windows-install-proof) leaves [full Windows qualification open][gaps]. |
| [Linux x64][environments]                                                | [Supervision in CI][environments]. [No live client review on native Linux][router-gaps].                                                                                                    |
| [WSL2][environments]                                                     | [Supervision with Windows interop disabled][environments] and [a live review on the WSL launcher][probes].                                                                                  |
| [Linux arm64 and Linux containers][environments]                         | [Implemented, unqualified][environments]                                                                                                                                                    |
| [Windows arm64, WSL1, WSL2 with interop enabled and macOS][environments] | [Refused before reservation][environments]                                                                                                                                                  |

For each enabled [review channel][channels], the table lists its [billing routes][billing] and operations. The [read-profile probes][clients] qualify only the listed client versions and launchers on the [tested host](docs/delivery/router-evidence.md#client-qualification).

| Channel                         | Route and operations                                                                                   | Tested client and launcher                                                         |
| ------------------------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| [`openai-agents-api`][channels] | [`api-first`][billing] for [`review` and `role`][channels]                                             | [Direct API, no CLI](docs/delivery/self-hosting.md#cost-bound-from-reported-usage) |
| [`claude-cli`][channels]        | [`api-first` or `subscription-only`][probes] for [`review`][channels]                                  | [2.1.322, Windows native][clients]                                                 |
| [`codex-cli`][channels]         | [`subscription-only`][probes] or a [billing switch from `api-first`][billing] for [`review`][channels] | [0.167.1, Windows native and WSL2][clients]                                        |

Google review remains [disabled and unqualified in this project][gaps]. [Review profile selection](packages/cli/README.md#temrax-review) checks eligibility before a call.

The [library tests][router-gaps] cover restricted `qa` writes on [`claude-cli`][channels]. [`temrax route`][route] refuses `qa`. The [release limits](CHANGELOG.md#non-promises) explain what opting into `non-strict` reading means for data protection.

## Component maturity

See [the stage plan](docs/delivery/self-hosting.md#stage-plan) and the
[project configuration](temrax.config.json) for each component’s status and evidence.
In this repository the protected merge queue requires both CI and the [server gate](docs/design/queue-gate.md).

| Stage     | Components in this repository                                 |
| --------- | ------------------------------------------------------------- |
| Required  | Stage 0 CI, hooks, router, server verification and queue gate |
| Observing | Observer, slots, standalone review and local gate             |

[Operating presets](docs/design/operating-presets.md) define the defaults for other projects.
Single-user deliveries take their scope from the repository and their order from the pull request.
[Teams](docs/delivery/github-team.md) also bind a contract and a confirmation.

### Other evidence from this repository

| Component                                     | What the evidence shows                                                                                                                                                                                                     |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local version control, task format and replay | [Two synthetic cases](docs/delivery/mechanics-replay.md) replayed identically with recorded answers and CI disabled. One merged a ready change and one refused a stale base.                                                |
| Windows process supervision                   | An [early tree kill](docs/delivery/windows-process-proof.md) left an orphan. The [keeper](docs/delivery/windows-python-keeper-proof.md) passed the process containment cases and [ships with 0.9.0](CHANGELOG.md#packages). |
| Git hooks                                     | [Local hooks](.githooks/README.md) check staged changes, commit messages and outgoing history for secrets and blocked text.                                                                                                 |
| Checked GitHub command                        | The [command](scripts/checked-gh.ts) checks raw platform text before posting. It also checks the merging account's display name.                                                                                            |

## Development

The [changelog](CHANGELOG.md) distinguishes the published packages from current development.
See [delivery packages](docs/delivery/packages.md) for work in progress, the
[submission procedure](docs/delivery/self-hosting.md#one-delivery) for contributing and
[server evidence](docs/delivery/m7-evidence.md) for the limits of the merge checks.

## What Temrax does not promise

The [product requirements](docs/requirements/prod.md) exclude these guarantees from every release.

- Byte-exact evidence
- Full regression and cross-browser runs for every delivery
- Sandbox protection outside qualified environments
- Compliance with rules expressed only in text
- Superiority over other methods

[release]: CHANGELOG.md#090
[environments]: CHANGELOG.md#qualified-environments
[gaps]: CHANGELOG.md#gaps
[cli]: packages/cli/README.md
[doctor]: packages/cli/README.md#temrax-doctor
[route]: packages/cli/README.md#temrax-route
[library]: packages/router/README.md#use-as-a-library
[channels]: packages/router/README.md#providers
[billing]: packages/router/README.md#billing-and-fallback
[clients]: docs/delivery/router-evidence.md#client-qualification
[probes]: docs/delivery/router-evidence.md#product-probes
[router-gaps]: docs/delivery/router-evidence.md#open-gaps

## Decisions, requirements and evidence

The [architecture register](docs/architecture/README.md) records design decisions. The [requirements register](docs/requirements/README.md) defines what each component must do. The [claims table](docs/requirements/claims.md) identifies the test or observation each claim needs, including the cases where a control must refuse an action.

For bugs, questions and proposals, see [Contributing](CONTRIBUTING.md). Report suspected vulnerabilities through the [private reporting channel](SECURITY.md).

Licensed under the [Apache License, Version 2.0](LICENSE). See the [copyright notice](NOTICE).
