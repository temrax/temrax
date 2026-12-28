# TEMRAX

**Agents build. Evidence decides.**

Temrax is an open-source, provider-neutral CLI for verifiable agentic software delivery.

It verifies that tests, independent code reviews and required approvals still apply to the exact change about to merge.

Works with Codex, Claude Code and Antigravity.

Your coding agent pushes a change. Temrax runs your tests itself, on exactly that code, and merges only that commit. If a test still fails on a second run, or no test ran, nothing is merged and Temrax says why.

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
| A non-overlapping change on `main` affects the tests | Stops. Include the new base and verify again. In a simple npm and Vitest project `deliver` can do this once for you. |
| An empty commit gives the same code a new commit ID | Can reuse the passing run if the tree, contract, plan, inputs, tools, environment and records still match in this checkout. |
| A required reviewer requests changes | Stops with `changes_requested`, even if every test passed. |

[See the delivery tests](packages/cli/test/deliver.test.ts) · [Inspect the gate decisions](packages/gate/test/bench-table.test.ts)

Temrax runs on your own computer, for one person on github.com or [other Git hosts](docs/delivery/other-hosts.md). Team checks, reviews and merge queues need github.com. Coding agents wrote the code. I am the only maintainer.

## Installation

Use Node.js 24.x (24.12.0 or later) or 26.x with npm, also for projects in other languages.
Install Git 2.38 or later (2.41 on Windows). On GitHub, also install GitHub CLI in its standard
location and sign in with `gh auth login`; [other Git hosts](docs/delivery/other-hosts.md) do not need `gh`.
If you approve software for a company, read [What Temrax needs and what it does](docs/delivery/needs.md).

Run [Temrax 1.2.0][release] directly from npm to see the options without starting a delivery.
If PowerShell refuses `npx`, type `npx.cmd`.

```sh
npx temrax@1.2.0 deliver --help
```

If npm asks whether it may install Temrax, answer `y`.
Using npx? Replace a leading `temrax` in short commands with `npx temrax@1.2.0`.

Check that Temrax can work on this computer. This starts no delivery and changes no project.

```sh
npx temrax@1.2.0 doctor
```

`"exit":0` means that no check failed.

Coming from an earlier version? Your project keeps working as it is. The [release notes][release] say what is new
and how to add it.

## First pull request

Use a trusted GitHub test repository where you can update the default branch. This example calls it `main`.
The project's tests must already pass there. Keep existing branch protections in place: where they
let only GitHub land a change, Temrax checks it, merges nothing and gives you the merge command
if the rules allow one. This example uses TypeScript, Vitest and a
`package-lock.json` with `lockfileVersion` 3. See [other stacks and platforms](#support-matrix) and
[other Git hosts](docs/delivery/other-hosts.md).

No project at hand? Copy the small example [temrax/cart-demo](https://github.com/temrax/cart-demo). Its README has the commands and two tasks for your agent.

### 1. Set up the repository

Start at the repository root on the current `main`, with no local copy of Temrax installed.
Run the command below or give your agent this prompt. [When the first check stops](docs/delivery/first-check.md)

> Set up Temrax in this project using https://github.com/temrax/temrax: read the page for our technology and "When the first check stops" first. Run `temrax init` (with our real test command if setup stops) and never alter or skip tests to make them pass. Prove the setup on a temporary branch without asking first by committing the setup as `--base` and a small test-triggering change above it for `temrax verify run`, then delete that branch. Keep the setup files uncommitted on the default branch for my review, show me what each file does, ask before pushing or adding any tool or reporter, and end by asking me: may I commit this to the default branch?

```sh
npx temrax@1.2.0 init
```

Review the changes listed by `init`, including any edits to `.gitignore`.
Bring just those setup files to `main`. The default single-user configuration
requires verification and a [local merge gate](docs/design/gate.md). Code reviews are opt-in.

From then on, every coding agent that reads `AGENTS.md` gets the Temrax instructions. You can
[remove Temrax](docs/delivery/remove.md) again at any time.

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
npx temrax@1.2.0 deliver
```

To run only the tests, see [the full command with both options](packages/cli/README.md#temrax-verify).

On GitHub, delivery needs one ready pull request to the default branch. On [other Git hosts](docs/delivery/other-hosts.md),
it pushes a verified fast-forward branch directly. Only `"outcome":"merged"` in the JSON
confirms a merge. `enqueued` means the queue will merge if its checks pass. `verified` means
nothing has merged yet. On success you get the commits, merge tree and verification record ID (`green`).

If you see `update_unconfirmed`, check the remote default branch before retrying. The update may
already have landed. See the [delivery guide](packages/cli/README.md#temrax-deliver) and [diagnostics](packages/cli/README.md#temrax-doctor).

## Beyond the first pull request

- **Plan the work.** The [agent instructions](packages/cli/src/procedure.ts) use SPEC to
  break down a request, DEFINE to set acceptance criteria and SHIP to deliver a change.
  You can also require a [QA plan](packages/cli/README.md#temrax-qa) for changes to specific files.
- **Require code review.** [Turn it on](packages/cli/README.md#turn-on-review), and a model from a
  different family must approve every change, or only the paths you select.
  The [router](packages/router/README.md#providers) supports OpenAI, Anthropic and Google.
  Choose [what each provider can see](packages/router/README.md#review-view-and-data-release)
  and [how calls are billed](packages/router/README.md#billing-and-fallback).
- **Measure delivery.** Run `git fetch`, then [`temrax ui`](packages/cli/README.md#temrax-ui).
  A local page shows the estimated cost of each change, the time it took and the gaps in the data.
  [`temrax observe`](packages/cli/README.md#temrax-observe) gives the same figures to a script.
- **Enforce checks on GitHub.** A local gate only covers merges through Temrax. This repository
  [uses Temrax on its own pull requests](docs/delivery/self-hosting.md) and requires CI and
  an independent [server check](docs/design/queue-gate.md) in the GitHub merge queue.

## Support matrix

<!-- prettier-ignore -->
| Area | Scope |
| --- | --- |
| [Node.js and TypeScript](docs/technologies/javascript.md) | Node.js test runner, Vitest and Playwright. npm lockfile v3 or pnpm lockfile v9. |
| [Jest, Mocha, Yarn and Bun](docs/technologies/javascript.md) | Jest, Mocha, Yarn (Berry only with `node_modules`) and `bun test`. |
| [Python](docs/technologies/python.md) | pytest (also for `unittest`) with uv, Poetry or a virtual environment. For an external environment, activate it or set `TEMRAX_PYTHON` to its interpreter. The CLI needs Node.js. |
| [Java and Kotlin](docs/technologies/java.md) | Maven and Gradle with JUnit 4, JUnit 5 or TestNG, one or several modules. |
| [.NET](docs/technologies/dotnet.md) | SDK-style projects with xUnit, NUnit or MSTest in C#, F# or Visual Basic. |
| [Go](docs/technologies/go.md) | Modules and workspaces. One fresh `go test` for each module with tests. |
| [Rust](docs/technologies/rust.md) | Unit and integration tests through `cargo-nextest`. Run doctests separately. |
| [C and C++](docs/technologies/cpp.md) | CMake 3.21 or newer with tests registered in CTest. |
| [PHP](docs/technologies/php.md) | PHPUnit and Pest in Composer projects. |
| [Ruby](docs/technologies/ruby.md) | RSpec with Bundler. |
| [Scala](docs/technologies/scala.md) | sbt 1.x and 2.x with ScalaTest, MUnit or specs2. |
| [Swift](docs/technologies/swift.md) | Swift packages with XCTest or Swift Testing, on Linux and macOS. |
| [Dart and Flutter](docs/technologies/dart.md), [Elixir](docs/technologies/elixir.md) | `temrax init` finds the tests and says what to add. You name the test command yourself. |
| [Any other project](docs/design/test-commands.md) | One command that runs the tests and writes a JUnit XML or TRX report. |
| [Windows, Linux and WSL2](docs/delivery/guarantees.md#platform-evidence) | First deliveries from npm were merged on Windows 11 x64 and WSL2 x64. Process supervision tested on Windows x64, Linux x64 in CI and WSL2 x64 with Windows interop disabled. |
| [macOS and other environments](docs/delivery/gaps.md#qualification) | Complete deliveries were merged on GitHub-hosted macOS 26 and 27 (Apple Silicon), on GitHub-hosted Linux arm64 and in containers of Ubuntu, Debian, Fedora and Alpine, each with a small project. Full delivery on a standard macOS account remains unverified. |
| [Team mode](docs/delivery/github-team.md) | Offline tests cover approvals. A [live team merge with a GitHub App](docs/delivery/gaps.md#team-and-review) has yet to pass. |

`temrax init` sets up a project whose files leave no doubt, or says what to add. `notRun` names tests that setup found and left out. Temrax runs the selected tests or reuses a matching result. `temrax deliver` supports a GitHub merge queue in every language (tried with a stand-in for GitHub, not yet with a real queue). The older team mode and [server check](docs/design/queue-gate.md) need a plain Node.js or Python project.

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

[release]: CHANGELOG.md#120
[cli]: packages/cli/README.md
[guarantees]: docs/delivery/guarantees.md
