# 0013 Fail-open observation

## Status

Decisions 1–10 establish the measurement design. The owner decided 11 and 12 on 2026-12-11. Author tracing follows version 1.

## Context

The observer measures cost and time per checked delivery independently of routing and verification.

## Decision

1. The observer never blocks work.
2. Observation never affects verification evidence.
3. Declare the observer's namespace, including variable prefix and storage. Verification uses that declaration to exclude observation from evidence without hard-coding paths or prefixes.
4. The router runs without the observer. Observer output is optional.
5. Treat Claude Code hooks and transcripts, Codex rollouts, router results and verification results as telemetry adapters. Each has a contract test against recordings. A source of Temrax's own record format declares a format version and reports a gap on an unknown one. A source of a client record reads by structure, with a closed reading per line, and reports a line outside the reading as a gap (decision 11).
6. Keep the price catalog in `pricing`, shared with the router.
7. A project predicate plugin defines a delivery and when it is `checked`. The server gate additionally checks that all required assignments are present.
8. Store no prompts or responses. Keep the journal local and transmit nothing, except the opt-in measurement line of a delivery, which holds figures, states and coverage only and which a project switches on (REQ-OBS-019).
9. Introduce the replaceable storage interface in the observer's first increment, with `file`, `git-ref` and later `http`. A team ref permits only time, tokens, costs, states and attribution.
10. Validate on read as in record 0005, decision 4. Exclude invalid records, lines outside the reading and unknown-version records of Temrax's own formats from the measurement and report each gap without blocking. An unknown version never means a client version (decision 11).
11. A client or format version is a stored attribute. It never decides reading, the identity of an event or acceptance into the journal; a source of a client record reads by structure. Decisions 5 and 10 name an unknown version only for Temrax's own formats. A protective path qualifies a client by a behavior probe, not by a version number.
12. The observer keeps its own persistent store: the journal is append-only, with no expiry and no pruning. The collection takes the data from the sources before a client deletes its session files, so the store outlives its sources. A rebuilt store replaces the store in use only when it holds everything that store holds.

## Consequences

P2 demonstrates the report from a recorded journal. The observer measures bench runs. Team reports show cost per checked delivery by team and person. Before release, shorten or pseudonymize paths, allow disabling free text, extend secret filters and check fixtures for real data. P2 settles internal components, record kinds, parameters, report language and format. One ref per person remains a proposed team destination.
