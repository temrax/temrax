# TEMRAX

**Agents build. Evidence decides.**

Temrax is an open-source, provider-neutral CLI for verifiable agentic software delivery.

It verifies that tests, independent code reviews and required approvals still apply to the exact change about to merge.

Works with Codex, Claude Code and Antigravity.

[Quickstart](#installation) · [CLI reference][cli] · [Client trials](docs/delivery/client-runs.md) · [Release notes][release] · [Apache 2.0](LICENSE)

## The tests passed. Then `main` changed.

Your agent fixes a bug that lets customers order more items than you have in stock.
The tests pass. A second pull request changes how you count inventory and merges first.
Can you still use the original test result?

Temrax reads the merge policy from the base branch. It runs the required checks or reuses
a matching result, then checks the evidence against the proposed merge.

<!-- prettier-ignore -->
| What changed | How the gate responds |
| --- | --- |
| A non-overlapping change on `main` affects the tests | Stops with `verify_stale`. Include the new base and verify again. |
| An empty commit gives the same code a new commit ID | Can reuse the passing run if the tree, contract, plan, inputs, tools, environment and records still match in this checkout. |
| A required reviewer requests changes | Stops with `changes_requested`, even if every test passed. |

[See the delivery tests](packages/cli/test/deliver.test.ts) · [Inspect the gate decisions](packages/gate/test/bench-table.test.ts)

## Installation

Use Node.js 24.x (24.12.0 or later) or 26.x with npm. Install Git and GitHub CLI in their
standard locations and sign in to GitHub CLI.

Run [Temrax 1.0.0][release] directly from npm to see the options without starting a delivery.

```sh
npx temrax@1.0.0 deliver --help
```

### GitHub Enterprise in the development version

Single-user support is built for GitHub Enterprise, proven against recorded answers, not yet on a real server.
See [host confirmation and limits](docs/design/vcs-github.md#github-enterprise-for-one-user)
for `*.ghe.com` and Enterprise Server 3.21 or newer. The published 1.0.0 commands below use github.com.

## First pull request

Use a trusted test repository where you can update the unprotected default branch, `main`.
Keep existing branch protections in place. This example uses TypeScript, Vitest and a
`package-lock.json` with `lockfileVersion` 3. See [other stacks and platforms](#support-matrix).

### 1. Set up the repository

Start at the repository root on the current `main`, with no local copy of Temrax installed.

```sh
npx temrax@1.0.0 init
```

Review `temrax.config.json`, `AGENTS.md`, `CLAUDE.md` and `.claude/settings.json`.
Commit and push just those setup files to `main`. The default single-user configuration
requires verification and a [local merge gate](docs/design/gate.md). Code reviews are opt-in.

### 2. Give your agent a task

Adapt this prompt to your project. Asking for delivery authorizes the agent to merge.

> Fix the stock check. With four items available, ordering five must fail without changing
> stock. Ordering four must succeed and leave zero. Test both cases, open a pull request
> and deliver it with Temrax. Show me the merge decision and the evidence behind it.

### 3. Read the merge decision

Your agent fetches `main`, installs locked dependencies and marks the pull request ready.
It runs `deliver` at the root of a clean checkout of the pushed branch.
**This command can merge the pull request.**

```sh
npx temrax@1.0.0 deliver
```

Temrax looks for exactly one ready pull request from this branch to the same repository's
`main`. On a confirmed merge, the JSON result includes `"outcome":"merged"`, the base and head
commits, the merge tree and the verification record's digest (`green`).

If you see `update_unconfirmed`, check GitHub before retrying. The update may already have
landed. See the [delivery guide](packages/cli/README.md#temrax-deliver) and [diagnostics](packages/cli/README.md#temrax-doctor).

## Beyond the first pull request

- **Plan the work.** The [agent instructions](packages/cli/src/procedure.ts) use SPEC to
  break down a request, DEFINE to set acceptance criteria and SHIP to deliver a change.
  You can also require a [QA plan](packages/cli/README.md#temrax-qa) for changes to specific files.
- **Require code review.** Assign a reviewer from a different model family to selected paths.
  The [router](packages/router/README.md#providers) supports OpenAI, Anthropic and Google.
  Choose [what each provider can see](packages/router/README.md#review-view-and-data-release)
  and [how calls are billed](packages/router/README.md#billing-and-fallback).
- **Measure delivery.** Use [`temrax observe`](packages/cli/README.md#temrax-observe) to
  inspect recorded activity, elapsed time, cost estimates and gaps in the data.
- **Enforce checks on GitHub.** A local gate only covers merges through Temrax. This repository
  [uses Temrax on its own pull requests](docs/delivery/self-hosting.md) and requires CI and
  an independent [server check](docs/design/queue-gate.md) in the GitHub merge queue.

## Support matrix

<!-- prettier-ignore -->
| Area | Scope |
| --- | --- |
| [Node.js and TypeScript](packages/stack-node/README.md) | Node.js test runner, Vitest and Playwright. npm lockfile v3 or pnpm lockfile v9. |
| [Python](packages/stack-python/README.md) | pytest in a trusted external environment created with `venv --copies`. The CLI still requires Node.js. |
| [Windows, Linux and WSL2](docs/delivery/guarantees.md#platform-evidence) | First deliveries from npm were merged on Windows 11 x64 and WSL2 x64. Process supervision tested on Windows x64, Linux x64 in CI and WSL2 x64 with Windows interop disabled. |
| [macOS and other environments](docs/delivery/gaps.md#qualification) | A complete delivery was merged on GitHub-hosted macOS 26 and 27. Full delivery on a standard macOS account remains unverified. Linux arm64 and containers still need qualification. |
| [Team mode](docs/delivery/github-team.md) | Offline tests cover approvals. A [live team merge with a GitHub App](docs/delivery/gaps.md#team-and-review) has yet to pass. |

## Evidence and limits

**Intelligence is probabilistic. Delivery must be verifiable.**

In [three assisted GitHub trials](docs/delivery/client-runs.md), Codex, Claude Code and
Antigravity each implemented the inventory change. **Each implementation passed 14 independent checks**,
including one that verified the stock count stayed unchanged after a rejected order.

We call this approach **Verifiable Agentic Delivery**. You can trace a merge decision to the
checks that passed. You still decide whether those checks cover the right behavior.

For the [tested cases](docs/requirements/claims.md), the verdict is
**mechanics proven, effect not yet measured**. These trials don't establish whether Temrax
improves quality, saves time or reduces cost.

[Guarantees and exclusions][guarantees] · [Known gaps](docs/delivery/gaps.md) · [Architecture decisions](docs/architecture/README.md) · [Requirements](docs/requirements/README.md)

## Contributing

[Open an issue](https://github.com/temrax/temrax/issues/new/choose) to report a bug, ask a
question or propose a change. The project currently accepts [outside contributions](CONTRIBUTING.md)
through issues only. Please [report security concerns privately](SECURITY.md).

Licensed under the [Apache License, Version 2.0](LICENSE). See [NOTICE](NOTICE).

[![Main audit](https://github.com/temrax/temrax/actions/workflows/main-audit.yml/badge.svg?branch=main)](https://github.com/temrax/temrax/actions/workflows/main-audit.yml)

**TEMRAX · Engineered to deliver.**

[release]: CHANGELOG.md#100
[cli]: packages/cli/README.md
[guarantees]: docs/delivery/guarantees.md
