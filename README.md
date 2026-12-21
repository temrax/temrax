# TEMRAX

**Agents build. Evidence decides.**

Temrax is an open-source project in the category **Verifiable Agentic Delivery**. Its aim is to let a reader trace a delivery decision back to the revision reviewed, the checks that ran and the results they produced.

**Engineered to deliver.** Our manifesto is **Intelligence is probabilistic. Delivery must be verifiable.** The development principle is **Self-hosting. Self-observing. Empirically evaluated.**

Temrax is still before 1.0. The [acceptance standard](docs/architecture/adr/0015-test-bench.md) for the [tested cases](docs/requirements/claims.md) is **mechanics proven, effect not yet measured**. The effect on delivery quality, time and cost remains an open question.

## Installation

These instructions use [Temrax 0.10.6][release]. For an earlier installation,
follow the instructions for [0.10.3](https://github.com/temrax/temrax/blob/v0.10.3/README.md#installation),
[0.10.2](https://github.com/temrax/temrax/blob/v0.10.2/README.md#installation),
[0.10.1](https://github.com/temrax/temrax/blob/v0.10.1/README.md#installation),
[0.10.0](https://github.com/temrax/temrax/blob/v0.10.0/README.md#installation)
or [0.9.0](https://github.com/temrax/temrax/blob/v0.9.0/README.md#installation)
until you upgrade. Use Node.js 24.x from 24.12.0 or 26.x, Git and a signed-in
GitHub CLI. Install Git and GitHub CLI in their standard locations.
If Temrax is already installed, `temrax --version` or `temrax -v` shows its version.

## First pull request

Start in the trusted root of an existing GitHub project on its current `main`.
This example uses Vitest, an npm version 3 lockfile and an unprotected default
branch you can update. Run

```sh
npx temrax@0.10.6 init
```

Check the package name and version at the npm prompt. Setup detects the stack
and client commands on PATH, then checks GitHub access and process supervision.
Setup writes the project files even if it finds no client command.
It writes instructions for Codex and [Antigravity](https://antigravity.google/docs/rules/)
in `AGENTS.md`. Claude Code imports them through `CLAUDE.md` and gets local read
restrictions. Setup preserves existing instructions and stops on conflicting settings.
A successful interactive setup shows the next step. Review the four setup files.
New single-user projects require verification and the gate. If the launcher
check fails, run [doctor][doctor]. Temrax checks the launcher in a private
work folder under `~/.temrax/state/tmp`. If the check reports other accounts
can write there, inspect the folder permissions before retrying.

For help without starting a delivery, use `npx temrax@0.10.6 deliver --help`.

Open the project in your client and give it a task such as
“Check the setup and push those files to main. Then fix the empty-cart total,
test it and deliver the change. Stop if a check refuses the delivery.”

The agent installs locked dependencies in a clean checkout, obtains any required
reviews and runs [`temrax deliver`](packages/cli/README.md#temrax-deliver)
from a trusted installation outside the project. It can use
`npx temrax@0.10.6 deliver` when the project has no local copy.
Temrax finds the ready pull request, verifies the pushed commit and passes the
result to the gate. A moved base requires a fresh check. On `update_unconfirmed`,
inspect GitHub before writing again.

A new project requires no review. [Turn on review](packages/cli/README.md#turn-on-review)
to have a model of another family check each change before it is merged.

Temrax reads the optional test locations in Vitest 5.1.2 listings. Its verification
reports stay outside the checkout. Leave Git's line ending settings in place.
A mix of LF and CRLF can pass when Git's built-in check-in conversion
produces the committed file.
If delivery stops with `dirty_tree_line_endings`, inspect `git ls-files --eol`
and the committed `text` and `eol` attributes for the affected files.
For `dirty_tree`, check for edited, staged or untracked files before retrying.

For Python, the agent creates a trusted external environment with `venv --copies`,
installs pytest and the project's dependencies there and activates it. Verification
requires a regular interpreter file. An explicit `TEMRAX_PYTHON` takes precedence.

See [compatibility](docs/delivery/compatibility.md) for the expert commands,
[the Node adapter](packages/stack-node/README.md#static-checks) for lockfile support
and [the CLI manual][cli] for team delivery and diagnostics.

## Support matrix

The [release evidence][environments] distinguishes process supervision from a complete installation. Check the [remaining gaps][gaps] before choosing a host.

| Runtime or platform                               | Evidence available for 0.10.6                                                                                                                                                |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Node.js](packages/cli/package.json)              | [24.x from 24.12.0 and 26.x][environments]                                                                                                                                   |
| Windows x64                                       | Supervision on Windows 11 and Server 2025, an [install check](docs/delivery/releasing.md#windows-install-proof) and [0.10.4 installation runs][installs]. [Gaps][gaps].      |
| Linux x64                                         | Supervision in CI. The supervisor includes a static helper. [Live client review remains open][router-gaps].                                                                  |
| WSL2 x64                                          | Supervision with Windows interop disabled, [a live review on the WSL launcher][probes] and [0.10.1 installation runs][installs].                                             |
| Linux arm64 and Linux containers                  | [Implemented, unqualified][gaps].                                                                                                                                            |
| macOS 26 and 15                                   | [Hosted product run on 0.10.0](https://github.com/temrax/temrax/actions/runs/50499293024). Apple Silicon passed on both systems. Intel passed on 26 and remains best effort. |
| Windows arm64, WSL1 and WSL2 with interop enabled | [Unsupported][gaps].                                                                                                                                                         |

macOS needs a logged-in desktop and two undocumented kernel interfaces. The
hosted process checks used administrator accounts with system integrity
protection disabled. The keeper had no quarantine attribute. A
[hosted delivery][installs] merged a pull request on macOS 26 and on macOS 27
under the same kind of account. The run on a private Mac with a standard account and
protection enabled is still open.

### Review channels

The [router][channels] supports these channels. Each project selects its own
profiles and data permissions. See [billing and fallback][billing] for the
conditions on switching from API to subscription.

| Channel             | Billing             | Operations   |
| ------------------- | ------------------- | ------------ |
| `openai-agents-api` | API                 | Review, role |
| `gemini-api`        | API                 | Review       |
| `agy-cli`           | Subscription        | Review       |
| `codex-cli`         | Subscription        | Review       |
| `claude-cli`        | API or subscription | Review, QA   |

In [this repository](temrax.config.json) OpenAI reviews changes by Claude Code
and Antigravity. Google reviews changes by Codex. [Profile selection](packages/cli/README.md#temrax-review)
checks eligibility before a call. [Client qualification][clients] applies to
the recorded launcher and version. The [Windows writing probes](docs/delivery/router-evidence.md#writing-probes)
cover specific file operations. See the [release limits](CHANGELOG.md#non-promises)
and [remaining gaps][gaps] before choosing a read profile.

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

| Component                                     | What the evidence shows                                                                                                                                                                                                      |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local version control, task format and replay | [Two synthetic cases](docs/delivery/mechanics-replay.md) replayed identically with recorded answers and CI disabled. One merged a ready change and one refused a stale base.                                                 |
| Windows process supervision                   | An [early tree kill](docs/delivery/windows-process-proof.md) left an orphan. The [keeper](docs/delivery/windows-python-keeper-proof.md) passed the process containment cases and [ships with 0.10.6](CHANGELOG.md#packages). |
| Git hooks                                     | [Local hooks](.githooks/README.md) check staged changes, commit messages and outgoing history for secrets and blocked text.                                                                                                  |
| Checked GitHub command                        | The [command](scripts/checked-gh.ts) checks raw platform text before posting. It also checks the merging account's display name.                                                                                             |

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

[release]: CHANGELOG.md#0106
[environments]: CHANGELOG.md#qualified-environments
[installs]: docs/delivery/guarantees.md#installation-runs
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

The [guarantee table](docs/delivery/guarantees.md) explains which checks a green delivery covers. Read the [open gaps for 1.0](docs/delivery/gaps.md) for limits on team approvals, client isolation and platform evidence.

The [architecture register](docs/architecture/README.md) records design decisions. The [requirements register](docs/requirements/README.md) defines what each component must do. The [claims table](docs/requirements/claims.md) identifies the test or observation each claim needs, including the cases where a control must refuse an action.

For bugs, questions and proposals, see [Contributing](CONTRIBUTING.md). Report suspected vulnerabilities through the [private reporting channel](SECURITY.md).

Licensed under the [Apache License, Version 2.0](LICENSE). See the [copyright notice](NOTICE).
