# First delivery in an existing TypeScript project

On 15 December 2026 three clients each delivered a change to a separate GitHub repository
with a personal owner. Each repository had its own history, a TypeScript stub, a smoke test,
Vitest 4.1.10 and an npm version 3 lockfile. None had a merge queue. The host ran Windows x64
and Node.js 24.14.0.

The clock started with `npm i` of a local build and stopped at GitHub's first merge timestamp.
Each installation used a fresh tool directory. All 23 installed packages matched the local
tarball digests. The clients started from the same task based on the
[pantry example](../../packages/bench/synthetic/pantry-ledger/agent.json).
They implemented stock changes and their tests, leaving the command-line report for later.

| Client surface                  | Build    | Elapsed    | Vitest cases | Gate exit |
| ------------------------------- | -------- | ---------- | -----------: | --------: |
| Codex CLI through the router    | 0179c6d8 | 4 min 25 s |           21 |         2 |
| Claude Code interactive session | 0179c6d8 | 6 min 32 s |           37 |         2 |
| Antigravity CLI                 | 925a1c22 | 6 min 37 s |           12 |         0 |

Each change passed 14 independent checks, including an overdraw that must leave stock
unchanged. Each required review approved the final revision. The gate found no reason
to block any of the three. In each case the verified head was the merge commit on main.

## Why two commands returned 2

GitHub can update the branch before it closes the pull request. On the first two runs the
gate reported `update_unconfirmed`. A fresh read established the result in each case.
No one repeated the write. The elapsed times exclude those later reads.

Only the GitHub adapter package changed before the third installation.
[PR 366](https://github.com/temrax/temrax/pull/366) lets the adapter wait briefly after
a confirmed write if the branch is correct and the pull request is still open.
The same delay occurred on the third run and the gate confirmed the merge itself.
See [single-user landing](../design/vcs-github.md) for the refusal cases.

## What required help

Each project needed platform setup and one initial order. The interactive session also
needed folder trust. No human intervened after setup and the starting order.
An agent coordinating the runs handled project setup, Git, GitHub, review and verification.

- The routed client's first review could not start. The coordinator selected the
  subscription route. One minor finding remained open.
- The interactive client corrected a stock total that could exceed the safe integer range.
  The coordinator ran the tests and requested a focused follow-up review.
- The headless client exited successfully after a denied terminal action without producing
  a change. A new request restricted the work to file tools. The coordinator ran the tests,
  requested a separate read-only handoff and refreshed a stale remote head before review.
  The desktop interface and enforcement of network restrictions remain untested.

Each successful head needed three delivery commands, `review run`, `verify run` and
`gate --green`. Counting the refused start and the superseded head, the three deliveries
took four, five and three invocations respectively, excluding setup and dispatch.

These are single observations of assisted deliveries. They do not measure how often
clients follow written instructions or how much time those instructions save.
