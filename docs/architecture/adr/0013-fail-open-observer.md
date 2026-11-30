# 0013 Fail-open observation

## Status

All ten decisions establish the measurement design. Author tracing follows version 1.

## Context

The observer measures cost and time per checked delivery independently of routing and verification.

## Decision

1. The observer never blocks work.
2. Observation never affects verification evidence.
3. Declare the observer's namespace, including variable prefix and storage. Verification uses that declaration to exclude observation from evidence without hard-coding paths or prefixes.
4. The router runs without the observer. Observer output is optional.
5. Treat Claude Code hooks and transcripts, Codex rollouts, router results and verification results as telemetry adapters. Each declares a format version and has a contract test against recordings. Report a gap on an unknown version.
6. Keep the price catalog in `pricing`, shared with the router.
7. A project predicate plugin defines a delivery and when it is `checked`. The server gate additionally checks that all required assignments are present.
8. Store no prompts or responses. Keep the journal local and transmit nothing.
9. Introduce the replaceable storage interface in the observer's first increment, with `file`, `git-ref` and later `http`. A team ref permits only time, tokens, costs, states and attribution.
10. Validate on read as in record 0005, decision 4. Exclude invalid or unknown-version records from the measurement and report each gap without blocking.

## Consequences

P2 demonstrates the report from a recorded journal. The observer measures bench runs. Team reports show cost per checked delivery by team and person. Before release, shorten or pseudonymize paths, allow disabling free text, extend secret filters and check fixtures for real data. P2 settles internal components, record kinds, parameters, report language and format. One ref per person remains a proposed team destination.
